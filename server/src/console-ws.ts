// 控制台↔中枢 WS 通道（9420，路径 /console）
import * as fs from "node:fs";
import * as path from "node:path";
import type { FastifyInstance } from "fastify";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { DlnaService } from "./dlna";
import type { DeviceManager, DevicePlayAudio, DevicePlaySubtitle } from "./devices";
import {
  buildEmbeddedMediaUrl,
  buildEmbeddedSubtitleUrl,
  buildSubtitleUrl,
  mimeTypeOf,
  resolveWithin,
  resolveWithinReal,
} from "./files";
import {
  createAudioSelectedVideo,
  createSubtitleStrippedVideo,
  detectEmbeddedSubtitleTools,
  type EmbeddedSubtitleProbe,
  extractEmbeddedSubtitleToSrt,
  materializeExternalSubtitleToSrt,
  probeEmbeddedSubtitles,
  selectEmbeddedSubtitleTrack,
} from "./embedded-subtitles";
import { findSubtitleCandidates, selectSubtitle } from "./subtitles";
import { listAudioTracks, resolveAudioTrack, type AudioTrackList } from "./audio-tracks";
import {
  isAppEmbeddedSubtitleCodecSupported,
  listSubtitleTracks,
  resolveSubtitleTrack,
  type SubtitleTrackList,
} from "./subtitle-tracks";
import { PlayQueue } from "./play-queue";
import type { TvDesktopService } from "./tv-desktop";
import type { NetworkSettingsService } from "./network-config";
import { type HistoryRecorder, validResumePosition } from "./history";
import { MEDIA_URL_TTL_MS, safeTokenEquals, signMediaPath } from "./security";
import type { TvStatusPayload } from "./types";

type ConsolePayload = Record<string, unknown>;

const DLNA_MANUAL_ERROR = "DLNA 设备为自动发现，不支持手动增删";
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_MESSAGES_PER_WINDOW = 120;
const MESSAGE_WINDOW_MS = 10_000;
const MAX_AUTH_FAILURES = 10;
const AUTH_BLOCK_MS = 60_000;
const MAX_CONNECTIONS = 32;
const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_AUTH_TRACKED_IPS = 1024;
/** 投屏指令下发后，电视迟迟不进入 playing 时的兜底时间；可用 CAST_START_TIMEOUT_MS 覆盖。 */
const DEFAULT_CAST_START_TIMEOUT_MS = 45_000;
const MIN_CAST_START_TIMEOUT_MS = 5_000;
const MAX_CAST_START_TIMEOUT_MS = 5 * 60_000;

function resolveCastStartTimeoutMs(): number {
  const raw = (process.env.CAST_START_TIMEOUT_MS ?? "").trim();
  if (!raw) return DEFAULT_CAST_START_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_CAST_START_TIMEOUT_MS;
  return Math.min(MAX_CAST_START_TIMEOUT_MS, Math.max(MIN_CAST_START_TIMEOUT_MS, Math.round(parsed)));
}

/** 可直接展示给控制台的业务错误（区别于内部异常）。 */
class ConsoleActionError extends Error {}

export type SubtitleMode = "auto" | "server" | "off";

export interface ConsoleWsOptions {
  consoleToken: string;
  publicBaseUrl: string;
  mediaSigningKey: Buffer;
  history: HistoryRecorder;
  /** 内嵌字幕抽取与去字幕副本缓存目录。 */
  embeddedCacheDir: string;
  /** 电视助手（Aerial 一键安装/还原）；缺省时不提供该功能。 */
  tvDesktop?: TvDesktopService;
  /** 网络设置（代理/GitHub 镜像/Token/目录地址）；缺省时不提供该功能。 */
  networkSettings?: NetworkSettingsService;
}

function resolveSubtitleMode(msg: ConsolePayload): SubtitleMode | null {
  const raw = msg.subtitleMode;
  if (raw !== undefined) {
    if (raw === "auto" || raw === "server" || raw === "off") return raw;
    return null;
  }
  return msg.subtitles === false ? "off" : "auto";
}

/** 解析音轨选择：undefined 表示自动；null 表示非法。兼容旧版数字索引。 */
function parseAudioTrackId(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = String(raw).trim();
  if (!value || value === "auto") return undefined;
  if (/^\d+$/.test(value)) return "embedded:" + value;
  if (/^embedded:\d+$/.test(value)) return value;
  return null;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function rawDataLength(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((sum, part) => sum + part.length, 0);
  if (data instanceof ArrayBuffer) return data.byteLength;
  return data.length;
}

function clientIp(req: { socket: { remoteAddress?: string | undefined } }): string {
  return req.socket.remoteAddress ?? "unknown";
}

function originAllowed(origin: string | undefined, reqHost: string | undefined, publicBaseUrl: string): boolean {
  // 非浏览器客户端通常不发送 Origin；浏览器连接必须校验，防止任意网页连本机 WS。
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (reqHost && parsed.host.toLowerCase() === reqHost.toLowerCase()) return true;
    if (publicBaseUrl && parsed.origin.toLowerCase() === publicBaseUrl.toLowerCase()) return true;
    return false;
  } catch {
    return false;
  }
}

