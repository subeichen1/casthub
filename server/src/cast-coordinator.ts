// 投屏编排：投屏代际、启动超时、队列托管与设备回调协调；全部可变状态封装在工厂闭包内。
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveAudioTrack } from "./audio-tracks";
import { ConsoleActionError } from "./console-errors";
import type { DeviceManager } from "./devices";
import type { DlnaService } from "./dlna";
import { mimeTypeOf } from "./files";
import { type HistoryEntry, type HistoryRecorder, validResumePosition } from "./history";
import { createSingleMediaRootRegistry, type MediaRootRegistry } from "./media-roots";
import { PlayQueue, type QueueView } from "./play-queue";
import { MEDIA_URL_TTL_MS, signMediaPath } from "./security";
import {
  type AppAudioPlan,
  type AppSubtitlePlan,
  type DlnaSubtitlePlan,
  parseAudioTrackId,
  prepareAppAudioPlan,
  prepareAppSubtitlePlan,
  prepareDlnaSubtitlePlan,
  resolveSubtitleMode,
  type SubtitleMode,
  type TrackPlannerContext,
} from "./track-planner";
import type { TvStatusPayload } from "./types";

/** 投屏指令下发后，电视迟迟不进入 playing 时的兜底时间；可用 CAST_START_TIMEOUT_MS 覆盖。 */
export const DEFAULT_CAST_START_TIMEOUT_MS = 45_000;
export const MIN_CAST_START_TIMEOUT_MS = 5_000;
export const MAX_CAST_START_TIMEOUT_MS = 5 * 60_000;

export function resolveCastStartTimeoutMs(): number {
  const raw = (process.env.CAST_START_TIMEOUT_MS ?? "").trim();
  if (!raw) return DEFAULT_CAST_START_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_CAST_START_TIMEOUT_MS;
  return Math.min(MAX_CAST_START_TIMEOUT_MS, Math.max(MIN_CAST_START_TIMEOUT_MS, Math.round(parsed)));
}

/** 控制台 WS 消息体；协调器只读取自己关心的字段，不做传输层校验。 */
export type CoordinatorPayload = Record<string, unknown>;

export type CastControlAction = "pause" | "resume" | "stop" | "seek" | "volume";

const CONTROL_ACTIONS: readonly string[] = ["pause", "resume", "stop", "seek", "volume"];

export function isCastControlAction(action: string): action is CastControlAction {
  return CONTROL_ACTIONS.includes(action);
}

export interface CastToDeviceOptions {
  resume?: boolean;
  subtitleMode?: SubtitleMode;
  /** 字幕轨选择 ID（embedded:<streamIndex> / external:<base64url>）；auto 或省略表示自动。 */
  subtitleTrack?: string;
  /** 音轨选择 ID（embedded:<streamIndex>）；auto 或省略表示自动。 */
  audioTrack?: string;
  notify?: (message: string) => void;
}

export interface CastToDeviceResult {
  target: string;
  actualRelPath: string;
  resumePositionMs: number | null;
}

export interface CastCoordinatorDeps {
  devices: DeviceManager;
  dlna: DlnaService;
  history: HistoryRecorder;
  mediaRoot: string;
  /** 媒体库真实路径；plannerCtx.realMediaRoot 与之同源，投屏时仍按既有逻辑实时 realpath。 */
  realMediaRoot: string;
  /** 多根注册表；缺省时按 mediaRoot 构造单根注册表，保持既有调用方零改动。 */
  readonly mediaRoots?: MediaRootRegistry;
  plannerCtx: TrackPlannerContext;
  publicBaseUrl: string;
  mediaSigningKey: Buffer;
  /** 把历史记录里的绝对路径折算成媒体库相对路径；不在媒体库内返回 null。 */
  historyRelPath: (filePath: string) => string | null;
  emit: {
    broadcast: (payload: unknown) => void;
    broadcastDevices: () => void;
    broadcastHistory: () => void;
  };
}

