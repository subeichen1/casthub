// 投屏前字幕轨清单：合并内嵌字幕与外挂字幕，供控制台选择。
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { detectEmbeddedSubtitleTools, type EmbeddedSubtitleTrack, probeEmbeddedSubtitles } from "./embedded-subtitles";
import { createSingleMediaRootRegistry, type MediaRootRegistry } from "./media-roots";
import { findSubtitleCandidates, type SubtitleCandidate } from "./subtitles";

export type SubtitleTrackSource = "embedded" | "external";

export interface SubtitleTrackSupport {
  /** APP（casthub 电视端）投屏是否可选。 */
  app: boolean;
  /** DLNA 投屏是否可选。 */
  dlna: boolean;
}

export interface SubtitleTrackOption {
  /** 稳定的选择 ID：embedded:<streamIndex> 或 external:<base64url(相对路径)>。 */
  id: string;
  source: SubtitleTrackSource;
  kind: "text" | "bitmap";
  streamIndex?: number;
  label: string;
  language: string | null;
  title: string | null;
  codec: string;
  isDefault: boolean;
  isForced: boolean;
  supports: SubtitleTrackSupport;
  /** 不可用时的简短原因（兼容旧字段，优先使用 appReason/dlnaReason）。 */
  reason?: string;
  /** APP（ExoPlayer）不可用时的原因。 */
  appReason?: string;
  /** DLNA 不可用时的原因。 */
  dlnaReason?: string;
}

/**
 * ExoPlayer（Media3 1.3.x）能原生解码的内嵌字幕编码。
 * 官方独立字幕支持 SubRip、WebVTT、TTML、SSA/ASS；mov_text 由 MP4 提取器转成 SubRip。
 * PGS/VobSub/DVB 等图片字幕没有对应解码器，不能在 APP 端选择。
 */
const APP_SUPPORTED_EMBEDDED_CODECS = new Set(["ass", "mov_text", "srt", "ssa", "subrip", "ttml", "vtt", "webvtt"]);

export function isAppEmbeddedSubtitleCodecSupported(codecName: string): boolean {
  const codec = codecName.trim().toLowerCase().replace(/-/g, "_");
  return APP_SUPPORTED_EMBEDDED_CODECS.has(codec);
}

export interface SubtitleTrackList {
  tracks: SubtitleTrackOption[];
  /** 自动模式会选中的轨道；没有可用字幕时为 null。 */
  autoTrackId: string | null;
  tools: { ffprobe: boolean; ffmpeg: boolean };
  warning?: string;
}

export type ResolvedSubtitleTrack =
  | { source: "embedded"; track: EmbeddedSubtitleTrack }
  | { source: "external"; candidate: SubtitleCandidate; relativePath: string };

const LANGUAGE_LABELS: Record<string, string> = {
  zh: "中文",
  zho: "中文",
  chi: "中文",
  chs: "简体中文",
  cht: "繁体中文",
  "zh-cn": "简体中文",
  "zh-sg": "简体中文",
  "zh-hans": "简体中文",
  "zh-tw": "繁体中文",
  "zh-hk": "繁体中文",
  "zh-hant": "繁体中文",
  en: "英语",
  eng: "英语",
  ja: "日语",
  jpn: "日语",
  ko: "韩语",
  kor: "韩语",
  fr: "法语",
  fra: "法语",
  fre: "法语",
  de: "德语",
  deu: "德语",
  ger: "德语",
  es: "西班牙语",
  spa: "西班牙语",
  it: "意大利语",
  ita: "意大利语",
  pt: "葡萄牙语",
  por: "葡萄牙语",
  ru: "俄语",
  rus: "俄语",
  ar: "阿拉伯语",
  ara: "阿拉伯语",
  th: "泰语",
  tha: "泰语",
  vi: "越南语",
  vie: "越南语",
};

/** 把 ffprobe/文件名里的语言标签翻成可读名称；未知标签原样显示。 */
export function subtitleLanguageLabel(language: string | null): string | null {
  if (!language) return null;
  const normalized = language.trim().toLowerCase();
  if (!normalized) return null;
  return LANGUAGE_LABELS[normalized] ?? normalized;
}

function formatFlags(track: { isDefault: boolean; isForced: boolean }): string {
  const flags: string[] = [];
  if (track.isDefault) flags.push("默认");
  if (track.isForced) flags.push("强制");
  return flags.length > 0 ? ` · ${flags.join("/")}` : "";
}

