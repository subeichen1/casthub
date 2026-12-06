// 设备管理与「中枢→电视」WS 客户端（断线指数退避重连，上限 30s）
import { pbkdf2, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import WebSocket, { type RawData } from "ws";
import type { DeviceView, TvEndReason, TvState, TvStatusPayload } from "./types";

const INITIAL_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 30000;
const MAX_DEVICES = 32;
const HEARTBEAT_INTERVAL_MS = 15000;
const OFFLINE_AFTER_MS = 50000;
const MAX_TV_MESSAGE_BYTES = 256 * 1024;
const MAX_ADDRESS_LENGTH = 2048;
const MAX_DEVICE_NAME_LENGTH = 64;
const MAX_DEVICE_STORE_BYTES = 512 * 1024;
const MAX_APP_VERSION_LENGTH = 64;
const MAX_CAPABILITIES = 16;
const MAX_CAPABILITY_LENGTH = 32;
export const PROTOCOL_VERSION = 1;

const END_REASONS: readonly TvEndReason[] = ["natural", "manual", "error"];

/** 握手自报版本号：只保留可打印字符并截断，避免把控制字符带进控制台与广播。 */
function sanitizeAppVersion(value: string): string {
  let clean = "";
  for (const char of value.trim()) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) clean += char;
    if (clean.length >= MAX_APP_VERSION_LENGTH) break;
  }
  return clean.slice(0, MAX_APP_VERSION_LENGTH);
}

/** 握手自报能力标记：只接受合法标识符，去重、限数量与长度，非法项直接丢弃。 */
function sanitizeCapabilities(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const token = item.trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(token) || token.length > MAX_CAPABILITY_LENGTH) continue;
    if (result.includes(token)) continue;
    result.push(token);
    if (result.length >= MAX_CAPABILITIES) break;
  }
  return result;
}

const pbkdf2Async = promisify(pbkdf2);

/** 随 play 指令下发给电视端的音轨选择。 */
export interface DevicePlayAudio {
  /** embedded：由电视从视频内嵌音轨中选择。 */
  source: "embedded";
  streamIndex: number;
  /** 在所有音频流中的顺序（0 开始），避免容器 track id 与 ffprobe 序号不一致。 */
  audioIndex: number;
  language?: string;
  title?: string;
  codec?: string | null;
}

/** 随 play 指令下发给电视端的字幕选择。 */
export interface DevicePlaySubtitle {
  /** embedded：由电视从视频内嵌轨中选择；external：加载 url；off：禁用字幕。 */
  source: "embedded" | "external" | "off";
  url?: string;
  mimeType?: string;
  language?: string;
  title?: string;
  codec?: string | null;
  streamIndex?: number;
}

function rawDataLength(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((sum, part) => sum + part.length, 0);
  if (data instanceof ArrayBuffer) return data.byteLength;
  return data.length;
}

function sanitizeDeviceName(value: string): string {
  let clean = "";
  for (const char of value.trim()) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) clean += char;
  }
  return clean.slice(0, MAX_DEVICE_NAME_LENGTH) || "电视";
}

interface Device {
  id: string;
  address: string;
  token: string;
  deviceName: string;
  online: boolean;
  authenticated: boolean;
  removed: boolean;
  fatalTokenError: boolean;
  ws: WebSocket | null;
  reconnectTimer: NodeJS.Timeout | null;
  heartbeatTimer: NodeJS.Timeout | null;
  helloTimer: NodeJS.Timeout | null;
  reconnectDelay: number;
  lastSeenAt: number;
  /** 电视端最近一次握手自报的版本号；未上报保持 undefined（兼容旧版 APK）。 */
  appVersion?: string;
  /** 电视端最近一次握手自报的能力标记；未上报保持 undefined。 */
  capabilities?: string[];
  /** 每设备单调递增的播放序号；随 play 下发并由 status 回带，用于丢弃上一集迟到的状态。 */
  playSeq: number;
}

