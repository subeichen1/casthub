// 音轨/字幕探测与投屏轨道策略：纯决策逻辑，不持有任何模块级可变状态，也不感知 WS。
//
// 这里只做“给定媒体与上下文，产出可下发给电视的播放计划”，所有 I/O 通过 ./embedded-subtitles、
// ./subtitles、./subtitle-tracks、./audio-tracks、./files 的既有函数完成，便于单独测试与复用。
import * as path from "node:path";
import type { DevicePlayAudio, DevicePlaySubtitle } from "./devices";
import { buildEmbeddedMediaUrl, buildEmbeddedSubtitleUrl, buildSubtitleUrl } from "./files";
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
import { resolveAudioTrack } from "./audio-tracks";
import { isAppEmbeddedSubtitleCodecSupported, listSubtitleTracks, resolveSubtitleTrack } from "./subtitle-tracks";
import { ConsoleActionError } from "./console-errors";
import { createSingleMediaRootRegistry, type MediaRootRegistry } from "./media-roots";

export type SubtitleMode = "auto" | "server" | "off";

/** 轨道计划只读取这些稳定配置，替代原先对 attachConsoleWs 闭包的捕获。 */
export interface TrackPlannerContext {
  /** 媒体库根目录（可能为符号链接路径）。 */
  readonly mediaRoot: string;
  /** 媒体库真实路径；planner 内部仍以调用点显式传入的 realRoot 为准，避免解析时机不同导致签名路径不一致。 */
  readonly realMediaRoot: string;
  readonly publicBaseUrl: string;
  readonly mediaSigningKey: Buffer;
  readonly embeddedCacheDir: string;
  /** 多根注册表；缺省时按 mediaRoot 构造单根注册表，保持既有调用方零改动。 */
  readonly mediaRoots?: MediaRootRegistry;
}

/** 统一解析上下文里的媒体根：显式注册表优先，否则退回单根包装。 */
function resolveRoots(ctx: TrackPlannerContext): MediaRootRegistry {
  return ctx.mediaRoots ?? createSingleMediaRootRegistry(ctx.mediaRoot);
}

export interface DlnaSubtitlePlan {
  mediaUrl: string;
  subtitleUrl: string | null;
  warning?: string;
}

export interface AppSubtitlePlan {
  subtitle?: DevicePlaySubtitle;
}

export interface AppAudioPlan {
  audio?: DevicePlayAudio;
}

// /api/subtitle 会把外挂字幕统一转成 SRT，因此 APP 端外挂字幕的 MIME 始终是 SubRip。
export const APP_EXTERNAL_SUBTITLE_MIME = "application/x-subrip";

export function resolveSubtitleMode(msg: Record<string, unknown>): SubtitleMode | null {
  const raw = msg.subtitleMode;
  if (raw !== undefined) {
    if (raw === "auto" || raw === "server" || raw === "off") return raw;
    return null;
  }
  return msg.subtitles === false ? "off" : "auto";
}

/** 解析音轨选择：undefined 表示自动；null 表示非法。兼容旧版数字索引。 */
export function parseAudioTrackId(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = String(raw).trim();
  if (!value || value === "auto") return undefined;
  if (/^\d+$/.test(value)) return "embedded:" + value;
  if (/^embedded:\d+$/.test(value)) return value;
  return null;
}

/** APP 端音轨：内嵌音轨交给 ExoPlayer 原生选轨（不依赖媒体库上下文）。 */
export async function prepareAppAudioPlan(target: string, requestedTrackId: string | undefined): Promise<AppAudioPlan> {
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
}

