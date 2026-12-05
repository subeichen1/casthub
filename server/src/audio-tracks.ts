// 投屏前音轨清单：ffprobe 探测内嵌音轨，供 APP 与 DLNA 在投屏前选择。
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import {
  detectEmbeddedSubtitleTools,
  errorMessage,
  runTool,
  type ToolResult,
  toolPathFromEnv,
} from "./embedded-subtitles";
import { subtitleLanguageLabel } from "./subtitle-tracks";

export interface AudioTrackSupport {
  /** APP（casthub 电视端）投屏是否可选。 */
  app: boolean;
  /** DLNA 投屏是否可选（服务器无损 remux）。 */
  dlna: boolean;
}

export interface AudioTrackOption {
  /** 稳定的选择 ID：embedded:<streamIndex>。 */
  id: string;
  source: "embedded";
  streamIndex: number;
  /** 在所有音频流中的顺序（0 开始）；APP 端用它稳定选轨，避免不同容器的 track id 与 ffprobe 序号不一致。 */
  audioIndex: number;
  label: string;
  language: string | null;
  title: string | null;
  codec: string;
  channels: number | null;
  channelLayout: string | null;
  sampleRate: number | null;
  bitrate: number | null;
  isDefault: boolean;
  supports: AudioTrackSupport;
  reason?: string;
  appReason?: string;
  dlnaReason?: string;
}

export interface AudioTrackList {
  tracks: AudioTrackOption[];
  /** 自动模式会选中的音轨；没有音轨时为 null。 */
  autoTrackId: string | null;
  tools: { ffprobe: boolean; ffmpeg: boolean };
  warning?: string;
}

export interface EmbeddedAudioTrack {
  streamIndex: number;
  /** 在所有音频流中的顺序（0 开始）。 */
  audioIndex: number;
  codecName: string;
  language: string | null;
  title: string | null;
  channels: number | null;
  channelLayout: string | null;
  sampleRate: number | null;
  bitrate: number | null;
  isDefault: boolean;
}

export interface EmbeddedAudioProbe {
  available: boolean;
  tracks: EmbeddedAudioTrack[];
  error?: string;
}

const FFPROBE_TIMEOUT_MS = 15_000;
const PROBE_CACHE_MAX = 100;
const probeCache = new Map<string, { key: string; probe: EmbeddedAudioProbe }>();

function numberValue(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function textValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/** 解析 ffprobe -show_streams JSON 中的音频流；独立导出便于测试异常分支。 */
export function parseEmbeddedAudioProbe(raw: string): EmbeddedAudioProbe {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (error) {
    return { available: false, tracks: [], error: "ffprobe 输出不是有效 JSON: " + errorMessage(error) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { available: false, tracks: [], error: "ffprobe 输出格式无效" };
  }
  const streams = (parsed as Record<string, unknown>).streams;
  if (streams === undefined) return { available: true, tracks: [] };
  if (!Array.isArray(streams)) {
    return { available: false, tracks: [], error: "ffprobe 输出缺少 streams 数组" };
  }
  const tracks: EmbeddedAudioTrack[] = [];
  for (const rawStream of streams) {
    if (!rawStream || typeof rawStream !== "object" || Array.isArray(rawStream)) continue;
    const stream = rawStream as Record<string, unknown>;
    if (
      String(stream.codec_type ?? "")
        .trim()
        .toLowerCase() !== "audio"
    )
      continue;
    const streamIndex = Number(stream.index);
    if (!Number.isInteger(streamIndex) || streamIndex < 0) continue;
    const tags =
      stream.tags && typeof stream.tags === "object" && !Array.isArray(stream.tags)
        ? (stream.tags as Record<string, unknown>)
        : {};
    const disposition =
      stream.disposition && typeof stream.disposition === "object" && !Array.isArray(stream.disposition)
        ? (stream.disposition as Record<string, unknown>)
        : {};
    const languageTag =
      textValue(tags.language) ?? Object.entries(tags).find(([key]) => key.toLowerCase() === "language")?.[1];
    const titleTag = textValue(tags.title) ?? Object.entries(tags).find(([key]) => key.toLowerCase() === "title")?.[1];
    tracks.push({
      streamIndex,
      audioIndex: 0,
      codecName: String(stream.codec_name ?? "")
        .trim()
        .toLowerCase(),
      language: textValue(languageTag),
      title: textValue(titleTag),
      channels: numberValue(stream.channels),
      channelLayout: textValue(stream.channel_layout),
      sampleRate: numberValue(stream.sample_rate),
      bitrate: numberValue(stream.bit_rate),
      isDefault: disposition.default === 1 || disposition.default === true || disposition.default === "1",
    });
  }
  tracks.sort((a, b) => a.streamIndex - b.streamIndex);
  // audioIndex 以最终音轨顺序为准（ffprobe 通常已按 index 排序，这里再保证一次）。
  tracks.forEach((track, index) => {
    track.audioIndex = index;
  });
  return { available: true, tracks };
}

function cloneProbe(probe: EmbeddedAudioProbe): EmbeddedAudioProbe {
  return { ...probe, tracks: probe.tracks.map((track) => ({ ...track })) };
}

export function clearAudioProbeCache(): void {
  probeCache.clear();
}

async function probeIdentity(videoPath: string): Promise<{ key: string; realPath: string }> {
  const realPath = await fsp.realpath(path.resolve(videoPath));
  const stat = await fsp.stat(realPath);
  if (!stat.isFile()) throw new Error("不是文件");
  return { key: realPath + "|" + stat.size + "|" + Math.trunc(stat.mtimeMs), realPath };
}

/** 使用 ffprobe 探测视频内嵌音轨，结果按 realpath+size+mtime 缓存。 */
export async function probeEmbeddedAudio(videoPath: string): Promise<EmbeddedAudioProbe> {
  let identity: { key: string; realPath: string };
  try {
    identity = await probeIdentity(videoPath);
  } catch (error) {
    return { available: false, tracks: [], error: "无法读取视频文件: " + errorMessage(error) };
  }
  const cached = probeCache.get(identity.key);
  if (cached) return cloneProbe(cached.probe);

  const ffprobePath = toolPathFromEnv("FFPROBE_PATH", "ffprobe");
  let result: ToolResult;
  try {
    result = await runTool(
      ffprobePath,
      ["-v", "error", "-print_format", "json", "-show_streams", identity.realPath],
      FFPROBE_TIMEOUT_MS,
    );
  } catch (error) {
    return { available: false, tracks: [], error: "ffprobe 不可用: " + errorMessage(error) };
  }
  if (result.timedOut) {
    return { available: false, tracks: [], error: "ffprobe 超时（" + FFPROBE_TIMEOUT_MS + "ms）" };
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim() || "退出码 " + String(result.code);
    return { available: false, tracks: [], error: "ffprobe 失败: " + detail };
  }
  const probe = parseEmbeddedAudioProbe(result.stdout);
  if (probeCache.size >= PROBE_CACHE_MAX) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) probeCache.delete(oldest);
  }
  probeCache.set(identity.key, { key: identity.key, probe });
  return cloneProbe(probe);
}