function normalizeAddress(input: string): string {
  let address = input.trim();
  if (!address) throw new Error("设备地址不能为空");
  if (address.length > MAX_ADDRESS_LENGTH) throw new Error("设备地址过长");
  if (!/^wss?:\/\//i.test(address)) address = "ws://" + address;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new Error("设备地址格式错误");
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error("设备地址必须是 ws:// 或 wss://");
  if (!url.port) url.port = "9417";
  return url.toString().replace(/\/$/, "");
}

function toView(device: Device): DeviceView {
  return {
    id: device.id,
    address: device.address,
    online: device.online,
    type: "casthub",
    deviceName: device.deviceName,
    volume: null,
    pairingInvalid: device.fatalTokenError,
    ...(device.appVersion !== undefined ? { appVersion: device.appVersion } : {}),
    ...(device.capabilities !== undefined ? { capabilities: [...device.capabilities] } : {}),
  };
}

interface PersistedDevice {
  id?: unknown;
  address?: unknown;
  token?: unknown;
  deviceName?: unknown;
}

export type ControlAction = "pause" | "resume" | "stop" | "seek";

export class DeviceManager {
  private devices = new Map<string, Device>();
  private clientId = "casthub-" + randomBytes(4).toString("hex");
  private readonly storeFile: string | null;

  constructor(storeFile?: string) {
    this.storeFile = storeFile ?? null;
    this.loadPersistedDevices();
  }

  onDevicesChanged: (() => void) | null = null;
  onTvStatus: ((deviceId: string, status: TvStatusPayload) => void) | null = null;
  onDeviceError: ((deviceId: string, message: string) => void) | null = null;
  /** 电视端确认自然播完（idle + endReason=natural）时触发，早于 onTvStatus。 */
  onPlaybackEnded: ((deviceId: string) => void) | null = null;

  list(): DeviceView[] {
    return Array.from(this.devices.values()).map(toView);
  }

  /** 恢复持久化设备后启动连接；由启动流程在控制台 WS 回调注册完成后调用。 */
  start(): void {
    for (const device of this.devices.values()) {
      if (!device.removed) this.connect(device);
    }
  }

  has(id: string): boolean {
    return this.devices.has(id);
  }

  add(addressInput: string, token: string): DeviceView {
    const address = normalizeAddress(addressInput);
    if (!/^\d{6,8}$/.test(token)) throw new Error("配对码必须是 6-8 位数字");
    const existing = Array.from(this.devices.values()).find((d) => d.address === address);
    if (existing) {
      this.applyToken(existing, token, false);
      return toView(existing);
    }
    if (this.devices.size >= MAX_DEVICES) {
      throw new Error(`设备数量已达到上限 ${MAX_DEVICES}`);
    }
    const device: Device = {
      id: randomBytes(4).toString("hex"),
      address,
      token,
      deviceName: "电视",
      online: false,
      authenticated: false,
      removed: false,
      fatalTokenError: false,
      ws: null,
      reconnectTimer: null,
      heartbeatTimer: null,
      helloTimer: null,
      reconnectDelay: INITIAL_RECONNECT_MS,
      lastSeenAt: 0,
      playSeq: 0,
    };
    this.devices.set(device.id, device);
    this.savePersistedDevices();
    this.connect(device);
    this.emitDevices();
    return toView(device);
  }

  remove(id: string): boolean {
    const device = this.devices.get(id);
    if (!device) return false;
    device.removed = true;
    // 复用 resetConnection：CONNECTING 状态的 WebSocket 直接 close 会异步触发 error，
    // 没有 error 监听时会导致中枢进程崩溃；resetConnection 会先挂空监听再 terminate。
    this.resetConnection(device);
    this.devices.delete(id);
    this.savePersistedDevices();
    this.emitDevices();
    return true;
  }

  /**
   * 只更新某个已配对设备的配对码，并用新码立即重连。
   * 设备 id、播放历史与队列都保留；用于电视端重新生成配对码后，无需删除设备重新添加。
   */
  updateToken(id: string, token: string): DeviceView | null {
    const device = this.devices.get(id);
    if (!device || device.removed) return null;
    if (!/^\d{6,8}$/.test(token)) throw new Error("配对码必须是 6-8 位数字");
    this.applyToken(device, token, true);
    return toView(device);
  }

  /** 立即重连指定离线设备；用于电视端已打开但连接卡住、一直显示离线的情况。 */
  reconnect(id: string): boolean {
    const device = this.devices.get(id);
    if (!device || device.removed || device.online) return false;
    this.resetConnection(device);
    this.connect(device);
    this.emitDevices();
    return true;
  }

  /** 立即重连所有离线设备，返回发起重连的设备数量。 */
  reconnectOffline(): number {
    let count = 0;
    for (const device of this.devices.values()) {
      if (device.online || device.removed) continue;
      this.resetConnection(device);
      this.connect(device);
      count += 1;
    }
    if (count > 0) this.emitDevices();
    return count;
  }

  sendPlay(
    id: string,
    url: string,
    title: string,
    mimeType: string,
    subtitle?: DevicePlaySubtitle,
    audio?: DevicePlayAudio,
  ): boolean {
    const device = this.devices.get(id);
    if (!device) return false;
    // 先递增再下发：电视回带的 playSeq 与本条 play 一一对应，旧序号的状态包会被丢弃。
    device.playSeq += 1;
    return this.send(id, {
      type: "play",
      url,
      title,
      mimeType,
      playSeq: device.playSeq,
      ...(subtitle ? { subtitle } : {}),
      ...(audio ? { audio } : {}),
    });
  }

  control(id: string, action: ControlAction, positionMs?: number): boolean {
    if (action === "seek") {
      if (!Number.isFinite(positionMs) || (positionMs as number) < 0) return false;
      return this.send(id, { type: "seek", positionMs: Math.round(positionMs as number) });
    }
    return this.send(id, { type: action });
  }

  dispose(): void {
    for (const device of this.devices.values()) {
      device.removed = true;
      this.resetConnection(device);
    }
    this.devices.clear();
  }

  private send(id: string, payload: Record<string, unknown>): boolean {
    const device = this.devices.get(id);
    if (!device || !device.online || !device.ws || device.ws.readyState !== WebSocket.OPEN) return false;
    try {
      device.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private clearHeartbeat(device: Device): void {
    if (device.heartbeatTimer) {
      clearInterval(device.heartbeatTimer);
      device.heartbeatTimer = null;
    }
  }

  private clearHelloTimer(device: Device): void {
    if (device.helloTimer) {
      clearTimeout(device.helloTimer);
      device.helloTimer = null;
    }
  }

  /** 应用配对码；地址不变时复用设备记录，按需重建连接。 */
  private applyToken(device: Device, token: string, forceReconnect: boolean): void {
    if (forceReconnect || device.token !== token) this.resetConnection(device);
    device.token = token;
    device.removed = false;
    device.fatalTokenError = false;
    device.reconnectDelay = INITIAL_RECONNECT_MS;
    this.savePersistedDevices();
    this.connect(device);
    this.emitDevices();
  }

  private resetConnection(device: Device): void {
    if (device.reconnectTimer) {
      clearTimeout(device.reconnectTimer);
      device.reconnectTimer = null;
    }
    this.clearHeartbeat(device);
    this.clearHelloTimer(device);
    if (device.ws) {
      const ws = device.ws;
      device.ws = null;
      ws.removeAllListeners("open");
      ws.removeAllListeners("message");
      ws.removeAllListeners("pong");
      ws.removeAllListeners("close");
      ws.removeAllListeners("error");
      // 终结 CONNECTING 状态的 socket 会异步触发 error；保留一个空监听避免未处理异常。
      ws.on("error", () => {});
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    device.online = false;
    device.authenticated = false;
    device.fatalTokenError = false;
    device.reconnectDelay = INITIAL_RECONNECT_MS;
  }

  private sendLegacyHello(device: Device): void {
    if (!device.ws || device.ws.readyState !== WebSocket.OPEN) return;
    try {
      device.ws.send(
        JSON.stringify({ type: "hello", version: PROTOCOL_VERSION, token: device.token, clientId: this.clientId }),
      );
    } catch (error) {
      console.error(`[devices] 发送 hello 失败: ${(error as Error).message}`);
    }
  }

  /** 新协议：配对码只作为 PBKDF2 密钥，不在网络上传输。 */
  private async sendChallengeHello(device: Device, nonce: string): Promise<void> {
    const ws = device.ws;
    const token = device.token;
    if (!ws || ws.readyState !== WebSocket.OPEN || device.removed || device.authenticated) return;
    try {
      const proof = (
        await pbkdf2Async(token, nonce + ":" + this.clientId + ":" + PROTOCOL_VERSION, 100000, 32, "sha1")
      ).toString("base64url");
      if (
        device.removed ||
        device.authenticated ||
        device.ws !== ws ||
        ws.readyState !== WebSocket.OPEN ||
        device.token !== token
      ) {
        return;
      }
      ws.send(
        JSON.stringify({ type: "hello", version: PROTOCOL_VERSION, clientId: this.clientId, challenge: nonce, proof }),
      );
    } catch (error) {
      console.error(`[devices] 发送 challenge hello 失败: ${(error as Error).message}`);
    }
  }

  private startHeartbeat(device: Device): void {
    this.clearHeartbeat(device);
    device.heartbeatTimer = setInterval(() => {
      if (!device.ws || device.ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - device.lastSeenAt > OFFLINE_AFTER_MS) {
        console.warn(`[devices] ${device.address} 心跳超时，主动断开`);
        device.ws.terminate();
        return;
      }
      try {
        device.ws.ping();
      } catch {
        // ignore
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private connect(device: Device): void {
    if (device.removed || device.fatalTokenError) return;
    if (device.ws && (device.ws.readyState === WebSocket.CONNECTING || device.ws.readyState === WebSocket.OPEN)) return;
    this.clearHelloTimer(device);

    let ws: WebSocket;
    try {
      ws = new WebSocket(device.address, {
        maxPayload: MAX_TV_MESSAGE_BYTES,
        handshakeTimeout: 10_000,
      });
    } catch (error) {
      console.error(`[devices] 创建连接失败 ${device.address}: ${(error as Error).message}`);
      this.scheduleReconnect(device);
      return;
    }
    device.ws = ws;

    ws.on("open", () => {
      device.authenticated = false;
      device.reconnectDelay = INITIAL_RECONNECT_MS;
      device.lastSeenAt = Date.now();
      this.startHeartbeat(device);
      // 新电视会先发 challenge，用配对码派生 proof；旧电视不认 challenge，超时后回退旧 hello。
      this.clearHelloTimer(device);
      device.helloTimer = setTimeout(() => {
        device.helloTimer = null;
        this.sendLegacyHello(device);
      }, 1000);
    });

    ws.on("message", (data) => {
      if (rawDataLength(data) > MAX_TV_MESSAGE_BYTES) {
        this.onDeviceError?.(device.id, "电视消息过大");
        return;
      }
      device.lastSeenAt = Date.now();
      this.handleMessage(device, data.toString());
    });

    ws.on("pong", () => {
      device.lastSeenAt = Date.now();
    });

    ws.on("error", (error) => {
      console.error(`[devices] ${device.address} 连接错误: ${error.message}`);
    });

    ws.on("close", (code) => {
      const wasOnline = device.online;
      device.online = false;
      device.authenticated = false;
      device.ws = null;
      this.clearHeartbeat(device);
      this.clearHelloTimer(device);
      if (code === 4001) {
        device.fatalTokenError = true;
        this.onDeviceError?.(device.id, "配对码错误，电视已断开（close 4001）");
      }
      if (wasOnline || code === 4001) this.emitDevices();
      if (!device.removed && code !== 4001) this.scheduleReconnect(device);
    });
  }

  private scheduleReconnect(device: Device): void {
    if (device.removed || device.fatalTokenError || device.reconnectTimer) return;
    const delay = device.reconnectDelay;
    device.reconnectDelay = Math.min(device.reconnectDelay * 2, MAX_RECONNECT_MS);
    console.log(`[devices] ${device.address} ${delay}ms 后重试连接`);
    device.reconnectTimer = setTimeout(() => {
      device.reconnectTimer = null;
      if (device.removed || device.fatalTokenError) return;
      this.connect(device);
    }, delay);
  }

  private handleMessage(device: Device, raw: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") throw new Error("not object");
      msg = parsed as Record<string, unknown>;
    } catch {
      this.onDeviceError?.(device.id, "电视返回了非法 JSON 消息");
      return;
    }

    if (msg.type === "challenge") {
      const nonce = typeof msg.nonce === "string" ? msg.nonce : "";
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return;
      if (device.authenticated) return;
      this.clearHelloTimer(device);
      void this.sendChallengeHello(device, nonce);
      return;
    }

    if (msg.type === "helloAck") {
      this.clearHelloTimer(device);
      if (msg.version !== undefined) {
        const version = Number(msg.version);
        if (!Number.isInteger(version) || version !== PROTOCOL_VERSION) {
          device.fatalTokenError = true;
          this.onDeviceError?.(device.id, `协议版本不兼容（电视 ${String(msg.version)}，中枢 ${PROTOCOL_VERSION}）`);
          try {
            device.ws?.close(4004, "protocol version unsupported");
          } catch {
            // ignore
          }
          return;
        }
      }
      if (typeof msg.deviceName === "string" && msg.deviceName.trim()) {
        const deviceName = sanitizeDeviceName(msg.deviceName);
        if (deviceName !== device.deviceName) {
          device.deviceName = deviceName;
          this.savePersistedDevices();
        }
      }
      // 旧版 APK 不上报这两个字段：未上报时保持 undefined，控制台据此提示升级。
      if (typeof msg.appVersion === "string") {
        const appVersion = sanitizeAppVersion(msg.appVersion);
        device.appVersion = appVersion || undefined;
      }
      if (msg.capabilities !== undefined) {
        device.capabilities = sanitizeCapabilities(msg.capabilities);
      }
      if (msg.ok === true) {
        device.authenticated = true;
        device.lastSeenAt = Date.now();
        if (!device.online) {
          device.online = true;
          this.emitDevices();
        }
      } else {
        device.fatalTokenError = true;
        this.onDeviceError?.(device.id, "电视拒绝了配对");
        this.emitDevices();
      }
      return;
    }

    if (!device.authenticated) {
      // helloAck 之前不接受任何播放状态/错误，避免未配对连接影响队列与历史。
      return;
    }

    if (msg.type === "status") {
      const state = String(msg.state ?? "idle") as TvState;
      const allowed: TvState[] = ["idle", "buffering", "playing", "paused", "error"];
      // 过期状态拦截：上一集迟到的 idle 若带着旧序号，直接丢弃，避免误触发自动连播。
      const rawSeq = Number(msg.playSeq);
      const playSeq = Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? rawSeq : undefined;
      if (playSeq !== undefined && playSeq > 0 && device.playSeq > 0 && playSeq !== device.playSeq) return;
      const rawReason = msg.endReason;
      const endReason =
        typeof rawReason === "string" && END_REASONS.includes(rawReason as TvEndReason)
          ? (rawReason as TvEndReason)
          : undefined;
      const payload: TvStatusPayload = {
        state: allowed.includes(state) ? state : "idle",
        positionMs: Number.isFinite(Number(msg.positionMs)) ? Math.max(0, Number(msg.positionMs)) : 0,
        durationMs: Number.isFinite(Number(msg.durationMs)) ? Math.max(0, Number(msg.durationMs)) : 0,
        ...(playSeq !== undefined ? { playSeq } : {}),
        ...(endReason !== undefined ? { endReason } : {}),
      };
      if (payload.state === "idle" && endReason === "natural") this.onPlaybackEnded?.(device.id);
      this.onTvStatus?.(device.id, payload);
      return;
    }

    if (msg.type === "error") {
      this.onDeviceError?.(device.id, `${String(msg.code ?? "error")}: ${String(msg.message ?? "")}`);
    }
  }

  /** 读取 data/devices.json 中的配对记录；文件缺失或局部损坏时保留可用条目。 */
  private loadPersistedDevices(): void {
    if (!this.storeFile) return;
    let raw: string;
    try {
      raw = fs.readFileSync(this.storeFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`[devices] 读取配对记录失败 ${this.storeFile}: ${(error as Error).message}`);
      }
      return;
    }
    if (raw.length > MAX_DEVICE_STORE_BYTES) {
      console.error(`[devices] 配对记录过大，已忽略: ${this.storeFile}`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      console.error(`[devices] 配对记录不是合法 JSON，已忽略: ${(error as Error).message}`);
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const list = (parsed as { devices?: unknown }).devices;
    if (!Array.isArray(list)) return;

    let skipped = 0;
    for (const item of list) {
      if (this.devices.size >= MAX_DEVICES) {
        skipped += 1;
        continue;
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        skipped += 1;
        continue;
      }
      const record = item as PersistedDevice;
      const addressInput = typeof record.address === "string" ? record.address : "";
      const token = typeof record.token === "string" ? record.token : "";
      let address: string;
      try {
        address = normalizeAddress(addressInput);
      } catch {
        skipped += 1;
        continue;
      }
      if (!/^\d{6,8}$/.test(token)) {
        skipped += 1;
        continue;
      }
      if (Array.from(this.devices.values()).some((device) => device.address === address)) {
        skipped += 1;
        continue;
      }
      const rawId = typeof record.id === "string" ? record.id : "";
      const id = /^[0-9a-f]{8}$/.test(rawId) && !this.devices.has(rawId) ? rawId : randomBytes(4).toString("hex");
      this.devices.set(id, {
        id,
        address,
        token,
        deviceName: typeof record.deviceName === "string" ? sanitizeDeviceName(record.deviceName) : "电视",
        online: false,
        authenticated: false,
        removed: false,
        fatalTokenError: false,
        ws: null,
        reconnectTimer: null,
        heartbeatTimer: null,
        helloTimer: null,
        reconnectDelay: INITIAL_RECONNECT_MS,
        lastSeenAt: 0,
        playSeq: 0,
      });
    }
    if (skipped > 0) console.warn(`[devices] 已跳过 ${skipped} 条无效配对记录`);
  }

  /** 原子写入配对记录，避免进程退出时留下半截 JSON。 */
  private savePersistedDevices(): void {
    if (!this.storeFile) return;
    const payload = {
      version: 1,
      devices: Array.from(this.devices.values()).map((device) => ({
        id: device.id,
        address: device.address,
        token: device.token,
        deviceName: device.deviceName,
      })),
    };
    const tempFile = this.storeFile + ".tmp";
    try {
      fs.mkdirSync(path.dirname(this.storeFile), { recursive: true });
      fs.writeFileSync(tempFile, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tempFile, this.storeFile);
    } catch (error) {
      console.error(`[devices] 保存配对记录失败 ${this.storeFile}: ${(error as Error).message}`);
      try {
        fs.rmSync(tempFile, { force: true });
      } catch {
        // ignore
      }
    }
  }

  private emitDevices(): void {
    this.onDevicesChanged?.();
  }
}