export interface CastCoordinator {
  /** 同步挂载设备回调；必须早于 devices.start()/dlna.start() 调用。 */
  bind: () => void;
  cast: (
    deviceId: string,
    msg: CoordinatorPayload,
    notify: (message: string) => void,
  ) => Promise<CastToDeviceResult | null>;
  castToDevice: (
    deviceId: string,
    relPath: string,
    options?: CastToDeviceOptions,
  ) => Promise<CastToDeviceResult | null>;
  control: (deviceId: string, action: CastControlAction, positionMs?: number, value?: number) => Promise<void>;
  queueAdd: (deviceId: string, msg: CoordinatorPayload) => Promise<void>;
  queuePlay: (deviceId: string) => Promise<void>;
  queueRemove: (deviceId: string, index: number) => void;
  queueClear: (deviceId: string) => Promise<void>;
  listQueues: () => QueueView[];
  listHistory: () => Array<HistoryEntry & { relPath: string | null }>;
  resolveQueueVideo: (relPath: string) => Promise<{ path: string; name: string }>;
  handleTvStatus: (deviceId: string, status: TvStatusPayload) => void;
  handleDeviceError: (deviceId: string, message: string) => void;
  cleanupDeviceState: (deviceId: string) => void;
  clearCastStartTimeout: (deviceId: string) => void;
}