function formatChannels(track: EmbeddedAudioTrack): string {
  const layout = track.channelLayout?.trim();
  if (layout) {
    const normalized = layout
      .replace(/\(side\)/i, "")
      .replace(/\(back\)/i, "")
      .toLowerCase();
    if (normalized === "mono") return "单声道";
    if (normalized === "stereo" || normalized === "downmix") return "立体声";
    if (normalized === "quad") return "四声道";
    return layout.replace(/\(side\)/i, "").replace(/\(back\)/i, "");
  }
  switch (track.channels) {
    case 1:
      return "单声道";
    case 2:
      return "立体声";
    case 6:
      return "5.1";
    case 8:
      return "7.1";
    default:
      return track.channels ? track.channels + " 声道" : "";
  }
}

function audioLabel(track: EmbeddedAudioTrack): string {
  const language = subtitleLanguageLabel(track.language);
  const title = track.title?.trim() || null;
  let name = title || language || "未标注语言";
  if (title && language && !title.toLowerCase().includes(language.toLowerCase())) {
    name += " · " + language;
  }
  const codec = track.codecName ? track.codecName.toUpperCase() : "音频";
  const channels = formatChannels(track);
  const flags = track.isDefault ? " · 默认" : "";
  return "内嵌 · " + name + " · " + codec + (channels ? " · " + channels : "") + flags;
}

/** 生成可展示的音轨清单；探测失败不抛异常。 */
export async function listAudioTracks(videoPath: string): Promise<AudioTrackList> {
  const [tools, probe] = await Promise.all([detectEmbeddedSubtitleTools(), probeEmbeddedAudio(videoPath)]);
  const tracks: AudioTrackOption[] = probe.tracks.map((track) => {
    // APP 端由 ExoPlayer 选轨，是否能出声取决于电视解码/透传能力，UI 统一提示。
    const appSupport = true;
    const dlnaSupport = tools.ffmpeg && tools.ffprobe;
    const dlnaReason = dlnaSupport ? undefined : "缺少 ffmpeg/ffprobe，无法为 DLNA 切换音轨";
    return {
      id: "embedded:" + track.streamIndex,
      source: "embedded" as const,
      streamIndex: track.streamIndex,
      audioIndex: track.audioIndex,
      label: audioLabel(track),
      language: track.language,
      title: track.title,
      codec: track.codecName,
      channels: track.channels,
      channelLayout: track.channelLayout,
      sampleRate: track.sampleRate,
      bitrate: track.bitrate,
      isDefault: track.isDefault,
      supports: { app: appSupport, dlna: dlnaSupport },
      ...(dlnaReason ? { dlnaReason } : {}),
    };
  });
  tracks.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.streamIndex - b.streamIndex;
  });
  const autoTrackId = (tracks.find((track) => track.isDefault) ?? tracks[0])?.id ?? null;
  let warning: string | undefined = probe.available
    ? undefined
    : probe.error || "无法探测内嵌音轨，请确认 ffprobe 可用";
  if (!warning && (!tools.ffmpeg || !tools.ffprobe)) {
    warning = "缺少 ffmpeg/ffprobe，DLNA 投屏暂时不能切换音轨。";
  }
  return {
    tracks,
    autoTrackId,
    tools,
    ...(warning ? { warning } : {}),
  };
}

/** 把前端提交的音轨 ID 解析成实际内嵌音轨；无效时返回 null。 */
export async function resolveAudioTrack(videoPath: string, trackId: string): Promise<EmbeddedAudioTrack | null> {
  if (!trackId.startsWith("embedded:")) return null;
  const streamIndex = Number(trackId.slice("embedded:".length));
  if (!Number.isInteger(streamIndex) || streamIndex < 0) return null;
  const probe = await probeEmbeddedAudio(videoPath);
  return probe.tracks.find((track) => track.streamIndex === streamIndex) ?? null;
}