export function attachConsoleWs(
  app: FastifyInstance,
  devices: DeviceManager,
  mediaRoot: string,
  dlna: DlnaService,
  options: ConsoleWsOptions,
): WebSocketServer {
  const wss = new WebSocketServer({
    server: app.server,
    path: "/console",
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
  });

  const authorized = new Set<WebSocket>();
  const authFailures = new Map<string, { count: number; blockedUntil: number }>();

  // 媒体库真实路径只解析一次，历史记录格式化时无需重复访问磁盘。
  const realMediaRoot = (() => {
    try {
      return fs.realpathSync(mediaRoot);
    } catch {
      return path.resolve(mediaRoot);
    }
  })();
  const resolvedMediaRoot = path.resolve(mediaRoot);
  const historyRelPath = (filePath: string): string | null => {
    const roots = resolvedMediaRoot !== realMediaRoot ? [realMediaRoot, resolvedMediaRoot] : [realMediaRoot];
    for (const root of roots) {
      const relative = path.relative(root, path.resolve(filePath));
      if (
        relative &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
      ) {
        return relative.split(path.sep).join("/");
      }
    }
    return null;
  };
  const formatHistoryList = () =>
    options.history.list(200).map((entry) => ({ ...entry, relPath: historyRelPath(entry.path) }));

  const pruneAuthFailures = (now: number): void => {
    for (const [ip, failure] of authFailures) {
      if (failure.blockedUntil !== 0 && failure.blockedUntil <= now) authFailures.delete(ip);
    }
    if (authFailures.size > MAX_AUTH_TRACKED_IPS) authFailures.clear();
  };

  const broadcast = (payload: unknown): void => {
    const text = JSON.stringify(payload);
    for (const client of authorized) {
      if (client.readyState === WebSocket.OPEN) client.send(text);
    }
  };

  const allDevices = () =>
    [...devices.list(), ...dlna.list()].map((device) => ({
      ...device,
      playback: options.history.getActiveView(device.id),
    }));
  const broadcastDevices = (): void => broadcast({ type: "devices", list: allDevices() });
  const broadcastHistory = (): void => broadcast({ type: "history", list: formatHistoryList() });
  const pendingSeeks = new Map<string, number>();
  const pendingStartTimers = new Map<string, { token: number; timer: NodeJS.Timeout }>();
  const castEpochs = new Map<string, number>();
  const nextCastEpoch = (deviceId: string): number => {
    const epoch = (castEpochs.get(deviceId) ?? 0) + 1;
    castEpochs.set(deviceId, epoch);
    return epoch;
  };
  const isCurrentCastEpoch = (deviceId: string, epoch: number): boolean =>
    (castEpochs.get(deviceId) ?? 0) === epoch;
  let castStartToken = 0;

  interface DlnaSubtitlePlan {
    mediaUrl: string;
    subtitleUrl: string | null;
    warning?: string;
  }

  interface AppSubtitlePlan {
    subtitle?: DevicePlaySubtitle;
  }

  interface AppAudioPlan {
    audio?: DevicePlayAudio;
  }

  // /api/subtitle 会把外挂字幕统一转成 SRT，因此 APP 端外挂字幕的 MIME 始终是 SubRip。
  const APP_EXTERNAL_SUBTITLE_MIME = "application/x-subrip";

  /** APP 端音轨：内嵌音轨交给 ExoPlayer 原生选轨。 */
  const prepareAppAudioPlan = async (target: string, requestedTrackId: string | undefined): Promise<AppAudioPlan> => {
    if (!requestedTrackId || requestedTrackId === "auto") return {};
    const resolved = await resolveAudioTrack(target, requestedTrackId);
    if (!resolved) throw new ConsoleActionError("音轨不存在或已失效");
    return {
      audio: {
        source: "embedded",
        streamIndex: resolved.streamIndex,
        audioIndex: resolved.audioIndex,
        language: resolved.language ?? undefined,
        title: resolved.title ?? undefined,
        codec: resolved.codecName,
      },
    };
  };

  /** APP 端字幕：内嵌轨交给 ExoPlayer 原生选轨，外挂轨生成签名 URL 后随播放指令下发。 */
  const prepareAppSubtitlePlan = async (
    target: string,
    mode: SubtitleMode,
    requestedTrackId: string | undefined,
    realRoot: string,
  ): Promise<AppSubtitlePlan> => {
    if (mode === "off") return { subtitle: { source: "off" } };
    if (!requestedTrackId || requestedTrackId === "auto") {
      // APP 的 ExoPlayer 能自动选中内嵌轨；但外挂字幕不在媒体容器里，auto 必须由中枢显式下发，
      // 否则只有外挂字幕的视频在“自动”模式下不会显示任何字幕。
      if (mode === "auto") {
        const list = await listSubtitleTracks(target, mediaRoot);
        // 有 ExoPlayer 能解码的内嵌轨时交给它自动选；内嵌轨全是 PGS/DVB 等图片字幕时，
        // ExoPlayer 不会选中任何字幕，此时必须回退到外挂字幕。
        const hasAppSupportedEmbedded = list.tracks.some((track) => track.source === "embedded" && track.supports.app);
        const autoExternal = hasAppSupportedEmbedded
          ? undefined
          : list.tracks.find((track) => track.source === "external" && track.supports.app);
        if (autoExternal) {
          const resolved = await resolveSubtitleTrack(target, mediaRoot, autoExternal.id);
          if (resolved?.source === "external") {
            return {
              subtitle: {
                source: "external",
                url: buildSubtitleUrl(
                  options.publicBaseUrl,
                  realRoot,
                  resolved.candidate.path,
                  options.mediaSigningKey,
                ),
                mimeType: APP_EXTERNAL_SUBTITLE_MIME,
                language: resolved.candidate.language ?? undefined,
                title: path.basename(resolved.candidate.path),
              },
            };
          }
        }
      }
      return {};
    }
    const resolved = await resolveSubtitleTrack(target, mediaRoot, requestedTrackId);
    if (!resolved) throw new ConsoleActionError("字幕轨不存在或已失效");
    if (resolved.source === "external") {
      const format = resolved.candidate.format;
      if (format === "smi" || format === "sub") {
        throw new ConsoleActionError("该外挂字幕格式暂不支持 APP 投屏");
      }
      return {
        subtitle: {
          source: "external",
          url: buildSubtitleUrl(options.publicBaseUrl, realRoot, resolved.candidate.path, options.mediaSigningKey),
          mimeType: APP_EXTERNAL_SUBTITLE_MIME,
          language: resolved.candidate.language ?? undefined,
          title: path.basename(resolved.candidate.path),
        },
      };
    }
    // 显式选择也必须在服务端拦一次：PGS/VobSub 等图片字幕、以及 ExoPlayer 不支持的编码，
    // 电视端无法渲染，提前报错比投屏后黑屏更好。
    if (resolved.track.kind !== "text" || !isAppEmbeddedSubtitleCodecSupported(resolved.track.codecName)) {
      throw new ConsoleActionError(
        resolved.track.kind === "bitmap"
          ? "图片字幕（PGS/VobSub 等）不支持 APP 投屏，请选择文本字幕"
          : "ExoPlayer 不支持该内嵌字幕格式（" + resolved.track.codecName + "），请选择其他字幕",
      );
    }
    return {
      subtitle: {
        source: "embedded",
        streamIndex: resolved.track.streamIndex,
        language: resolved.track.language ?? undefined,
        title: resolved.track.title ?? undefined,
        codec: resolved.track.codecName,
      },
    };
  };

  /** DLNA 指定轨道：文本字幕由服务器抽取，外挂字幕通过签名 URL 提供给电视。 */
  const prepareExplicitDlnaSubtitlePlan = async (
    target: string,
    requestedTrackId: string,
    mediaUrl: string,
    realRoot: string,
    audioStreamIndex?: number,
  ): Promise<DlnaSubtitlePlan> => {
    const resolved = await resolveSubtitleTrack(target, mediaRoot, requestedTrackId);
    if (!resolved) throw new Error("字幕轨不存在或已失效");
    if (resolved.source === "external") {
      const externalUrl = buildSubtitleUrl(
        options.publicBaseUrl,
        realRoot,
        resolved.candidate.path,
        options.mediaSigningKey,
      );
      // 外挂字幕需要电视通过 HEAD 的 CaptionInfo.sec 发现；subtitles=0 会连同该响应头一起禁用，
      // 因此这里不能简单加 withSubtitleFlag，否则 Samsung 等电视虽然收到 DIDL 也拿不到字幕。
      // 但视频文件自带内嵌字幕时，电视可能同时渲染内嵌轨和外挂轨（重复字幕）。
      // 此时生成一份去字幕副本，并通过 embedded-media 同时提供外挂 SRT。
      if (audioStreamIndex !== undefined) {
        try {
          const materialized = await materializeExternalSubtitleToSrt(
            resolved.candidate.path,
            resolved.candidate.format,
            { cacheDir: options.embeddedCacheDir },
          );
          const stripped = await createSubtitleStrippedVideo(target, {
            cacheDir: options.embeddedCacheDir,
            audioStreamIndex,
          });
          return {
            mediaUrl: buildEmbeddedMediaUrl(
              options.publicBaseUrl,
              options.embeddedCacheDir,
              stripped.videoPath,
              options.mediaSigningKey,
              materialized.srtPath,
            ),
            subtitleUrl: buildEmbeddedSubtitleUrl(
              options.publicBaseUrl,
              options.embeddedCacheDir,
              materialized.srtPath,
              options.mediaSigningKey,
            ),
          };
        } catch (error) {
          throw new Error("生成外挂字幕与音轨副本失败: " + (error as Error).message);
        }
      }
      const probe = await probeEmbeddedSubtitles(target);
      if (probe.available && probe.tracks.length > 0) {
        const tools = await detectEmbeddedSubtitleTools();
        if (tools.ffmpeg && tools.ffprobe) {
          try {
            const materialized = await materializeExternalSubtitleToSrt(
              resolved.candidate.path,
              resolved.candidate.format,
              { cacheDir: options.embeddedCacheDir },
            );
            const stripped = await createSubtitleStrippedVideo(target, {
              cacheDir: options.embeddedCacheDir,
            });
            return {
              mediaUrl: buildEmbeddedMediaUrl(
                options.publicBaseUrl,
                options.embeddedCacheDir,
                stripped.videoPath,
                options.mediaSigningKey,
                materialized.srtPath,
              ),
              subtitleUrl: buildEmbeddedSubtitleUrl(
                options.publicBaseUrl,
                options.embeddedCacheDir,
                materialized.srtPath,
                options.mediaSigningKey,
              ),
              warning: "已生成去内嵌字幕副本，避免电视同时显示两份字幕",
            };
          } catch (error) {
            return {
              mediaUrl,
              subtitleUrl: externalUrl,
              warning: `无法生成去内嵌字幕副本（${(error as Error).message}），电视可能同时显示内嵌与外挂字幕`,
            };
          }
        }
        return {
          mediaUrl,
          subtitleUrl: externalUrl,
          warning: "检测到内嵌字幕但缺少 ffmpeg/ffprobe，无法生成去内嵌副本，电视可能同时显示两份字幕",
        };
      }
      return { mediaUrl, subtitleUrl: externalUrl };
    }
    if (resolved.track.kind !== "text") {
      throw new Error("图片字幕（PGS/VobSub 等）不支持 DLNA 投屏，请选择文本字幕");
    }
    const probe = await probeEmbeddedSubtitles(target);
    if (!probe.available) throw new Error("无法检测内嵌字幕，请确认 ffmpeg/ffprobe 可用");
    return prepareServerSubtitlePlan(target, resolved.track.streamIndex, mediaUrl, realRoot, probe, audioStreamIndex);
  };

  const externalSubtitleUrl = async (target: string, realRoot: string): Promise<string | null> => {
    try {
      const candidates = await findSubtitleCandidates(target, { refresh: true });
      const selected = selectSubtitle(candidates);
      return selected
        ? buildSubtitleUrl(options.publicBaseUrl, realRoot, selected.path, options.mediaSigningKey)
        : null;
    } catch (error) {
      // 字幕不可用不阻断视频投屏。
      console.error(`[console] 字幕选择失败: ${(error as Error).message}`);
      return null;
    }
  };

  /** DLNA 选择音轨依赖服务器无损 remux，必须同时具备 ffmpeg 与 ffprobe。 */
  const ensureDlnaAudioTools = async (): Promise<void> => {
    const tools = await detectEmbeddedSubtitleTools();
    if (!tools.ffmpeg || !tools.ffprobe) {
      throw new Error("DLNA 切换音轨需要 ffmpeg/ffprobe，当前不可用");
    }
  };

  /** 只锁定音轨、不带字幕的 DLNA 播放副本。 */
  const prepareDlnaAudioOnlyPlan = async (
    target: string,
    mediaUrl: string,
    audioStreamIndex: number,
    warning?: string,
  ): Promise<DlnaSubtitlePlan> => {
    if (audioStreamIndex === undefined) {
      return { mediaUrl: withSubtitleFlag(mediaUrl, true), subtitleUrl: null, ...(warning ? { warning } : {}) };
    }
    try {
      const stripped = await createSubtitleStrippedVideo(target, {
        cacheDir: options.embeddedCacheDir,
        audioStreamIndex,
      });
      return {
        mediaUrl: buildEmbeddedMediaUrl(
          options.publicBaseUrl,
          options.embeddedCacheDir,
          stripped.videoPath,
          options.mediaSigningKey,
        ),
        subtitleUrl: null,
        ...(warning ? { warning } : {}),
      };
    } catch (error) {
      throw new Error("生成音轨副本失败: " + (error as Error).message);
    }
  };

  /** DLNA 外挂字幕计划；选择音轨时同时生成“锁定音轨 + 去内嵌字幕”的副本。 */
  const prepareExternalDlnaSubtitlePlan = async (
    target: string,
    mediaUrl: string,
    realRoot: string,
    audioStreamIndex: number | undefined,
    warningIfNone: string,
  ): Promise<DlnaSubtitlePlan> => {
    let selected: Awaited<ReturnType<typeof selectSubtitle>> = null;
    try {
      const candidates = await findSubtitleCandidates(target, { refresh: true });
      selected = selectSubtitle(candidates);
    } catch (error) {
      console.error("[console] 字幕选择失败: " + (error as Error).message);
    }
    if (!selected) {
      if (audioStreamIndex !== undefined) {
        return prepareDlnaAudioOnlyPlan(target, mediaUrl, audioStreamIndex, warningIfNone);
      }
      return { mediaUrl, subtitleUrl: null, warning: warningIfNone };
    }
    if (audioStreamIndex === undefined) {
      return {
        mediaUrl,
        subtitleUrl: buildSubtitleUrl(options.publicBaseUrl, realRoot, selected.path, options.mediaSigningKey),
      };
    }
    try {
      const materialized = await materializeExternalSubtitleToSrt(selected.path, selected.format, {
        cacheDir: options.embeddedCacheDir,
      });
      const stripped = await createSubtitleStrippedVideo(target, {
        cacheDir: options.embeddedCacheDir,
        audioStreamIndex,
      });
      return {
        mediaUrl: buildEmbeddedMediaUrl(
          options.publicBaseUrl,
          options.embeddedCacheDir,
          stripped.videoPath,
          options.mediaSigningKey,
          materialized.srtPath,
        ),
        subtitleUrl: buildEmbeddedSubtitleUrl(
          options.publicBaseUrl,
          options.embeddedCacheDir,
          materialized.srtPath,
          options.mediaSigningKey,
        ),
      };
    } catch (error) {
      throw new Error("生成外挂字幕与音轨副本失败: " + (error as Error).message);
    }
  };

  /** 音轨已锁定但字幕仍交给电视直接渲染（保留内嵌字幕轨）。 */
  const prepareDlnaKeepEmbeddedAudioPlan = async (
    target: string,
    audioStreamIndex: number,
    warning: string,
  ): Promise<DlnaSubtitlePlan> => {
    try {
      const copy = await createAudioSelectedVideo(target, {
        cacheDir: options.embeddedCacheDir,
        audioStreamIndex,
      });
      return {
        mediaUrl: buildEmbeddedMediaUrl(
          options.publicBaseUrl,
          options.embeddedCacheDir,
          copy.videoPath,
          options.mediaSigningKey,
        ),
        subtitleUrl: null,
        warning,
      };
    } catch (error) {
      throw new Error("生成音轨副本失败: " + (error as Error).message);
    }
  };

  const withSubtitleFlag = (mediaUrl: string, disabled: boolean): string => {
    if (!disabled) return mediaUrl;
    // 旧 subtitles=false 路径已在媒体 URL 上带过一次标记，避免重复参数被解析成数组。
    return /[?&]subtitles=0(?:&|$)/.test(mediaUrl) ? mediaUrl : `${mediaUrl}&subtitles=0`;
  };

  /** 把选中的内嵌文本字幕抽成外挂 SRT，并生成一份去字幕副本供 DLNA 播放。 */
  const prepareServerSubtitlePlan = async (
    target: string,
    requestedStreamIndex: number | undefined,
    mediaUrl: string,
    realRoot: string,
    probe: EmbeddedSubtitleProbe,
    audioStreamIndex?: number,
  ): Promise<DlnaSubtitlePlan> => {
    const textTracks = probe.tracks.filter((track) => track.kind === "text");
    if (textTracks.length === 0) {
      if (probe.tracks.some((track) => track.kind === "bitmap")) {
        throw new Error("内嵌字幕为图片字幕，当前版本不支持服务器字幕模式");
      }
      if (audioStreamIndex !== undefined) {
        return prepareExternalDlnaSubtitlePlan(
          target,
          mediaUrl,
          realRoot,
          audioStreamIndex,
          "未找到可用的外挂字幕，已关闭字幕",
        );
      }
      return { mediaUrl, subtitleUrl: await externalSubtitleUrl(target, realRoot) };
    }

    const tools = await detectEmbeddedSubtitleTools();
    if (!tools.ffprobe) throw new Error("无法检测内嵌字幕：ffprobe 不可用，服务器字幕模式需要 ffmpeg/ffprobe");
    if (!tools.ffmpeg) throw new Error("服务器字幕模式需要 ffmpeg，当前不可用");
    const selected = await selectEmbeddedSubtitleTrack(probe.tracks, { requestedStreamIndex });
    if (!selected) throw new Error("指定的字幕轨不存在或不是文本字幕");

    let extracted: Awaited<ReturnType<typeof extractEmbeddedSubtitleToSrt>>;
    try {
      extracted = await extractEmbeddedSubtitleToSrt(target, selected, { cacheDir: options.embeddedCacheDir });
    } catch (error) {
      throw new Error(`抽取内嵌字幕失败: ${(error as Error).message}`);
    }
    let stripped: Awaited<ReturnType<typeof createSubtitleStrippedVideo>>;
    try {
      stripped = await createSubtitleStrippedVideo(target, {
        cacheDir: options.embeddedCacheDir,
        ...(audioStreamIndex !== undefined ? { audioStreamIndex } : {}),
      });
    } catch (error) {
      throw new Error(`生成去字幕副本失败: ${(error as Error).message}`);
    }
    return {
      mediaUrl: buildEmbeddedMediaUrl(
        options.publicBaseUrl,
        options.embeddedCacheDir,
        stripped.videoPath,
        options.mediaSigningKey,
        extracted.srtPath,
      ),
      subtitleUrl: buildEmbeddedSubtitleUrl(
        options.publicBaseUrl,
        options.embeddedCacheDir,
        extracted.srtPath,
        options.mediaSigningKey,
      ),
    };
  };

  const prepareDlnaSubtitlePlan = async (
    target: string,
    mode: SubtitleMode,
    requestedTrackId: string | undefined,
    mediaUrl: string,
    realRoot: string,
    audioStreamIndex?: number,
  ): Promise<DlnaSubtitlePlan> => {
    if (audioStreamIndex !== undefined) await ensureDlnaAudioTools();
    if (mode === "off") {
      if (audioStreamIndex !== undefined) {
        return prepareDlnaAudioOnlyPlan(target, mediaUrl, audioStreamIndex);
      }
      return { mediaUrl: withSubtitleFlag(mediaUrl, true), subtitleUrl: null };
    }
    if (requestedTrackId && requestedTrackId !== "auto") {
      return prepareExplicitDlnaSubtitlePlan(target, requestedTrackId, mediaUrl, realRoot, audioStreamIndex);
    }
    if (mode === "auto") {
      const probe = await probeEmbeddedSubtitles(target);
      if (!probe.available) {
        // ffmpeg/ffprobe 缺失只影响“内嵌字幕探测”，不应连带禁用已有的外挂字幕。
        const external = await externalSubtitleUrl(target, realRoot);
        if (external) {
          if (audioStreamIndex !== undefined) {
            return prepareExternalDlnaSubtitlePlan(
              target,
              mediaUrl,
              realRoot,
              audioStreamIndex,
              "无法检测内嵌字幕，已关闭字幕",
            );
          }
          return { mediaUrl, subtitleUrl: external };
        }
        if (audioStreamIndex !== undefined) {
          return prepareDlnaAudioOnlyPlan(target, mediaUrl, audioStreamIndex, "无法检测内嵌字幕，已关闭字幕");
        }
        return {
          mediaUrl: withSubtitleFlag(mediaUrl, true),
          subtitleUrl: null,
          warning: "无法检测内嵌字幕，请安装 ffmpeg/ffprobe，或改用服务器字幕模式",
        };
      }
      if (probe.tracks.length > 0) {
        const selected = await selectEmbeddedSubtitleTrack(probe.tracks, {});
        // 只有图片字幕（PGS/VobSub 等）时 select 会返回 null；此时若有外挂文本字幕，应优先使用外挂。
        if (!selected) {
          const external = await externalSubtitleUrl(target, realRoot);
          if (external) {
            if (audioStreamIndex !== undefined) {
              return prepareExternalDlnaSubtitlePlan(
                target,
                mediaUrl,
                realRoot,
                audioStreamIndex,
                "检测到内嵌字幕，但没有可自动使用的文本字幕轨",
              );
            }
            return { mediaUrl, subtitleUrl: external };
          }
          if (audioStreamIndex !== undefined) {
            return prepareDlnaAudioOnlyPlan(
              target,
              mediaUrl,
              audioStreamIndex,
              "检测到内嵌字幕，但没有可自动使用的文本字幕轨",
            );
          }
          return {
            mediaUrl: withSubtitleFlag(mediaUrl, true),
            subtitleUrl: null,
            warning: "检测到内嵌字幕，但没有可自动使用的文本字幕轨",
          };
        }
        // 不少电视的 DLNA 播放器只认 MP4 mov_text / SRT，MKV 里的 ASS/SSA 会被直接忽略。
        // 选择音轨时必须重封装，因此所有文本字幕都统一走服务器字幕副本，避免内嵌轨重复显示。
        if (selected.codecName === "ass" || selected.codecName === "ssa" || audioStreamIndex !== undefined) {
          try {
            return await prepareServerSubtitlePlan(
              target,
              selected.streamIndex,
              mediaUrl,
              realRoot,
              probe,
              audioStreamIndex,
            );
          } catch (error) {
            if (audioStreamIndex !== undefined) {
              return prepareDlnaKeepEmbeddedAudioPlan(
                target,
                audioStreamIndex,
                "内嵌 " +
                  selected.codecName.toUpperCase() +
                  " 字幕无法自动转为服务器字幕（" +
                  (error as Error).message +
                  "），已使用锁定音轨的副本并交给电视直接渲染字幕",
              );
            }
            return {
              mediaUrl: withSubtitleFlag(mediaUrl, true),
              subtitleUrl: null,
              warning:
                "内嵌 " +
                selected.codecName.toUpperCase() +
                " 字幕无法自动转为服务器字幕（" +
                (error as Error).message +
                "），已交给电视直接渲染",
            };
          }
        }
        return { mediaUrl: withSubtitleFlag(mediaUrl, true), subtitleUrl: null };
      }
      if (audioStreamIndex !== undefined) {
        return prepareExternalDlnaSubtitlePlan(
          target,
          mediaUrl,
          realRoot,
          audioStreamIndex,
          "未找到可用的字幕，已关闭字幕",
        );
      }
      return { mediaUrl, subtitleUrl: await externalSubtitleUrl(target, realRoot) };
    }

    const probe = await probeEmbeddedSubtitles(target);
    if (!probe.available) {
      throw new Error("无法检测内嵌字幕，请安装 ffmpeg/ffprobe，或改用服务器字幕模式");
    }
    return prepareServerSubtitlePlan(target, undefined, mediaUrl, realRoot, probe, audioStreamIndex);
  };

  interface CastToDeviceOptions {
    resume?: boolean;
    subtitleMode?: SubtitleMode;
    /** 字幕轨选择 ID（embedded:<streamIndex> / external:<base64url>）；auto 或省略表示自动。 */
    subtitleTrack?: string;
    /** 音轨选择 ID（embedded:<streamIndex>）；auto 或省略表示自动。 */
    audioTrack?: string;
    notify?: (message: string) => void;
  }

  interface CastToDeviceResult {
    target: string;
    actualRelPath: string;
    resumePositionMs: number | null;
  }

  /** 单文件投屏的共用实现：普通 cast 与队列自动切集都走这里，保持字幕/历史行为一致。 */
  const castToDevice = async (
    deviceId: string,
    relPath: string,
    castOptions: CastToDeviceOptions = {},
  ): Promise<CastToDeviceResult | null> => {
    const target = await resolveWithinReal(mediaRoot, relPath);
    if (!target) throw new ConsoleActionError("路径非法");
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(target);
    } catch {
      throw new ConsoleActionError("文件不存在");
    }
    if (!stat.isFile()) throw new ConsoleActionError("只能投屏文件");
    if (!devices.has(deviceId) && !dlna.has(deviceId)) throw new ConsoleActionError("设备不存在");
    const realRoot = await fs.promises.realpath(mediaRoot);
    const actualRelPath = path.relative(realRoot, target).replace(/\\/g, "/");
    const epoch = nextCastEpoch(deviceId);
    const expires = Date.now() + MEDIA_URL_TTL_MS;
    const signature = signMediaPath(options.mediaSigningKey, actualRelPath, expires);
    const encodedPath = actualRelPath
      .split("/")
      .map((part) => encodeURIComponent(part))
      .join("/");
    const subtitleMode = castOptions.subtitleMode ?? "auto";
    const subtitles = subtitleMode !== "off";
    // subtitles=false 时把标记带到 /media，让 GET/HEAD 也不返回 CaptionInfo.sec。
    const subtitleQuery = subtitles ? "" : "&subtitles=0";
    const url = `${options.publicBaseUrl}/media/${encodedPath}?expires=${expires}&sig=${encodeURIComponent(signature)}${subtitleQuery}`;
    const title = path.basename(target);
    const mimeType = mimeTypeOf(target);
    const resume = castOptions.resume !== false;
    const resumePositionMs = resume ? validResumePosition(options.history.get(target)) : null;
    const requestedAudioTrackId =
      castOptions.audioTrack && castOptions.audioTrack !== "auto" ? castOptions.audioTrack : undefined;
    if (devices.has(deviceId)) {
      let appPlan: AppSubtitlePlan;
      let appAudioPlan: AppAudioPlan;
      try {
        [appPlan, appAudioPlan] = await Promise.all([
          prepareAppSubtitlePlan(target, subtitleMode, castOptions.subtitleTrack, realRoot),
          prepareAppAudioPlan(target, requestedAudioTrackId),
        ]);
      } catch (error) {
        if (!isCurrentCastEpoch(deviceId, epoch)) return null;
        throw new ConsoleActionError((error as Error).message);
      }
      if (!isCurrentCastEpoch(deviceId, epoch)) return null;
      options.history.startPlayback(deviceId, { path: target, name: title });
      if (!isCurrentCastEpoch(deviceId, epoch)) return null;
      const ok = devices.sendPlay(deviceId, url, title, mimeType, appPlan.subtitle, appAudioPlan.audio);
      if (!ok) {
        options.history.stopPlayback(deviceId);
        broadcastDevices();
        throw new ConsoleActionError("设备不在线，无法投屏");
      }
      if (resumePositionMs !== null) {
        // casthub 设备沿用既有 seek：等设备上报 playing 后立刻定位。
        pendingSeeks.set(deviceId, resumePositionMs);
      } else {
        pendingSeeks.delete(deviceId);
      }
    } else if (dlna.has(deviceId)) {
      let plan: DlnaSubtitlePlan;
      try {
        const audioTrack = requestedAudioTrackId ? await resolveAudioTrack(target, requestedAudioTrackId) : null;
        if (requestedAudioTrackId && !audioTrack) throw new Error("音轨不存在或已失效");
        plan = await prepareDlnaSubtitlePlan(
          target,
          subtitleMode,
          castOptions.subtitleTrack,
          url,
          realRoot,
          audioTrack?.streamIndex,
        );
      } catch (error) {
        if (!isCurrentCastEpoch(deviceId, epoch)) return null;
        throw new ConsoleActionError((error as Error).message);
      }
      if (!isCurrentCastEpoch(deviceId, epoch)) return null;
      options.history.startPlayback(deviceId, { path: target, name: title });
      try {
        await dlna.play(deviceId, plan.mediaUrl, title, mimeType, resumePositionMs, plan.subtitleUrl);
      } catch (error) {
        if (!isCurrentCastEpoch(deviceId, epoch)) return null;
        options.history.stopPlayback(deviceId);
        broadcastDevices();
        throw error;
      }
      if (!isCurrentCastEpoch(deviceId, epoch)) return null;
      if (plan.warning) castOptions.notify?.(plan.warning);
    } else {
      throw new ConsoleActionError("设备不存在");
    }
    // 投屏会话开始后立即刷新设备卡片，让控制台从“在线/离线”切到“投屏中”。
    armCastStartTimeout(deviceId);
    broadcastDevices();
    return { target, actualRelPath, resumePositionMs };
  };

  const parseQueueAutoNextDelay = (): number | undefined => {
    const raw = process.env.DLNA_AUTO_NEXT_DELAY_MS;
    if (raw === undefined || raw.trim() === "") return undefined;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  };

  const playQueue = new PlayQueue({
    autoNextDelayMs: parseQueueAutoNextDelay(),
    playItem: async (deviceId, item, context) => {
      const result = await castToDevice(deviceId, item.path, {
        resume: context.resume,
        // 队列项记住加入时选择的字幕/音轨，自动连播沿用同一选择，避免每集重新猜默认轨。
        ...(item.subtitleMode ? { subtitleMode: item.subtitleMode } : {}),
        ...(item.subtitleTrack ? { subtitleTrack: item.subtitleTrack } : {}),
        ...(item.audioTrack ? { audioTrack: item.audioTrack } : {}),
        // 队列复用单文件投屏的字幕准备流程；auto 模式检测工具不可用等提示仍要浮到控制台。
        notify: (message) => broadcast({ type: "error", message }),
      });
      // 投屏代际已被新请求取代时静默退出；队列自身的 token 校验负责清理切换状态。
      if (!result) return;
      console.log(`[queue] 播放 ${item.name} -> ${deviceId}${context.auto ? "（自动连播）" : ""}`);
    },
    stopPlayback: async (deviceId) => {
      await dlna.control(deviceId, "stop");
    },
    broadcast: (view) => broadcast({ type: "queue", deviceId: view.deviceId, queue: view }),
    onError: (_deviceId, message) => broadcast({ type: "error", message }),
  });

  const clearCastStartTimeout = (deviceId: string): void => {
    const pending = pendingStartTimers.get(deviceId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingStartTimers.delete(deviceId);
  };

  /**
   * 投屏指令下发后启动兜底计时。部分电视会接受 SetAVTransportURI/Play 却始终不进入 playing，
   * 设备卡片会一直显示“投屏中”。超时后主动结束会话并提示，避免状态永久悬挂。
   */
  const armCastStartTimeout = (deviceId: string): void => {
    clearCastStartTimeout(deviceId);
    // 极速响应或队列切换时，电视可能在 play() 返回前就已上报 playing；
    // 此时不能再武装计时器，否则会在正常播放途中误报“投屏启动超时”。
    if (!options.history.getActiveView(deviceId) || options.history.hasStarted(deviceId)) return;
    const token = ++castStartToken;
    const timeoutMs = resolveCastStartTimeoutMs();
    const timer = setTimeout(() => {
      const current = pendingStartTimers.get(deviceId);
      if (!current || current.token !== token) return;
      pendingStartTimers.delete(deviceId);
      if (!options.history.getActiveView(deviceId)) return;
      // 先停止设备再清历史，避免电视稍后上报 playing 时又变成“投屏中”。
      if (devices.has(deviceId)) {
        devices.control(deviceId, "stop");
      } else if (dlna.has(deviceId)) {
        void dlna.control(deviceId, "stop").catch((error: unknown) => {
          console.warn(`[console] 投屏启动超时后停止 DLNA 失败 ${deviceId}: ${(error as Error).message}`);
        });
      }
      options.history.stopPlayback(deviceId);
      playQueue.handleTvStatus(deviceId, { state: "error", positionMs: 0, durationMs: 0 });
      broadcastDevices();
      broadcast({
        type: "error",
        message: `投屏启动超时（电视未在 ${Math.round(timeoutMs / 1000)} 秒内开始播放），已自动结束本次投屏`,
      });
    }, timeoutMs);
    timer.unref?.();
    pendingStartTimers.set(deviceId, { token, timer });
  };

  /** 队列加入前校验：路径必须位于媒体库内、是存在的视频文件。 */
  const resolveQueueVideo = async (relPath: string): Promise<{ path: string; name: string }> => {
    const lexical = resolveWithin(mediaRoot, relPath);
    if (!lexical) throw new ConsoleActionError("路径非法");
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(lexical);
    } catch {
      throw new ConsoleActionError("文件不存在");
    }
    const target = await resolveWithinReal(mediaRoot, relPath);
    if (!target) throw new ConsoleActionError("路径非法");
    if (!stat.isFile()) throw new ConsoleActionError("只能把视频加入队列");
    if (!mimeTypeOf(target).startsWith("video/")) throw new ConsoleActionError("只能把视频加入队列");
    const realRoot = await fs.promises.realpath(mediaRoot);
    const actualRelPath = path.relative(realRoot, target).replace(/\\/g, "/");
    if (!actualRelPath || actualRelPath.startsWith("../")) throw new ConsoleActionError("路径非法");
    return { path: actualRelPath, name: path.basename(target) };
  };

  const handleTvStatus = (deviceId: string, status: TvStatusPayload): void => {
    const wasCasting = options.history.getActiveView(deviceId) !== null;
    // 播放器刚创建时可能先上报一次 idle（例如 ExoPlayer 初始 onIsPlayingChanged(false)），
    // 这不是播放结束；只有已经真正开始过播放，idle 才代表会话结束。error 则始终结束。
    const wasStarted = options.history.hasStarted(deviceId);
    if (status.state === "playing" || status.state === "error" || (status.state === "idle" && wasStarted)) {
      clearCastStartTimeout(deviceId);
    }
    const update = options.history.record(deviceId, status);
    if (update) broadcastHistory();
    if (wasCasting && (status.state === "error" || (status.state === "idle" && wasStarted))) {
      options.history.stopPlayback(deviceId);
      broadcastDevices();
    }
    broadcast({ type: "tvStatus", deviceId, ...status });
    playQueue.handleTvStatus(deviceId, status);
    if (status.state === "playing") {
      const seekPositionMs = pendingSeeks.get(deviceId);
      if (seekPositionMs !== undefined) {
        pendingSeeks.delete(deviceId);
        devices.control(deviceId, "seek", seekPositionMs);
      }
    }
  };

  const handleDeviceError = (deviceId: string, message: string): void => {
    clearCastStartTimeout(deviceId);
    if (options.history.clearForDevice(deviceId)) broadcastHistory();
    // 设备错误可能没有伴随 tvStatus，重复广播一次设备列表，避免卡片停留在“投屏中”。
    broadcastDevices();
    broadcast({ type: "error", message });
  };

  const cleanupDeviceState = (deviceId: string): void => {
    nextCastEpoch(deviceId);
    pendingSeeks.delete(deviceId);
    clearCastStartTimeout(deviceId);
    options.history.forgetDevice(deviceId);
    void playQueue.clear(deviceId, { stopPlayback: false }).catch((error: unknown) => {
      console.warn(`[console] 清理设备队列失败 ${deviceId}: ${(error as Error).message}`);
    });
    broadcastDevices();
  };

  devices.onDevicesChanged = broadcastDevices;
  devices.onTvStatus = (deviceId, status) => handleTvStatus(deviceId, status);
  devices.onDeviceError = (deviceId, message) => handleDeviceError(deviceId, message);
  dlna.onDevicesChanged = broadcastDevices;
  dlna.onTvStatus = (deviceId, status) => handleTvStatus(deviceId, status);
  dlna.onDeviceError = (deviceId, message) => handleDeviceError(deviceId, message);
  dlna.onDeviceRemoved = cleanupDeviceState;
  dlna.onPlaybackEnded = (deviceId) => playQueue.handlePlaybackEnded(deviceId);

  wss.on("connection", (ws, req) => {
    if (wss.clients.size > MAX_CONNECTIONS) {
      ws.close(1013, "too many connections");
      return;
    }
    // 先校验 Origin：恶意网页不能用错误令牌反复连接，把同 IP 的正常控制台锁死。
    if (!originAllowed(req.headers.origin, req.headers.host, options.publicBaseUrl)) {
      ws.close(1008, "bad origin");
      return;
    }
    const ip = clientIp(req as { socket: { remoteAddress?: string } });
    const now = Date.now();
    pruneAuthFailures(now);
    const failure = authFailures.get(ip);
    if (failure && failure.blockedUntil > now) {
      ws.close(1008, "unauthorized");
      return;
    }

    const requestUrl = new URL(req.url ?? "/console", "http://localhost");
    const token = requestUrl.searchParams.get("token") ?? String(req.headers["x-casthub-token"] ?? "");
    if (!safeTokenEquals(options.consoleToken, token)) {
      const next = { count: (failure?.count ?? 0) + 1, blockedUntil: 0 };
      if (next.count >= MAX_AUTH_FAILURES) next.blockedUntil = now + AUTH_BLOCK_MS;
      authFailures.set(ip, next);
      ws.close(1008, "unauthorized");
      return;
    }
    authFailures.delete(ip);

    authorized.add(ws);
    let messageWindowStart = Date.now();
    let messageCount = 0;
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }, HEARTBEAT_INTERVAL_MS);
    ws.on("pong", () => {
      alive = true;
    });
    ws.on("close", () => clearInterval(heartbeat));

    sendJson(ws, { type: "devices", list: allDevices() });
    sendJson(ws, { type: "history", list: formatHistoryList() });
    if (options.networkSettings) sendJson(ws, { type: "networkSettings", settings: options.networkSettings.view() });
    for (const view of playQueue.list()) sendJson(ws, { type: "queue", deviceId: view.deviceId, queue: view });

    ws.on("message", async (data) => {
      if (rawDataLength(data) > MAX_MESSAGE_BYTES) {
        sendJson(ws, { type: "error", message: "消息过大" });
        return;
      }
      const current = Date.now();
      if (current - messageWindowStart > MESSAGE_WINDOW_MS) {
        messageWindowStart = current;
        messageCount = 0;
      }
      messageCount += 1;
      if (messageCount > MAX_MESSAGES_PER_WINDOW) {
        sendJson(ws, { type: "error", message: "消息过于频繁" });
        ws.close(1008, "rate limited");
        return;
      }

      let msg: ConsolePayload;
      try {
        const parsed = JSON.parse(data.toString());
        if (!parsed || typeof parsed !== "object") throw new Error("not object");
        msg = parsed as ConsolePayload;
      } catch {
        sendJson(ws, { type: "error", message: "非法 JSON 消息" });
        return;
      }

      try {
        switch (msg.type) {
          case "addDevice": {
            const address = String(msg.address ?? "");
            if (dlna.findByAddress(address)) {
              sendJson(ws, { type: "error", message: DLNA_MANUAL_ERROR });
              break;
            }
            let device: ReturnType<DeviceManager["add"]>;
            try {
              device = devices.add(address, String(msg.token ?? ""));
            } catch (error) {
              sendJson(ws, { type: "error", message: (error as Error).message });
              break;
            }
            broadcastDevices();
            console.log(`[console] 添加设备 ${device.address} (${device.id})`);
            break;
          }
          case "removeDevice": {
            const id = String(msg.id ?? "");
            if (dlna.has(id)) {
              sendJson(ws, { type: "error", message: DLNA_MANUAL_ERROR });
              break;
            }
            devices.remove(id);
            cleanupDeviceState(id);
            broadcastDevices();
            break;
          }
          case "reconnectDevice": {
            const id = String(msg.id ?? "");
            if (!devices.reconnect(id)) {
              sendJson(ws, { type: "error", message: "设备不存在或已在线" });
              break;
            }
            broadcastDevices();
            console.log(`[console] 重连设备 ${id}`);
            break;
          }
          case "updateDeviceToken": {
            const id = String(msg.id ?? "");
            let device: ReturnType<DeviceManager["updateToken"]>;
            try {
              device = devices.updateToken(id, String(msg.token ?? ""));
            } catch (error) {
              sendJson(ws, { type: "error", message: (error as Error).message });
              break;
            }
            if (!device) {
              sendJson(ws, { type: "error", message: "设备不存在" });
              break;
            }
            broadcastDevices();
            console.log(`[console] 更新配对码并重连设备 ${id}`);
            break;
          }
          case "refreshDevices": {
            const reconnecting = devices.reconnectOffline();
            await dlna.discover();
            broadcastDevices();
            sendJson(ws, { type: "devicesRefreshed", reconnecting });
            break;
          }
          case "getHistory": {
            sendJson(ws, { type: "history", list: formatHistoryList() });
            break;
          }
          case "getSubtitles": {
            const relPath = String(msg.path ?? "");
            const respondEmpty = (message: string): void => {
              sendJson(ws, {
                type: "subtitles",
                path: relPath,
                list: {
                  tracks: [],
                  autoTrackId: null,
                  tools: { ffprobe: false, ffmpeg: false },
                  warning: message,
                },
              });
            };
            const target = await resolveWithinReal(mediaRoot, relPath);
            if (!target) {
              respondEmpty("路径非法");
              break;
            }
            let stat: fs.Stats;
            try {
              stat = await fs.promises.stat(target);
            } catch {
              respondEmpty("文件不存在");
              break;
            }
            if (!stat.isFile() || !mimeTypeOf(target).startsWith("video/")) {
              respondEmpty("只能为视频文件选择字幕");
              break;
            }
            let list: SubtitleTrackList;
            try {
              list = await listSubtitleTracks(target, mediaRoot);
            } catch (error) {
              respondEmpty("字幕检测失败：" + (error as Error).message);
              break;
            }
            sendJson(ws, { type: "subtitles", path: relPath, list });
            break;
          }
          case "getAudioTracks": {
            const relPath = String(msg.path ?? "");
            const respondEmpty = (message: string): void => {
              const list: AudioTrackList = {
                tracks: [],
                autoTrackId: null,
                tools: { ffprobe: false, ffmpeg: false },
                warning: message,
              };
              sendJson(ws, { type: "audioTracks", path: relPath, list });
            };
            const target = await resolveWithinReal(mediaRoot, relPath);
            if (!target) {
              respondEmpty("路径非法");
              break;
            }
            let stat: fs.Stats;
            try {
              stat = await fs.promises.stat(target);
            } catch {
              respondEmpty("文件不存在");
              break;
            }
            if (!stat.isFile() || !mimeTypeOf(target).startsWith("video/")) {
              respondEmpty("只能为视频文件选择音轨");
              break;
            }
            let list: AudioTrackList;
            try {
              list = await listAudioTracks(target);
            } catch (error) {
              respondEmpty("音轨检测失败：" + (error as Error).message);
              break;
            }
            sendJson(ws, { type: "audioTracks", path: relPath, list });
            break;
          }
          case "deleteHistory": {
            const filePath = String(msg.path ?? "");
            if (!filePath) {
              sendJson(ws, { type: "error", message: "缺少历史路径" });
              break;
            }
            options.history.remove(filePath);
            broadcastHistory();
            break;
          }
          case "clearHistory": {
            const removed = options.history.clear();
            broadcastHistory();
            console.log(`[console] 清空播放历史 ${removed} 条`);
            break;
          }
          case "queueAdd": {
            const deviceId = String(msg.deviceId ?? "");
            if (!dlna.has(deviceId)) {
              sendJson(ws, {
                type: "error",
                message: devices.has(deviceId) ? "队列功能暂只支持 DLNA" : "设备不存在",
              });
              break;
            }
            try {
              const item = await resolveQueueVideo(String(msg.path ?? ""));
              const mode = resolveSubtitleMode(msg);
              if (!mode) {
                sendJson(ws, { type: "error", message: "未知字幕模式" });
                break;
              }
              let subtitleTrack: string | undefined;
              if (msg.subtitleTrack !== undefined && msg.subtitleTrack !== null && msg.subtitleTrack !== "") {
                const raw = String(msg.subtitleTrack).trim();
                if (raw && raw !== "auto") {
                  if (/^\d+$/.test(raw)) {
                    subtitleTrack = "embedded:" + raw;
                  } else if (raw.startsWith("embedded:") || raw.startsWith("external:")) {
                    subtitleTrack = raw;
                  } else {
                    sendJson(ws, { type: "error", message: "字幕轨标识非法" });
                    break;
                  }
                }
              }
              const audioTrack = parseAudioTrackId(msg.audioTrack);
              if (audioTrack === null) {
                sendJson(ws, { type: "error", message: "音轨标识非法" });
                break;
              }
              const before = playQueue.get(deviceId);
              const wasEmpty = !before || before.items.length === 0;
              playQueue.add(deviceId, {
                ...item,
                subtitleMode: mode,
                ...(subtitleTrack ? { subtitleTrack } : {}),
                ...(audioTrack ? { audioTrack } : {}),
              });
              const current = playQueue.get(deviceId);
              if (wasEmpty && current && current.state === "idle" && current.currentIndex === -1) {
                await playQueue.play(deviceId);
              }
            } catch (error) {
              sendJson(ws, { type: "error", message: (error as Error).message });
            }
            break;
          }
          case "queuePlay": {
            const deviceId = String(msg.deviceId ?? "");
            if (!dlna.has(deviceId)) {
              sendJson(ws, {
                type: "error",
                message: devices.has(deviceId) ? "队列功能暂只支持 DLNA" : "设备不存在",
              });
              break;
            }
            try {
              await playQueue.play(deviceId);
            } catch (error) {
              sendJson(ws, { type: "error", message: (error as Error).message });
            }
            break;
          }
          case "queueRemove": {
            const deviceId = String(msg.deviceId ?? "");
            if (!dlna.has(deviceId)) {
              sendJson(ws, {
                type: "error",
                message: devices.has(deviceId) ? "队列功能暂只支持 DLNA" : "设备不存在",
              });
              break;
            }
            try {
              playQueue.remove(deviceId, Number(msg.index));
            } catch (error) {
              sendJson(ws, { type: "error", message: (error as Error).message });
            }
            break;
          }
          case "queueClear": {
            const deviceId = String(msg.deviceId ?? "");
            if (!dlna.has(deviceId)) {
              sendJson(ws, {
                type: "error",
                message: devices.has(deviceId) ? "队列功能暂只支持 DLNA" : "设备不存在",
              });
              break;
            }
            nextCastEpoch(deviceId);
            await playQueue.clear(deviceId, { stopPlayback: true });
            break;
          }
          case "cast": {
            const deviceId = String(msg.deviceId ?? "");
            const relPath = String(msg.path ?? "");
            // 普通“投屏/从头”是单文件操作：先清空该 DLNA 设备的旧队列，避免后台继续跳。
            // 清空前先做轻量预检，路径非法/文件不存在时不能丢掉用户已有队列。
            if (dlna.has(deviceId) && (playQueue.get(deviceId)?.items.length ?? 0) > 0) {
              const preflight = await resolveWithinReal(mediaRoot, relPath);
              let preflightStat: fs.Stats | null = null;
              if (preflight) {
                try {
                  preflightStat = await fs.promises.stat(preflight);
                } catch {
                  preflightStat = null;
                }
              }
              if (!preflight || !preflightStat || !preflightStat.isFile()) {
                sendJson(ws, { type: "error", message: !preflight ? "路径非法" : "文件不存在" });
                break;
              }
              await playQueue.clear(deviceId, { stopPlayback: false });
            }
            const mode = resolveSubtitleMode(msg);
            if (!mode) {
              sendJson(ws, { type: "error", message: "未知字幕模式" });
              break;
            }
            let subtitleTrack: string | undefined;
            if (msg.subtitleTrack !== undefined && msg.subtitleTrack !== null && msg.subtitleTrack !== "") {
              const raw = String(msg.subtitleTrack).trim();
              if (raw && raw !== "auto") {
                // 兼容旧版控制台传数字索引（仅内嵌轨）。
                if (/^\d+$/.test(raw)) {
                  subtitleTrack = "embedded:" + raw;
                } else if (raw.startsWith("embedded:") || raw.startsWith("external:")) {
                  subtitleTrack = raw;
                } else {
                  sendJson(ws, { type: "error", message: "字幕轨标识非法" });
                  break;
                }
              }
            }
            const audioTrack = parseAudioTrackId(msg.audioTrack);
            if (audioTrack === null) {
              sendJson(ws, { type: "error", message: "音轨标识非法" });
              break;
            }
            try {
              const result = await castToDevice(deviceId, relPath, {
                resume: msg.resume !== false,
                subtitleMode: mode,
                ...(subtitleTrack !== undefined ? { subtitleTrack } : {}),
                ...(audioTrack !== undefined ? { audioTrack } : {}),
                notify: (message) => sendJson(ws, { type: "error", message }),
              });
              if (!result) break;
              console.log(
                `[console] 投屏 ${result.actualRelPath} -> ${deviceId}${result.resumePositionMs !== null ? `（续播 ${result.resumePositionMs}ms）` : ""}`,
              );
            } catch (error) {
              if (error instanceof ConsoleActionError) {
                sendJson(ws, { type: "error", message: error.message });
                break;
              }
              throw error;
            }
            break;
          }
          case "control": {
            const deviceId = String(msg.deviceId ?? "");
            const action = String(msg.action ?? "");
            if (!["pause", "resume", "stop", "seek", "volume"].includes(action)) {
              sendJson(ws, { type: "error", message: `未知控制指令: ${action}` });
              return;
            }
            const positionMs = msg.positionMs === undefined ? undefined : Number(msg.positionMs);
            const value = msg.value === undefined ? undefined : Number(msg.value);
            // 手动停止立即作废仍在准备中的旧投屏；直到下一次显式 play/queuePlay 才恢复自动连播。
            if (action === "stop" && (devices.has(deviceId) || dlna.has(deviceId))) {
              nextCastEpoch(deviceId);
              pendingSeeks.delete(deviceId);
            }
            if (action === "stop") playQueue.suppressAutoNext(deviceId);
            if (devices.has(deviceId)) {
              if (action === "volume") {
                sendJson(ws, { type: "error", message: "casthub 设备不支持音量控制" });
                break;
              }
              const ok = devices.control(deviceId, action as "pause" | "resume" | "stop" | "seek", positionMs);
              if (!ok) sendJson(ws, { type: "error", message: "设备不在线或参数错误" });
              if (ok && action === "stop") {
                clearCastStartTimeout(deviceId);
                options.history.stopPlayback(deviceId);
                broadcastDevices();
              }
            } else if (dlna.has(deviceId)) {
              try {
                const ok = await dlna.control(
                  deviceId,
                  action as "pause" | "resume" | "stop" | "seek" | "volume",
                  positionMs,
                  value,
                );
                if (!ok) {
                  sendJson(ws, {
                    type: "error",
                    message: action === "volume" ? "音量控制失败（设备可能不支持）" : "设备不在线或参数错误",
                  });
                }
                if (ok && action === "stop") {
                  clearCastStartTimeout(deviceId);
                  options.history.stopPlayback(deviceId);
                  broadcastDevices();
                }
              } catch (error) {
                if (action !== "volume") throw error;
                console.error("[console-ws] 音量控制失败:", error);
                sendJson(ws, { type: "error", message: "音量控制失败（设备可能不支持）" });
              }
            } else {
              sendJson(ws, { type: "error", message: "设备不存在" });
            }
            break;
          }
          case "getNetworkSettings": {
            if (!options.networkSettings) {
              sendJson(ws, { type: "error", message: "网络设置不可用" });
              break;
            }
            sendJson(ws, { type: "networkSettings", settings: options.networkSettings.view() });
            break;
          }
          case "saveNetworkSettings": {
            if (!options.networkSettings) {
              sendJson(ws, { type: "error", message: "网络设置不可用" });
              break;
            }
            try {
              const settings = options.networkSettings.save({
                proxy: msg.proxy,
                githubMirror: msg.githubMirror,
                githubToken: msg.githubToken,
                catalogUrl: msg.catalogUrl,
                clearGithubToken: msg.clearGithubToken,
              });
              sendJson(ws, { type: "networkSettings", settings, saved: true });
              console.log("[console] 网络设置已更新");
            } catch (error) {
              sendJson(ws, { type: "error", message: "保存网络设置失败: " + (error as Error).message });
            }
            break;
          }
          case "getDesktopInfo": {
            if (!options.tvDesktop) {
              sendJson(ws, { type: "error", message: "电视助手不可用" });
              break;
            }
            try {
              const info = await options.tvDesktop.info(allDevices(), {
                force: msg.force === true,
                deviceId: msg.deviceId === undefined ? undefined : String(msg.deviceId),
                appId: msg.appId === undefined ? undefined : String(msg.appId),
                variantId: msg.variantId === undefined ? undefined : String(msg.variantId),
              });
              sendJson(ws, { type: "desktopInfo", ...info });
            } catch (error) {
              sendJson(ws, { type: "error", message: "读取电视助手信息失败: " + (error as Error).message });
            }
            break;
          }
          case "installDesktop": {
            if (!options.tvDesktop) {
              sendJson(ws, { type: "error", message: "电视助手不可用" });
              break;
            }
            const deviceId = String(msg.deviceId ?? "");
            const apkUrl = msg.apkUrl === undefined ? undefined : String(msg.apkUrl);
            try {
              const result = await options.tvDesktop.install(allDevices(), deviceId, {
                apkUrl,
                allowUnverified: msg.allowUnverified === true,
                appId: msg.appId === undefined ? undefined : String(msg.appId),
                variantId: msg.variantId === undefined ? undefined : String(msg.variantId),
                installMethod:
                  msg.installMethod === "multiscreen" ? "multiscreen" : msg.installMethod === "adb" ? "adb" : undefined,
                onProgress: (percent) => {
                  sendJson(ws, { type: "desktopProgress", action: "install", percent });
                },
              });
              sendJson(ws, { type: "desktopResult", ...result });
              console.log(`[console] 电视助手安装 ${result.ok ? "成功" : "失败"}: ${result.message}`);
            } catch (error) {
              sendJson(ws, { type: "error", message: (error as Error).message });
            }
            break;
          }
          case "uninstallDesktop": {
            if (!options.tvDesktop) {
              sendJson(ws, { type: "error", message: "电视助手不可用" });
              break;
            }
            const deviceId = String(msg.deviceId ?? "");
            try {
              const result = await options.tvDesktop.uninstall(allDevices(), deviceId, {
                appId: msg.appId === undefined ? undefined : String(msg.appId),
                variantId: msg.variantId === undefined ? undefined : String(msg.variantId),
              });
              sendJson(ws, { type: "desktopResult", ...result });
              console.log(`[console] 电视助手还原 ${result.ok ? "成功" : "失败"}: ${result.message}`);
            } catch (error) {
              sendJson(ws, { type: "error", message: (error as Error).message });
            }
            break;
          }
          default:
            sendJson(ws, { type: "error", message: `未知消息类型: ${String(msg.type)}` });
        }
      } catch (error) {
        if (error instanceof ConsoleActionError) {
          sendJson(ws, { type: "error", message: error.message });
        } else {
          console.error("[console-ws] 处理消息失败:", error);
          sendJson(ws, { type: "error", message: "操作失败" });
        }
      }
    });

    ws.on("close", () => authorized.delete(ws));
    ws.on("error", (error) => {
      console.error("[console-ws] 客户端错误:", error.message);
    });
  });

  return wss;
}