export function createCastCoordinator(deps: CastCoordinatorDeps): CastCoordinator {
  const { devices, dlna, history, mediaRoot, plannerCtx, emit } = deps;
  const roots = deps.mediaRoots ?? createSingleMediaRootRegistry(mediaRoot);

  const pendingSeeks = new Map<string, number>();
  const pendingStartTimers = new Map<string, { token: number; timer: NodeJS.Timeout }>();
  const castEpochs = new Map<string, number>();
  let castStartToken = 0;

  const nextCastEpoch = (deviceId: string): number => {
    const epoch = (castEpochs.get(deviceId) ?? 0) + 1;
    castEpochs.set(deviceId, epoch);
    return epoch;
  };
  const isCurrentCastEpoch = (deviceId: string, epoch: number): boolean => (castEpochs.get(deviceId) ?? 0) === epoch;

  const listHistory = (): Array<HistoryEntry & { relPath: string | null }> =>
    history.list(200).map((entry) => ({ ...entry, relPath: deps.historyRelPath(entry.path) }));

  /** 单文件投屏的共用实现：普通 cast 与队列自动切集都走这里，保持字幕/历史行为一致。 */
  const castToDevice = async (
    deviceId: string,
    relPath: string,
    castOptions: CastToDeviceOptions = {},
  ): Promise<CastToDeviceResult | null> => {
    const resolution = await roots.resolveReal(relPath);
    if (!resolution) throw new ConsoleActionError("路径非法");
    const target = resolution.targetPath;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(target);
    } catch {
      throw new ConsoleActionError("文件不存在");
    }
    if (!stat.isFile()) throw new ConsoleActionError("只能投屏文件");
    if (!devices.has(deviceId) && !dlna.has(deviceId)) throw new ConsoleActionError("设备不存在");
    // 单根时为普通相对路径，多根时自动带 "~<rootId>/" 前缀，签名与 URL 因此天然按根隔离。
    const realRoot = resolution.root.realPath;
    const actualRelPath = resolution.virtualPath;
    const epoch = nextCastEpoch(deviceId);
    const expires = Date.now() + MEDIA_URL_TTL_MS;
    const signature = signMediaPath(deps.mediaSigningKey, actualRelPath, expires);
    const encodedPath = actualRelPath
      .split("/")
      .map((part) => encodeURIComponent(part))
      .join("/");
    const subtitleMode = castOptions.subtitleMode ?? "auto";
    const subtitles = subtitleMode !== "off";
    // subtitles=false 时把标记带到 /media，让 GET/HEAD 也不返回 CaptionInfo.sec。
    const subtitleQuery = subtitles ? "" : "&subtitles=0";
    const url = `${deps.publicBaseUrl}/media/${encodedPath}?expires=${expires}&sig=${encodeURIComponent(signature)}${subtitleQuery}`;
    const title = path.basename(target);
    const mimeType = mimeTypeOf(target);
    const resume = castOptions.resume !== false;
    const resumePositionMs = resume ? validResumePosition(history.get(target)) : null;
    const requestedAudioTrackId =
      castOptions.audioTrack && castOptions.audioTrack !== "auto" ? castOptions.audioTrack : undefined;
    if (devices.has(deviceId)) {
      let appPlan: AppSubtitlePlan;
      let appAudioPlan: AppAudioPlan;
      try {
        [appPlan, appAudioPlan] = await Promise.all([
          prepareAppSubtitlePlan(plannerCtx, target, subtitleMode, castOptions.subtitleTrack, realRoot),
          prepareAppAudioPlan(target, requestedAudioTrackId),
        ]);
      } catch (error) {
        if (!isCurrentCastEpoch(deviceId, epoch)) return null;
        throw new ConsoleActionError((error as Error).message);
      }
      if (!isCurrentCastEpoch(deviceId, epoch)) return null;
      history.startPlayback(deviceId, { path: target, name: title });
      if (!isCurrentCastEpoch(deviceId, epoch)) return null;
      const ok = devices.sendPlay(deviceId, url, title, mimeType, appPlan.subtitle, appAudioPlan.audio);
      if (!ok) {
        history.stopPlayback(deviceId);
        emit.broadcastDevices();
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
          plannerCtx,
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
      history.startPlayback(deviceId, { path: target, name: title });
      try {
        await dlna.play(deviceId, plan.mediaUrl, title, mimeType, resumePositionMs, plan.subtitleUrl);
      } catch (error) {
        if (!isCurrentCastEpoch(deviceId, epoch)) return null;
        history.stopPlayback(deviceId);
        emit.broadcastDevices();
        throw error;
      }
      if (!isCurrentCastEpoch(deviceId, epoch)) return null;
      if (plan.warning) castOptions.notify?.(plan.warning);
    } else {
      throw new ConsoleActionError("设备不存在");
    }
    // 投屏会话开始后立即刷新设备卡片，让控制台从“在线/离线”切到“投屏中”。
    armCastStartTimeout(deviceId);
    emit.broadcastDevices();
    return { target, actualRelPath, resumePositionMs };
  };

  const parseQueueAutoNextDelay = (): number | undefined => {
    // 新变量优先；保留 DLNA_AUTO_NEXT_DELAY_MS 作为兼容回退，避免既有部署与测试失效。
    const raw = process.env.QUEUE_AUTO_NEXT_DELAY_MS ?? process.env.DLNA_AUTO_NEXT_DELAY_MS;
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
        notify: (message) => emit.broadcast({ type: "error", message }),
      });
      // 投屏代际已被新请求取代时静默退出；队列自身的 token 校验负责清理切换状态。
      if (!result) return;
      console.log(`[queue] 播放 ${item.name} -> ${deviceId}${context.auto ? "（自动连播）" : ""}`);
    },
    stopPlayback: async (deviceId) => {
      // 设备无关：TV App 走 devices 通道，DLNA 走 dlna 通道。
      if (devices.has(deviceId)) {
        devices.control(deviceId, "stop");
      } else if (dlna.has(deviceId)) {
        await dlna.control(deviceId, "stop");
      }
    },
    broadcast: (view) => emit.broadcast({ type: "queue", deviceId: view.deviceId, queue: view }),
    onError: (_deviceId, message) => emit.broadcast({ type: "error", message }),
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
    if (!history.getActiveView(deviceId) || history.hasStarted(deviceId)) return;
    const token = ++castStartToken;
    const timeoutMs = resolveCastStartTimeoutMs();
    const timer = setTimeout(() => {
      const current = pendingStartTimers.get(deviceId);
      if (!current || current.token !== token) return;
      pendingStartTimers.delete(deviceId);
      if (!history.getActiveView(deviceId)) return;
      // 先停止设备再清历史，避免电视稍后上报 playing 时又变成“投屏中”。
      if (devices.has(deviceId)) {
        devices.control(deviceId, "stop");
      } else if (dlna.has(deviceId)) {
        void dlna.control(deviceId, "stop").catch((error: unknown) => {
          console.warn(`[console] 投屏启动超时后停止 DLNA 失败 ${deviceId}: ${(error as Error).message}`);
        });
      }
      history.stopPlayback(deviceId);
      playQueue.handleTvStatus(deviceId, { state: "error", positionMs: 0, durationMs: 0 });
      emit.broadcastDevices();
      emit.broadcast({
        type: "error",
        message: `投屏启动超时（电视未在 ${Math.round(timeoutMs / 1000)} 秒内开始播放），已自动结束本次投屏`,
      });
    }, timeoutMs);
    timer.unref?.();
    pendingStartTimers.set(deviceId, { token, timer });
  };

  /** 队列加入前校验：路径必须位于媒体库内、是存在的视频文件。 */
  const resolveQueueVideo = async (relPath: string): Promise<{ path: string; name: string }> => {
    const lexical = roots.resolveLexical(relPath);
    if (!lexical) throw new ConsoleActionError("路径非法");
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(lexical.targetPath);
    } catch {
      throw new ConsoleActionError("文件不存在");
    }
    const resolution = await roots.resolveReal(relPath);
    if (!resolution) throw new ConsoleActionError("路径非法");
    const target = resolution.targetPath;
    if (!stat.isFile()) throw new ConsoleActionError("只能把视频加入队列");
    if (!mimeTypeOf(target).startsWith("video/")) throw new ConsoleActionError("只能把视频加入队列");
    const actualRelPath = resolution.virtualPath;
    if (!actualRelPath || actualRelPath.startsWith("../")) throw new ConsoleActionError("路径非法");
    return { path: actualRelPath, name: path.basename(target) };
  };

  const handleTvStatus = (deviceId: string, status: TvStatusPayload): void => {
    const wasCasting = history.getActiveView(deviceId) !== null;
    // 播放器刚创建时可能先上报一次 idle（例如 ExoPlayer 初始 onIsPlayingChanged(false)），
    // 这不是播放结束；只有已经真正开始过播放，idle 才代表会话结束。error 则始终结束。
    const wasStarted = history.hasStarted(deviceId);
    if (status.state === "playing" || status.state === "error" || (status.state === "idle" && wasStarted)) {
      clearCastStartTimeout(deviceId);
    }
    const update = history.record(deviceId, status);
    if (update) emit.broadcastHistory();
    if (wasCasting && (status.state === "error" || (status.state === "idle" && wasStarted))) {
      history.stopPlayback(deviceId);
      emit.broadcastDevices();
    }
    emit.broadcast({ type: "tvStatus", deviceId, ...status });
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
    if (history.clearForDevice(deviceId)) emit.broadcastHistory();
    // 设备错误可能没有伴随 tvStatus，重复广播一次设备列表，避免卡片停留在“投屏中”。
    emit.broadcastDevices();
    emit.broadcast({ type: "error", message });
  };

  const cleanupDeviceState = (deviceId: string): void => {
    nextCastEpoch(deviceId);
    pendingSeeks.delete(deviceId);
    clearCastStartTimeout(deviceId);
    history.forgetDevice(deviceId);
    void playQueue.clear(deviceId, { stopPlayback: false }).catch((error: unknown) => {
      console.warn(`[console] 清理设备队列失败 ${deviceId}: ${(error as Error).message}`);
    });
    emit.broadcastDevices();
  };

  /** 普通“投屏/从头”：先清空该设备的旧队列（TV App 与 DLNA 通用），再做参数解析与投屏调度。 */
  const cast = async (
    deviceId: string,
    msg: CoordinatorPayload,
    notify: (message: string) => void,
  ): Promise<CastToDeviceResult | null> => {
    const relPath = String(msg.path ?? "");
    // 清空前先做轻量预检，路径非法/文件不存在时不能丢掉用户已有队列。
    if ((devices.has(deviceId) || dlna.has(deviceId)) && (playQueue.get(deviceId)?.items.length ?? 0) > 0) {
      const preflight = await roots.resolveReal(relPath);
      let preflightStat: fs.Stats | null = null;
      if (preflight) {
        try {
          preflightStat = await fs.promises.stat(preflight.targetPath);
        } catch {
          preflightStat = null;
        }
      }
      if (!preflight || !preflightStat || !preflightStat.isFile()) {
        throw new ConsoleActionError(!preflight ? "路径非法" : "文件不存在");
      }
      await playQueue.clear(deviceId, { stopPlayback: false });
    }
    const mode = resolveSubtitleMode(msg);
    if (!mode) throw new ConsoleActionError("未知字幕模式");
    let subtitleTrack: string | undefined;
    if (msg.subtitleTrack !== undefined && msg.subtitleTrack !== null && msg.subtitleTrack !== "") {
      const raw = String(msg.subtitleTrack).trim();
      if (raw && raw !== "auto") {
        // 兼容旧版控制台传数字索引（仅内嵌轨）。
        if (/^\d+$/.test(raw)) {
          subtitleTrack = `embedded:${raw}`;
        } else if (raw.startsWith("embedded:") || raw.startsWith("external:")) {
          subtitleTrack = raw;
        } else {
          throw new ConsoleActionError("字幕轨标识非法");
        }
      }
    }
    const audioTrack = parseAudioTrackId(msg.audioTrack);
    if (audioTrack === null) throw new ConsoleActionError("音轨标识非法");
    return castToDevice(deviceId, relPath, {
      resume: msg.resume !== false,
      subtitleMode: mode,
      ...(subtitleTrack !== undefined ? { subtitleTrack } : {}),
      ...(audioTrack !== undefined ? { audioTrack } : {}),
      notify,
    });
  };

  const control = async (
    deviceId: string,
    action: CastControlAction,
    positionMs?: number,
    value?: number,
  ): Promise<void> => {
    // 手动停止立即作废仍在准备中的旧投屏；直到下一次显式 play/queuePlay 才恢复自动连播。
    if (action === "stop" && (devices.has(deviceId) || dlna.has(deviceId))) {
      nextCastEpoch(deviceId);
      pendingSeeks.delete(deviceId);
    }
    if (action === "stop") playQueue.suppressAutoNext(deviceId);
    if (devices.has(deviceId)) {
      if (action === "volume") throw new ConsoleActionError("casthub 设备不支持音量控制");
      const ok = devices.control(deviceId, action, positionMs);
      if (!ok) throw new ConsoleActionError("设备不在线或参数错误");
      if (action === "stop") {
        clearCastStartTimeout(deviceId);
        history.stopPlayback(deviceId);
        emit.broadcastDevices();
      }
      return;
    }
    if (dlna.has(deviceId)) {
      let ok: boolean;
      try {
        ok = await dlna.control(deviceId, action, positionMs, value);
      } catch (error) {
        if (action !== "volume") throw error;
        console.error("[console-ws] 音量控制失败:", error);
        throw new ConsoleActionError("音量控制失败（设备可能不支持）");
      }
      if (!ok) {
        throw new ConsoleActionError(action === "volume" ? "音量控制失败（设备可能不支持）" : "设备不在线或参数错误");
      }
      if (action === "stop") {
        clearCastStartTimeout(deviceId);
        history.stopPlayback(deviceId);
        emit.broadcastDevices();
      }
      return;
    }
    throw new ConsoleActionError("设备不存在");
  };

  const queueAdd = async (deviceId: string, msg: CoordinatorPayload): Promise<void> => {
    const item = await resolveQueueVideo(String(msg.path ?? ""));
    const mode = resolveSubtitleMode(msg);
    if (!mode) throw new ConsoleActionError("未知字幕模式");
    let subtitleTrack: string | undefined;
    if (msg.subtitleTrack !== undefined && msg.subtitleTrack !== null && msg.subtitleTrack !== "") {
      const raw = String(msg.subtitleTrack).trim();
      if (raw && raw !== "auto") {
        if (/^\d+$/.test(raw)) {
          subtitleTrack = `embedded:${raw}`;
        } else if (raw.startsWith("embedded:") || raw.startsWith("external:")) {
          subtitleTrack = raw;
        } else {
          throw new ConsoleActionError("字幕轨标识非法");
        }
      }
    }
    const audioTrack = parseAudioTrackId(msg.audioTrack);
    if (audioTrack === null) throw new ConsoleActionError("音轨标识非法");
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
  };

  const queuePlay = async (deviceId: string): Promise<void> => {
    await playQueue.play(deviceId);
  };

  const queueRemove = (deviceId: string, index: number): void => {
    playQueue.remove(deviceId, index);
  };

  const queueClear = async (deviceId: string): Promise<void> => {
    nextCastEpoch(deviceId);
    await playQueue.clear(deviceId, { stopPlayback: true });
  };

  const bind = (): void => {
    devices.onDevicesChanged = emit.broadcastDevices;
    devices.onTvStatus = (deviceId, status) => handleTvStatus(deviceId, status);
    devices.onDeviceError = (deviceId, message) => handleDeviceError(deviceId, message);
    // 电视端确认自然播完时驱动自动连播；onTvStatus 随后到达，由 naturalEndHandled 保证幂等。
    devices.onPlaybackEnded = (deviceId) => playQueue.handlePlaybackEnded(deviceId);
    dlna.onDevicesChanged = emit.broadcastDevices;
    dlna.onTvStatus = (deviceId, status) => handleTvStatus(deviceId, status);
    dlna.onDeviceError = (deviceId, message) => handleDeviceError(deviceId, message);
    dlna.onDeviceRemoved = cleanupDeviceState;
    dlna.onPlaybackEnded = (deviceId) => playQueue.handlePlaybackEnded(deviceId);
  };

  return {
    bind,
    cast,
    castToDevice,
    control,
    queueAdd,
    queuePlay,
    queueRemove,
    queueClear,
    listQueues: () => playQueue.list(),
    listHistory,
    resolveQueueVideo,
    handleTvStatus,
    handleDeviceError,
    cleanupDeviceState,
    clearCastStartTimeout,
  };
}
