#!/usr/bin/env node
// 假电视：纯 Node 完整模拟电视端协议（WS 服务端 9417）
// 关键行为：收到 play 后对 url 发 GET + Range: bytes=0-1023，拿到 206 才转 playing。
import http from "node:http";
import https from "node:https";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.FAKE_TV_PORT ?? process.argv[2] ?? 9417);
const TOKEN = process.env.FAKE_TV_TOKEN ?? process.argv[3] ?? "123456";
const NAME = process.env.FAKE_TV_NAME ?? "Fake TV";
const SKIP_PROBE = process.env.FAKE_TV_SKIP_PROBE === "1";
// 模拟真实电视 ExoPlayer 启动瞬间先上报一次 idle，再进入 playing（用于回归“投屏中”卡片被误清）。
const PLAY_IDLE = process.env.FAKE_TV_PLAY_IDLE === "1";
// 前 N 个连接只接受 TCP/WS 握手、不响应任何消息，用于复现“电视已打开但连接卡死、控制台一直离线”。
const STALL_CONNECTIONS = Math.max(0, Number(process.env.FAKE_TV_STALL_CONNECTIONS ?? 0) || 0);
// 单集时长（毫秒），便于队列自动连播用例把 60s 缩短到秒级。
const DURATION_MS = Math.max(1, Number(process.env.FAKE_TV_DURATION_MS ?? 60000) || 60000);
// 旧版 APK 模拟：不上报 appVersion/capabilities，也不回带 playSeq/endReason。
const LEGACY = process.env.FAKE_TV_LEGACY === "1";

function log(...args) {
  console.log("[fake-tv]", ...args);
}

let client = null;
let authenticated = false;
let connectionCount = 0;
let state = "idle";
let positionMs = 0;
let durationMs = 0;
let basePosition = 0;
let baseWallClock = 0;
let ticker = null;
// 中枢随 play 下发的播放序号；回带后中枢才能丢弃上一集迟到的状态。
let playSeq = 0;

function send(payload) {
  if (client && client.readyState === 1) client.send(JSON.stringify(payload));
}

function currentPosition() {
  if (state === "playing") {
    const value = basePosition + (Date.now() - baseWallClock);
    return durationMs > 0 ? Math.min(value, durationMs) : value;
  }
  return positionMs;
}

function pushStatus(endReason) {
  const payload = { type: "status", state, positionMs: Math.round(currentPosition()), durationMs };
  if (!LEGACY) {
    if (playSeq > 0) payload.playSeq = playSeq;
    if (endReason) payload.endReason = endReason;
  }
  send(payload);
}

function setState(next, endReason) {
  if (state === "playing" && next !== "playing") positionMs = currentPosition();
  state = next;
  if (next === "playing") {
    basePosition = positionMs;
    baseWallClock = Date.now();
  }
  pushStatus(endReason);
}

function startTicker() {
  if (ticker) return;
  ticker = setInterval(() => {
    if (state !== "playing") return;
    const p = currentPosition();
    if (durationMs > 0 && p >= durationMs) {
      positionMs = durationMs;
      state = "idle";
      // 自然播完：带上 endReason=natural，队列据此精确跳下一集。
      pushStatus("natural");
      log("ENDED");
      return;
    }
    pushStatus();
  }, 1000);
}

function probeRange(url) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error("播放 URL 非法: " + url));
      return;
    }
    const mod = target.protocol === "https:" ? https : http;
    const req = mod.get(target, { headers: { Range: "bytes=0-1023" } }, (res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      res.on("end", () => resolve(status));
    });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("Range 探测请求超时")));
  });
}

