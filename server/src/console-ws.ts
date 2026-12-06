// 控制台↔中枢 WS 通道（9420，路径 /console）
import * as fs from "node:fs";
import * as path from "node:path";
import type { FastifyInstance } from "fastify";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { listAudioTracks, type AudioTrackList } from "./audio-tracks";
import { createCastCoordinator, isCastControlAction } from "./cast-coordinator";
import { ConsoleActionError } from "./console-errors";
import type { DeviceManager } from "./devices";
import type { DlnaService } from "./dlna";
import { mimeTypeOf, resolveWithinReal } from "./files";
import type { HistoryRecorder } from "./history";
import type { NetworkSettingsService } from "./network-config";
import { safeTokenEquals } from "./security";
import { listSubtitleTracks, type SubtitleTrackList } from "./subtitle-tracks";
import type { TrackPlannerContext } from "./track-planner";
import type { TvDesktopService } from "./tv-desktop";

export type { SubtitleMode } from "./track-planner";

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
      if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
        return relative.split(path.sep).join("/");
      }
    }
    return null;
  };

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
  const broadcastHistory = (): void => broadcast({ type: "history", list: coordinator.listHistory() });

  // 音轨/字幕计划只读取这些稳定配置；planner 是纯函数模块，不持有任何可变态。
  const plannerCtx: TrackPlannerContext = {
    mediaRoot,
    realMediaRoot,
    publicBaseUrl: options.publicBaseUrl,
    mediaSigningKey: options.mediaSigningKey,
    embeddedCacheDir: options.embeddedCacheDir,
  };

  const coordinator = createCastCoordinator({
    devices,
    dlna,
    history: options.history,
    mediaRoot,
    realMediaRoot,
    plannerCtx,
    publicBaseUrl: options.publicBaseUrl,
    mediaSigningKey: options.mediaSigningKey,
    historyRelPath,
    emit: { broadcast, broadcastDevices, broadcastHistory },
  });
  // 必须在外部 devices.start()/dlna.start() 之前完成绑定，避免漏掉首批设备事件。
  coordinator.bind();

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
    sendJson(ws, { type: "history", list: coordinator.listHistory() });
    if (options.networkSettings) sendJson(ws, { type: "networkSettings", settings: options.networkSettings.view() });
    for (const view of coordinator.listQueues()) {
      sendJson(ws, { type: "queue", deviceId: view.deviceId, queue: view });
    }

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
            coordinator.cleanupDeviceState(id);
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
            sendJson(ws, { type: "history", list: coordinator.listHistory() });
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
              await coordinator.queueAdd(deviceId, msg);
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
              await coordinator.queuePlay(deviceId);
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
              coordinator.queueRemove(deviceId, Number(msg.index));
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
            await coordinator.queueClear(deviceId);
            break;
          }
          case "cast": {
            const deviceId = String(msg.deviceId ?? "");
            try {
              const result = await coordinator.cast(deviceId, msg, (message) =>
                sendJson(ws, { type: "error", message }),
              );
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
            if (!isCastControlAction(action)) {
              sendJson(ws, { type: "error", message: `未知控制指令: ${action}` });
              return;
            }
            const positionMs = msg.positionMs === undefined ? undefined : Number(msg.positionMs);
            const value = msg.value === undefined ? undefined : Number(msg.value);
            try {
              await coordinator.control(deviceId, action, positionMs, value);
            } catch (error) {
              if (error instanceof ConsoleActionError) {
                sendJson(ws, { type: "error", message: error.message });
                break;
              }
              throw error;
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