function embeddedLabel(track: EmbeddedSubtitleTrack): string {
  const language = subtitleLanguageLabel(track.language);
  const title = track.title?.trim() || null;
  let name = title || language || "未标注语言";
  if (title && language && !title.includes(language)) name += ` · ${language}`;
  const codec = track.codecName ? track.codecName.toUpperCase() : "字幕";
  return `内嵌 · ${name} · ${codec}${formatFlags(track)}`;
}

function externalLabel(candidate: SubtitleCandidate): string {
  const language = subtitleLanguageLabel(candidate.language);
  const fileName = path.basename(candidate.path);
  const name = language ? `${language} · ${fileName}` : fileName;
  return `外挂 · ${name} · ${candidate.format.toUpperCase()}`;
}

function externalTrackId(relativePath: string): string {
  return "external:" + Buffer.from(relativePath, "utf8").toString("base64url");
}

function decodeExternalTrackId(trackId: string): string | null {
  if (!trackId.startsWith("external:")) return null;
  try {
    const value = Buffer.from(trackId.slice("external:".length), "base64url").toString("utf8");
    return value && !value.includes("\0") ? value : null;
  } catch {
    return null;
  }
}

/** 统一把单根字符串与多根注册表归一化，单根行为与旧实现逐字节一致。 */
function toRegistry(mediaRoot: string | MediaRootRegistry): MediaRootRegistry {
  return typeof mediaRoot === "string" ? createSingleMediaRootRegistry(mediaRoot) : mediaRoot;
}

/**
 * 计算外挂字幕相对媒体根的路径。
 * 单根模式与旧实现完全一致；多根模式额外要求字幕真实路径仍落在 videoPath 所属的同一个根内，
 * 避免 ~rootA 的视频把 ~rootB 的同名同路径字幕串进来。
 */
async function externalRelativePath(
  registry: MediaRootRegistry,
  realRoot: string,
  videoPath: string,
  candidatePath: string,
): Promise<{ rootId: string; relativePath: string } | null> {
  if (!registry.isMultiRoot) {
    const relativePath = relativeToRoot(realRoot, await canonicalPath(candidatePath));
    return relativePath ? { rootId: registry.primaryRoot.id, relativePath } : null;
  }
  // 多根模式下不能用主根做 path.relative：字幕可能位于别的根，必须交给注册表按根归属判定。
  const videoResolution = await registry.resolveReal(videoPath);
  if (!videoResolution) return null;
  const candidateResolution = await registry.resolveReal(candidatePath);
  if (!candidateResolution || candidateResolution.root.id !== videoResolution.root.id) return null;
  return { rootId: candidateResolution.root.id, relativePath: candidateResolution.relativePath };
}

function relativeToRoot(realRoot: string, filePath: string): string | null {
  const relative = path.relative(realRoot, path.resolve(filePath)).replace(/\\/g, "/");
  return relative && !relative.startsWith("../") && !path.isAbsolute(relative) ? relative : null;
}

/**
 * Windows 的临时目录可能返回 8.3 短路径，而 fs.realpath 返回长路径；
 * 两者直接做 path.relative 会把合法的外挂字幕误判为根目录之外。
 * 统一先取真实路径，失败才退回绝对路径。
 */