async function handlePlay(msg) {
  const url = String(msg.url ?? "");
  log("PLAY_URL", url);
  log("PLAY_SUBTITLE", JSON.stringify(msg.subtitle ?? null));
  log("PLAY_AUDIO", JSON.stringify(msg.audio ?? null));
  playSeq = Number.isSafeInteger(Number(msg.playSeq)) && Number(msg.playSeq) > 0 ? Number(msg.playSeq) : 0;
  log("PLAY_RECEIVED", playSeq, url);
  durationMs = DURATION_MS;
  positionMs = 0;
  if (PLAY_IDLE) {
    state = "idle";
    pushStatus();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!SKIP_PROBE) {
    try {
      const status = await probeRange(url);
      log("RANGE_PROBE", status);
      if (status !== 206) {
        state = "error";
        send({ type: "error", code: "STREAM_UNREACHABLE", message: "Range 探测期望 206，实际 " + status });
        pushStatus();
        return;
      }
    } catch (error) {
      state = "error";
      send({ type: "error", code: "STREAM_UNREACHABLE", message: String(error.message ?? error) });
      pushStatus();
      return;
    }
  } else {
    log("SKIP_PROBE");
  }
  basePosition = 0;
  baseWallClock = Date.now();
  state = "playing";
  pushStatus();
  startTicker();
}

const wss = new WebSocketServer({ port: PORT, host: "0.0.0.0" });

wss.on("listening", () => {
  log(`LISTENING ws://0.0.0.0:${PORT} token=${TOKEN} name=${NAME}`);
});

wss.on("connection", (ws, req) => {
  connectionCount += 1;
  const stalled = connectionCount <= STALL_CONNECTIONS;
  log("CONNECTED", req.socket.remoteAddress ?? "", stalled ? "STALLED" : "");
  if (stalled) log("STALL_CONNECTION", connectionCount);
  client = ws;
  authenticated = false;

  ws.on("message", async (data) => {
    if (stalled) return;
    let msg;
    try {
      msg = JSON.parse(data.toString());
      if (!msg || typeof msg !== "object") throw new Error("not object");
    } catch {
      send({ type: "error", code: "BAD_MESSAGE", message: "非法 JSON 消息" });
      return;
    }

    if (!authenticated) {
      if (msg.type !== "hello") {
        ws.close(4001, "hello required");
        return;
      }
      if (String(msg.token) !== TOKEN) {
        log("AUTH_FAIL");
        ws.close(4001, "invalid token");
        return;
      }
      authenticated = true;
      log("AUTH_OK clientId=" + String(msg.clientId ?? ""));
      send({
        type: "helloAck",
        ok: true,
        deviceName: NAME,
        ...(LEGACY ? {} : { appVersion: "0.4.0-fake", capabilities: ["playSeq", "endReason"] }),
      });
      pushStatus();
      return;
    }

    switch (msg.type) {
      case "play":
        await handlePlay(msg);
        break;
      case "pause":
        if (state === "playing") setState("paused");
        else pushStatus();
        break;
      case "resume":
        if (state === "paused") setState("playing");
        else pushStatus();
        break;
      case "stop":
        positionMs = 0;
        // 用户手动停止：endReason=manual，队列据此暂停而不是跳下一集。
        setState("idle", "manual");
        break;
      case "seek": {
        const value = Number(msg.positionMs);
        const max = durationMs > 0 ? durationMs : Number.MAX_SAFE_INTEGER;
        positionMs = Math.min(Math.max(Number.isFinite(value) ? value : 0, 0), max);
        if (state === "playing") {
          basePosition = positionMs;
          baseWallClock = Date.now();
        }
        pushStatus();
        break;
      }
      case "getStatus":
        pushStatus();
        break;
      default:
        send({ type: "error", code: "UNKNOWN_TYPE", message: "未知消息类型: " + String(msg.type) });
    }
  });

  ws.on("close", (code) => {
    log("CLOSED", code);
    if (client === ws) {
      client = null;
      authenticated = false;
    }
  });

  ws.on("error", (error) => log("WS_ERROR", error.message));
});

process.on("SIGINT", () => {
  wss.close();
  if (ticker) clearInterval(ticker);
  process.exit(0);
});
process.on("SIGTERM", () => {
  wss.close();
  if (ticker) clearInterval(ticker);
  process.exit(0);
});
