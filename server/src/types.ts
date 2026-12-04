// CastHub 共享类型定义

export interface MediaFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mimeType: string;
}

export type DeviceType = "casthub" | "dlna";

/** 设备当前的投屏会话（来自 HistoryRecorder.active），用于控制台区分“投屏中”和普通在线/离线。 */
export interface DevicePlaybackView {
  title: string;
  state: TvState | null;
}

export interface DeviceView {
  id: string;
  address: string;
  online: boolean;
  type: DeviceType;
  deviceName: string;
  /** DLNA RenderingControl 音量（0-100）；casthub 设备恒为 null（App 不控系统音量）。 */
  volume?: number | null;
  /** 非 null 表示该设备正在投屏；与 online 独立，可组合出“投屏中设备离线”。 */
  playback?: DevicePlaybackView | null;
  /** 电视端返回配对码错误（close 4001）时为 true；需输入电视当前显示的新配对码重新配对。 */
  pairingInvalid?: boolean;
}

export type TvState = "idle" | "buffering" | "playing" | "paused" | "error";

export interface TvStatusPayload {
  state: TvState;
  positionMs: number;
  durationMs: number;
  /** DLNA 设备可选携带当前音量；不支持 RenderingControl 时为 null。 */
  volume?: number | null;
}