async function canonicalPath(filePath: string): Promise<string> {
  try {
    return await fsp.realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/** 生成可展示的字幕轨清单；探测失败不抛异常。 */
export async function listSubtitleTracks(
  videoPath: string,
  mediaRoot: string | MediaRootRegistry,
): Promise<SubtitleTrackList> {
  const tools = await detectEmbeddedSubtitleTools();
  const registry = toRegistry(mediaRoot);
  const realRoot = await canonicalPath(registry.primaryRoot.realPath);
  const [probe, candidates] = await Promise.all([
    probeEmbeddedSubtitles(videoPath),
    findSubtitleCandidates(videoPath, { refresh: true }),
  ]);

  const tracks: SubtitleTrackOption[] = [];
  for (const track of probe.tracks) {
    const isText = track.kind === "text";
    // APP 端只能交给 ExoPlayer 原生选轨，必须按它真实支持的编码过滤；
    // DLNA 只能由服务器抽取文本字幕，因此依赖 ffmpeg/ffprobe。
    const appSupport = isText && isAppEmbeddedSubtitleCodecSupported(track.codecName);
    const appReason = appSupport
      ? undefined
      : track.kind === "bitmap"
        ? "图片字幕（PGS/VobSub 等）不支持 APP 投屏"
        : "ExoPlayer 不支持该内嵌字幕格式（" + (track.codecName || "未知") + "）";
    const dlnaSupport = isText && tools.ffmpeg && tools.ffprobe;
    const dlnaReason = dlnaSupport
      ? undefined
      : track.kind === "bitmap"
        ? "图片字幕（PGS/VobSub 等）不支持 DLNA 投屏"
        : isText
          ? "缺少 ffmpeg/ffprobe，无法抽取该内嵌字幕"
          : "未识别的字幕格式，不支持 DLNA 投屏";
    tracks.push({
      id: "embedded:" + track.streamIndex,
      source: "embedded",
      kind: track.kind === "bitmap" ? "bitmap" : "text",
      streamIndex: track.streamIndex,
      label: embeddedLabel(track),
      language: track.language,
      title: track.title,
      codec: track.codecName,
      isDefault: track.isDefault,
      isForced: track.isForced,
      supports: { app: appSupport, dlna: dlnaSupport },
      ...(appReason ? { appReason } : {}),
      ...(dlnaReason ? { dlnaReason } : {}),
    });
  }

  for (const candidate of candidates) {
    const located = await externalRelativePath(registry, realRoot, videoPath, candidate.path);
    if (!located) continue;
    const appSupported = candidate.format !== "smi" && candidate.format !== "sub";
    tracks.push({
      id: externalTrackId(registry.formatVirtualPath(located.rootId, located.relativePath)),
      source: "external",
      kind: "text",
      label: externalLabel(candidate),
      language: candidate.language,
      title: path.basename(candidate.path),
      codec: candidate.format,
      isDefault: false,
      isForced: false,
      supports: { app: appSupported, dlna: true },
      ...(appSupported ? {} : { appReason: "该外挂字幕格式暂不支持 APP 投屏" }),
    });
  }

  // 内嵌在前；同来源内默认轨优先，其次按流序号/文件名稳定排序。
  tracks.sort((a, b) => {
    if (a.source !== b.source) return a.source === "embedded" ? -1 : 1;
    if (a.source === "embedded" && b.source === "embedded") {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return (a.streamIndex ?? 0) - (b.streamIndex ?? 0);
    }
    return a.label.localeCompare(b.label, "zh-CN");
  });

  const embeddedDefault = tracks.find(
    (track) => track.source === "embedded" && track.isDefault && (track.supports.app || track.supports.dlna),
  );
  const firstUsableEmbedded = tracks.find(
    (track) => track.source === "embedded" && (track.supports.app || track.supports.dlna),
  );
  const firstExternal =
    tracks.find((track) => track.source === "external" && track.supports.app) ??
    tracks.find((track) => track.source === "external");
  const autoTrackId = (embeddedDefault ?? firstUsableEmbedded ?? firstExternal)?.id ?? null;

  return {
    tracks,
    autoTrackId,
    tools,
    ...(probe.available ? {} : { warning: probe.error || "无法探测内嵌字幕，请确认 ffprobe 可用" }),
  };
}

/** 把前端提交的轨道 ID 解析成实际内嵌轨或外挂文件；无效时返回 null。 */
export async function resolveSubtitleTrack(
  videoPath: string,
  mediaRoot: string | MediaRootRegistry,
  trackId: string,
): Promise<ResolvedSubtitleTrack | null> {
  if (trackId.startsWith("embedded:")) {
    const streamIndex = Number(trackId.slice("embedded:".length));
    if (!Number.isInteger(streamIndex) || streamIndex < 0) return null;
    const probe = await probeEmbeddedSubtitles(videoPath);
    const track = probe.tracks.find((item) => item.streamIndex === streamIndex);
    return track ? { source: "embedded", track } : null;
  }
  const decodedPath = decodeExternalTrackId(trackId);
  if (!decodedPath) return null;
  const registry = toRegistry(mediaRoot);
  const realRoot = await canonicalPath(registry.primaryRoot.realPath);
  // 多根模式下 trackId 编码的是 "~<rootId>/<rel>" 虚拟路径，需要先拆出根内相对路径再比对。
  const parsed = registry.parseVirtualPath(decodedPath);
  if (!parsed) return null;
  if (registry.isMultiRoot) {
    // 多根模式下 trackId 必须指向视频所属的同一个根，跨根 ID 一律视为失效。
    const videoResolution = await registry.resolveReal(videoPath);
    if (!videoResolution || parsed.rootId !== videoResolution.root.id) return null;
  }
  const relativePath = parsed.relativePath;
  const candidates = await findSubtitleCandidates(videoPath, { refresh: true });
  const candidate = (
    await Promise.all(
      candidates.map(async (item) => ({
        item,
        relative: (await externalRelativePath(registry, realRoot, videoPath, item.path))?.relativePath ?? null,
      })),
    )
  ).find((entry) => entry.relative === relativePath)?.item;
  return candidate ? { source: "external", candidate, relativePath } : null;
}