/** APP 端字幕：内嵌轨交给 ExoPlayer 原生选轨，外挂轨生成签名 URL 后随播放指令下发。 */
export async function prepareAppSubtitlePlan(
  ctx: TrackPlannerContext,
  target: string,
  mode: SubtitleMode,
  requestedTrackId: string | undefined,
  _realRoot: string,
): Promise<AppSubtitlePlan> {
  if (mode === "off") return { subtitle: { source: "off" } };
  if (!requestedTrackId || requestedTrackId === "auto") {
    // APP 的 ExoPlayer 能自动选中内嵌轨；但外挂字幕不在媒体容器里，auto 必须由中枢显式下发，
    // 否则只有外挂字幕的视频在“自动”模式下不会显示任何字幕。
    if (mode === "auto") {
      const roots = resolveRoots(ctx);
      const list = await listSubtitleTracks(target, roots);
      // 有 ExoPlayer 能解码的内嵌轨时交给它自动选；内嵌轨全是 PGS/DVB 等图片字幕时，
      // ExoPlayer 不会选中任何字幕，此时必须回退到外挂字幕。
      const hasAppSupportedEmbedded = list.tracks.some((track) => track.source === "embedded" && track.supports.app);
      const autoExternal = hasAppSupportedEmbedded
        ? undefined
        : list.tracks.find((track) => track.source === "external" && track.supports.app);
      if (autoExternal) {
        const resolved = await resolveSubtitleTrack(target, roots, autoExternal.id);
        if (resolved?.source === "external") {
          return {
            subtitle: {
              source: "external",
              url: buildSubtitleUrl(ctx.publicBaseUrl, roots, resolved.candidate.path, ctx.mediaSigningKey),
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
  const roots = resolveRoots(ctx);
  const resolved = await resolveSubtitleTrack(target, roots, requestedTrackId);
  if (!resolved) throw new ConsoleActionError("字幕轨不存在或已失效");
  if (resolved.source === "external") {
    const format = resolved.candidate.format;
    if (format === "smi" || format === "sub") {
      throw new ConsoleActionError("该外挂字幕格式暂不支持 APP 投屏");
    }
    return {
      subtitle: {
        source: "external",
        url: buildSubtitleUrl(ctx.publicBaseUrl, roots, resolved.candidate.path, ctx.mediaSigningKey),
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
}

/** DLNA 指定轨道：文本字幕由服务器抽取，外挂字幕通过签名 URL 提供给电视。 */
async function prepareExplicitDlnaSubtitlePlan(
  ctx: TrackPlannerContext,
  target: string,
  requestedTrackId: string,
  mediaUrl: string,
  realRoot: string,
  audioStreamIndex?: number,
): Promise<DlnaSubtitlePlan> {
  const roots = resolveRoots(ctx);
  const resolved = await resolveSubtitleTrack(target, roots, requestedTrackId);
  if (!resolved) throw new ConsoleActionError("字幕轨不存在或已失效");
  if (resolved.source === "external") {
    const externalUrl = buildSubtitleUrl(ctx.publicBaseUrl, roots, resolved.candidate.path, ctx.mediaSigningKey);
    // 外挂字幕需要电视通过 HEAD 的 CaptionInfo.sec 发现；subtitles=0 会连同该响应头一起禁用，
    // 因此这里不能简单加 withSubtitleFlag，否则 Samsung 等电视虽然收到 DIDL 也拿不到字幕。
    // 但视频文件自带内嵌字幕时，电视可能同时渲染内嵌轨和外挂轨（重复字幕）。
    // 此时生成一份去字幕副本，并通过 embedded-media 同时提供外挂 SRT。
    if (audioStreamIndex !== undefined) {
      try {
        const materialized = await materializeExternalSubtitleToSrt(
          resolved.candidate.path,
          resolved.candidate.format,
          { cacheDir: ctx.embeddedCacheDir },
        );
        const stripped = await createSubtitleStrippedVideo(target, {
          cacheDir: ctx.embeddedCacheDir,
          audioStreamIndex,
        });
        return {
          mediaUrl: buildEmbeddedMediaUrl(
            ctx.publicBaseUrl,
            ctx.embeddedCacheDir,
            stripped.videoPath,
            ctx.mediaSigningKey,
            materialized.srtPath,
          ),
          subtitleUrl: buildEmbeddedSubtitleUrl(
            ctx.publicBaseUrl,
            ctx.embeddedCacheDir,
            materialized.srtPath,
            ctx.mediaSigningKey,
          ),
        };
      } catch (error) {
        throw new ConsoleActionError("生成外挂字幕与音轨副本失败: " + (error as Error).message);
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
            { cacheDir: ctx.embeddedCacheDir },
          );
          const stripped = await createSubtitleStrippedVideo(target, {
            cacheDir: ctx.embeddedCacheDir,
          });
          return {
            mediaUrl: buildEmbeddedMediaUrl(
              ctx.publicBaseUrl,
              ctx.embeddedCacheDir,
              stripped.videoPath,
              ctx.mediaSigningKey,
              materialized.srtPath,
            ),
            subtitleUrl: buildEmbeddedSubtitleUrl(
              ctx.publicBaseUrl,
              ctx.embeddedCacheDir,
              materialized.srtPath,
              ctx.mediaSigningKey,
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
    throw new ConsoleActionError("图片字幕（PGS/VobSub 等）不支持 DLNA 投屏，请选择文本字幕");
  }
  const probe = await probeEmbeddedSubtitles(target);
  if (!probe.available) throw new ConsoleActionError("无法检测内嵌字幕，请确认 ffmpeg/ffprobe 可用");
  return prepareServerSubtitlePlan(
    ctx,
    target,
    resolved.track.streamIndex,
    mediaUrl,
    realRoot,
    probe,
    audioStreamIndex,
  );
}

async function externalSubtitleUrl(
  ctx: TrackPlannerContext,
  target: string,
  _realRoot: string,
): Promise<string | null> {
  try {
    const candidates = await findSubtitleCandidates(target, { refresh: true });
    const selected = selectSubtitle(candidates);
    return selected ? buildSubtitleUrl(ctx.publicBaseUrl, resolveRoots(ctx), selected.path, ctx.mediaSigningKey) : null;
  } catch (error) {
    // 字幕不可用不阻断视频投屏。
    console.error(`[console] 字幕选择失败: ${(error as Error).message}`);
    return null;
  }
}

/** DLNA 选择音轨依赖服务器无损 remux，必须同时具备 ffmpeg 与 ffprobe。 */
async function ensureDlnaAudioTools(): Promise<void> {
  const tools = await detectEmbeddedSubtitleTools();
  if (!tools.ffmpeg || !tools.ffprobe) {
    throw new ConsoleActionError("DLNA 切换音轨需要 ffmpeg/ffprobe，当前不可用");
  }
}

/** 只锁定音轨、不带字幕的 DLNA 播放副本。 */
async function prepareDlnaAudioOnlyPlan(
  ctx: TrackPlannerContext,
  target: string,
  mediaUrl: string,
  audioStreamIndex: number,
  warning?: string,
): Promise<DlnaSubtitlePlan> {
  if (audioStreamIndex === undefined) {
    return { mediaUrl: withSubtitleFlag(mediaUrl, true), subtitleUrl: null, ...(warning ? { warning } : {}) };
  }
  try {
    const stripped = await createSubtitleStrippedVideo(target, {
      cacheDir: ctx.embeddedCacheDir,
      audioStreamIndex,
    });
    return {
      mediaUrl: buildEmbeddedMediaUrl(ctx.publicBaseUrl, ctx.embeddedCacheDir, stripped.videoPath, ctx.mediaSigningKey),
      subtitleUrl: null,
      ...(warning ? { warning } : {}),
    };
  } catch (error) {
    throw new ConsoleActionError("生成音轨副本失败: " + (error as Error).message);
  }
}

/** DLNA 外挂字幕计划；选择音轨时同时生成“锁定音轨 + 去内嵌字幕”的副本。 */
async function prepareExternalDlnaSubtitlePlan(
  ctx: TrackPlannerContext,
  target: string,
  mediaUrl: string,
  _realRoot: string,
  audioStreamIndex: number | undefined,
  warningIfNone: string,
): Promise<DlnaSubtitlePlan> {
  let selected: Awaited<ReturnType<typeof selectSubtitle>> = null;
  try {
    const candidates = await findSubtitleCandidates(target, { refresh: true });
    selected = selectSubtitle(candidates);
  } catch (error) {
    console.error("[console] 字幕选择失败: " + (error as Error).message);
  }
  if (!selected) {
    if (audioStreamIndex !== undefined) {
      return prepareDlnaAudioOnlyPlan(ctx, target, mediaUrl, audioStreamIndex, warningIfNone);
    }
    return { mediaUrl, subtitleUrl: null, warning: warningIfNone };
  }
  if (audioStreamIndex === undefined) {
    return {
      mediaUrl,
      subtitleUrl: buildSubtitleUrl(ctx.publicBaseUrl, resolveRoots(ctx), selected.path, ctx.mediaSigningKey),
    };
  }
  try {
    const materialized = await materializeExternalSubtitleToSrt(selected.path, selected.format, {
      cacheDir: ctx.embeddedCacheDir,
    });
    const stripped = await createSubtitleStrippedVideo(target, {
      cacheDir: ctx.embeddedCacheDir,
      audioStreamIndex,
    });
    return {
      mediaUrl: buildEmbeddedMediaUrl(
        ctx.publicBaseUrl,
        ctx.embeddedCacheDir,
        stripped.videoPath,
        ctx.mediaSigningKey,
        materialized.srtPath,
      ),
      subtitleUrl: buildEmbeddedSubtitleUrl(
        ctx.publicBaseUrl,
        ctx.embeddedCacheDir,
        materialized.srtPath,
        ctx.mediaSigningKey,
      ),
    };
  } catch (error) {
    throw new ConsoleActionError("生成外挂字幕与音轨副本失败: " + (error as Error).message);
  }
}

/** 音轨已锁定但字幕仍交给电视直接渲染（保留内嵌字幕轨）。 */
async function prepareDlnaKeepEmbeddedAudioPlan(
  ctx: TrackPlannerContext,
  target: string,
  audioStreamIndex: number,
  warning: string,
): Promise<DlnaSubtitlePlan> {
  try {
    const copy = await createAudioSelectedVideo(target, {
      cacheDir: ctx.embeddedCacheDir,
      audioStreamIndex,
    });
    return {
      mediaUrl: buildEmbeddedMediaUrl(ctx.publicBaseUrl, ctx.embeddedCacheDir, copy.videoPath, ctx.mediaSigningKey),
      subtitleUrl: null,
      warning,
    };
  } catch (error) {
    throw new ConsoleActionError("生成音轨副本失败: " + (error as Error).message);
  }
}

function withSubtitleFlag(mediaUrl: string, disabled: boolean): string {
  if (!disabled) return mediaUrl;
  // 旧 subtitles=false 路径已在媒体 URL 上带过一次标记，避免重复参数被解析成数组。
  return /[?&]subtitles=0(?:&|$)/.test(mediaUrl) ? mediaUrl : `${mediaUrl}&subtitles=0`;
}

/** 把选中的内嵌文本字幕抽成外挂 SRT，并生成一份去字幕副本供 DLNA 播放。 */
async function prepareServerSubtitlePlan(
  ctx: TrackPlannerContext,
  target: string,
  requestedStreamIndex: number | undefined,
  mediaUrl: string,
  realRoot: string,
  probe: EmbeddedSubtitleProbe,
  audioStreamIndex?: number,
): Promise<DlnaSubtitlePlan> {
  const textTracks = probe.tracks.filter((track) => track.kind === "text");
  if (textTracks.length === 0) {
    if (probe.tracks.some((track) => track.kind === "bitmap")) {
      throw new ConsoleActionError("内嵌字幕为图片字幕，当前版本不支持服务器字幕模式");
    }
    if (audioStreamIndex !== undefined) {
      return prepareExternalDlnaSubtitlePlan(
        ctx,
        target,
        mediaUrl,
        realRoot,
        audioStreamIndex,
        "未找到可用的外挂字幕，已关闭字幕",
      );
    }
    return { mediaUrl, subtitleUrl: await externalSubtitleUrl(ctx, target, realRoot) };
  }

  const tools = await detectEmbeddedSubtitleTools();
  if (!tools.ffprobe)
    throw new ConsoleActionError("无法检测内嵌字幕：ffprobe 不可用，服务器字幕模式需要 ffmpeg/ffprobe");
  if (!tools.ffmpeg) throw new ConsoleActionError("服务器字幕模式需要 ffmpeg，当前不可用");
  const selected = await selectEmbeddedSubtitleTrack(probe.tracks, { requestedStreamIndex });
  if (!selected) throw new ConsoleActionError("指定的字幕轨不存在或不是文本字幕");

  let extracted: Awaited<ReturnType<typeof extractEmbeddedSubtitleToSrt>>;
  try {
    extracted = await extractEmbeddedSubtitleToSrt(target, selected, { cacheDir: ctx.embeddedCacheDir });
  } catch (error) {
    throw new ConsoleActionError(`抽取内嵌字幕失败: ${(error as Error).message}`);
  }
  let stripped: Awaited<ReturnType<typeof createSubtitleStrippedVideo>>;
  try {
    stripped = await createSubtitleStrippedVideo(target, {
      cacheDir: ctx.embeddedCacheDir,
      ...(audioStreamIndex !== undefined ? { audioStreamIndex } : {}),
    });
  } catch (error) {
    throw new ConsoleActionError(`生成去字幕副本失败: ${(error as Error).message}`);
  }
  return {
    mediaUrl: buildEmbeddedMediaUrl(
      ctx.publicBaseUrl,
      ctx.embeddedCacheDir,
      stripped.videoPath,
      ctx.mediaSigningKey,
      extracted.srtPath,
    ),
    subtitleUrl: buildEmbeddedSubtitleUrl(
      ctx.publicBaseUrl,
      ctx.embeddedCacheDir,
      extracted.srtPath,
      ctx.mediaSigningKey,
    ),
  };
}

export async function prepareDlnaSubtitlePlan(
  ctx: TrackPlannerContext,
  target: string,
  mode: SubtitleMode,
  requestedTrackId: string | undefined,
  mediaUrl: string,
  realRoot: string,
  audioStreamIndex?: number,
): Promise<DlnaSubtitlePlan> {
  if (audioStreamIndex !== undefined) await ensureDlnaAudioTools();
  if (mode === "off") {
    if (audioStreamIndex !== undefined) {
      return prepareDlnaAudioOnlyPlan(ctx, target, mediaUrl, audioStreamIndex);
    }
    return { mediaUrl: withSubtitleFlag(mediaUrl, true), subtitleUrl: null };
  }
  if (requestedTrackId && requestedTrackId !== "auto") {
    return prepareExplicitDlnaSubtitlePlan(ctx, target, requestedTrackId, mediaUrl, realRoot, audioStreamIndex);
  }
  if (mode === "auto") {
    const probe = await probeEmbeddedSubtitles(target);
    if (!probe.available) {
      // ffmpeg/ffprobe 缺失只影响“内嵌字幕探测”，不应连带禁用已有的外挂字幕。
      const external = await externalSubtitleUrl(ctx, target, realRoot);
      if (external) {
        if (audioStreamIndex !== undefined) {
          return prepareExternalDlnaSubtitlePlan(
            ctx,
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
        return prepareDlnaAudioOnlyPlan(ctx, target, mediaUrl, audioStreamIndex, "无法检测内嵌字幕，已关闭字幕");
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
        const external = await externalSubtitleUrl(ctx, target, realRoot);
        if (external) {
          if (audioStreamIndex !== undefined) {
            return prepareExternalDlnaSubtitlePlan(
              ctx,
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
            ctx,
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
            ctx,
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
              ctx,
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
        ctx,
        target,
        mediaUrl,
        realRoot,
        audioStreamIndex,
        "未找到可用的字幕，已关闭字幕",
      );
    }
    return { mediaUrl, subtitleUrl: await externalSubtitleUrl(ctx, target, realRoot) };
  }

  const probe = await probeEmbeddedSubtitles(target);
  if (!probe.available) {
    throw new ConsoleActionError("无法检测内嵌字幕，请安装 ffmpeg/ffprobe，或改用服务器字幕模式");
  }
  return prepareServerSubtitlePlan(ctx, target, undefined, mediaUrl, realRoot, probe, audioStreamIndex);
}
