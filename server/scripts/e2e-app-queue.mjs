#!/usr/bin/env node
// CastHub TV App 播放队列端到端测试：新协议（playSeq/endReason/capabilities）主链路 + 精确竞态 + 旧版兼容
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, "..");
const HTTP_PORT = Number(process.env.E2E_APP_QUEUE_PORT ?? 9460);
const TV_PORT = Number(process.env.E2E_APP_QUEUE_TV_PORT ?? 9461);
const MOCK_TV_PORT = Number(process.env.E2E_APP_QUEUE_MOCK_PORT ?? 9462);
const LEGACY_TV_PORT = Number(process.env.E2E_APP_QUEUE_LEGACY_PORT ?? 9463);
const CONSOLE_TOKEN = "e2e-queue-token-2024";
const TV_TOKEN = "246810";
const DURATION_MS = 1500;
const AUTO_NEXT_DELAY_MS = 800;
const FAKE_TV_NAME = "Fake App Queue TV";
const LEGACY_TV_NAME = "Fake Legacy TV";
const MOCK_TV_NAME = "Mock Precise TV";
const FAKE_FFPROBE = path.join(SERVER_DIR, "scripts", "fake-ffprobe.mjs");
const FAKE_FFMPEG = path.join(SERVER_DIR, "scripts", "fake-ffmpeg.mjs");

const children = [];
let exiting = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanup() {
  if (exiting) return;
  exiting = true;
  for (const child of children) {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}
process.on("exit", cleanup);
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});

function startProcess(name, args, options) {
  const child = spawn(process.execPath, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const lines = [];
  const absorb = (chunk) => {
    const text = chunk.toString();
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) {
        lines.push(line);
        process.stdout.write(`[${name}] ${line}\n`);
      }
    }
  };
  child.stdout.on("data", absorb);
  child.stderr.on("data", absorb);
  child.on("exit", (code) => {
    if (!exiting && code !== 0 && code !== null) console.error(`[${name}] 进程退出 code=${code}`);
  });
  return {
    child,
    lines,
    async waitFor(pattern, timeoutMs = 15000, label = String(pattern)) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = lines.find((line) => pattern.test(line));
        if (hit) return hit;
        await sleep(50);
      }
      throw new Error(`等待超时: ${label}`);
    },
  };
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers: { "x-casthub-token": CONSOLE_TOKEN } });
      if (res.ok) return;
    } catch {
      // retry
    }
    await sleep(100);
  }
  throw new Error(`服务未就绪: ${url}`);
}

class ConsoleClient {
  constructor(url) {
    this.messages = [];
    this.waiters = [];
    this.ws = new WebSocket(url);
    this.ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      this.messages.push(msg);
      for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
        const waiter = this.waiters[i];
        if (waiter.predicate(msg)) {
          clearTimeout(waiter.timer);
          this.waiters.splice(i, 1);
          waiter.resolve(msg);
        }
      }
    });
  }

  static connect(url) {
    const client = new ConsoleClient(url);
    return new Promise((resolve, reject) => {
      client.ws.once("open", () => resolve(client));
      client.ws.once("error", reject);
    });
  }

  send(payload) {
    this.ws.send(JSON.stringify(payload));
  }

  waitFor(predicate, timeoutMs = 10000, label = "消息") {
    const found = this.messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((w) => w.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`等待超时: ${label}`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, timer });
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(`断言失败: ${message}`);
  console.log(`✓ ${message}`);
}

async function stopHub(handle) {
  const child = handle.child;
  if (child.exitCode !== null) return child.exitCode;
  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error("等待 hub 进程退出超时"));
    }, 15000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  child.kill("SIGTERM");
  const result = await exitPromise;
  console.log("hub 进程已真正退出:", JSON.stringify(result));
  return result.code;
}

function startHub(mediaDir, dataDir, extraEnv = {}) {
  return startProcess("server", ["--import", "tsx", "src/index.ts"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(HTTP_PORT),
      HOST: "127.0.0.1",
      MEDIA_DIR: mediaDir,
      DATA_DIR: dataDir,
      PUBLIC_BASE_URL: "",
      CONSOLE_TOKEN,
      DLNA_ALLOW_LOOPBACK: "1",
      FFPROBE_PATH: FAKE_FFPROBE,
      FFMPEG_PATH: FAKE_FFMPEG,
      QUEUE_AUTO_NEXT_DELAY_MS: String(AUTO_NEXT_DELAY_MS),
      ...extraEnv,
    },
  });
}

async function connectConsole() {
  const client = await ConsoleClient.connect(`ws://127.0.0.1:${HTTP_PORT}/console?token=${CONSOLE_TOKEN}`);
  await client.waitFor((m) => m.type === "devices", 5000, "初始 devices");
  return client;
}

function waitQueue(client, deviceId, predicate, timeoutMs, label) {
  return client.waitFor((m) => m.type === "queue" && m.deviceId === deviceId && predicate(m.queue), timeoutMs, label);
}

function waitTvStatus(client, deviceId, predicate, timeoutMs, label) {
  return client.waitFor((m) => m.type === "tvStatus" && m.deviceId === deviceId && predicate(m), timeoutMs, label);
}

function countLines(lines, prefix) {
  return lines.filter((line) => line.includes(prefix)).length;
}

async function waitUnitCount(lines, prefix, expected, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (countLines(lines, prefix) >= expected) return;
    await sleep(50);
  }
  throw new Error(`等待 ${prefix} 数量达到 ${expected} 超时（实际 ${countLines(lines, prefix)}）`);
}

async function addDevice(client, address, name) {
  client.send({ type: "addDevice", address, token: TV_TOKEN });
  const message = await client.waitFor(
    (m) =>
      m.type === "devices" && Array.isArray(m.list) && m.list.some((d) => d.address === address && d.online === true),
    15000,
    `设备上线: ${name}`,
  );
  const device = message.list.find((d) => d.address === address && d.online === true);
  assert(!!device, `设备上线: ${name} (${device.id})`);
  return device;
}

// 轻量 Mock 电视：握手后完全由脚本驱动 status，用于精确构造竞态与遥控返回场景。
function startMockTv(port) {
  const wss = new WebSocketServer({ port, host: "127.0.0.1" });
  const plays = [];
  let socket = null;
  wss.on("connection", (ws) => {
    socket = ws;
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === "hello") {
        ws.send(
          JSON.stringify({
            type: "helloAck",
            ok: true,
            version: 1,
            deviceName: MOCK_TV_NAME,
            appVersion: "0.4.0-mock",
            capabilities: ["playSeq", "endReason"],
          }),
        );
        console.log("[mock-tv] AUTH_OK");
        return;
      }
      if (msg.type === "play") {
        const seq = Number.isSafeInteger(Number(msg.playSeq)) && Number(msg.playSeq) > 0 ? Number(msg.playSeq) : 0;
        plays.push({ seq, url: String(msg.url ?? "") });
        console.log(`[mock-tv] PLAY_RECEIVED ${seq} ${String(msg.url ?? "")}`);
        return;
      }
      if (msg.type === "stop") console.log("[mock-tv] STOP_RECEIVED");
    });
  });
  const ready = new Promise((resolve) => wss.on("listening", resolve));
  return {
    plays,
    ready,
    sendStatus(payload) {
      if (socket && socket.readyState === 1) socket.send(JSON.stringify(payload));
    },
    async waitPlays(expected, timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (plays.length >= expected) return;
        await sleep(50);
      }
      throw new Error(`等待 mock 电视收到 ${expected} 次 play 超时（实际 ${plays.length}）`);
    },
    close() {
      try {
        wss.close();
      } catch {
        // ignore
      }
    },
  };
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-e2e-app-queue-"));
  const mediaDir = path.join(tempDir, "media");
  const dataDir = path.join(tempDir, "data-root");
  fs.mkdirSync(mediaDir, { recursive: true });
  const names = ["app-a.mp4", "app-b.mp4", "app-c.mp4"];
  for (const name of names) {
    fs.writeFileSync(path.join(mediaDir, name), Buffer.alloc(256 * 1024, 0x2a));
  }
  console.log("测试媒体目录:", mediaDir);

  console.log("[1/6] 启动 fake-tv（新协议）、fake-tv（旧协议）、Mock 电视与中枢 ...");
  const fakeTv = startProcess("fake-tv", ["scripts/fake-tv.mjs"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      FAKE_TV_PORT: String(TV_PORT),
      FAKE_TV_TOKEN: TV_TOKEN,
      FAKE_TV_NAME: FAKE_TV_NAME,
      FAKE_TV_DURATION_MS: String(DURATION_MS),
    },
  });
  await fakeTv.waitFor(/LISTENING/, 10000, "fake-tv 监听");
  const legacyTv = startProcess("fake-legacy-tv", ["scripts/fake-tv.mjs"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      FAKE_TV_PORT: String(LEGACY_TV_PORT),
      FAKE_TV_TOKEN: TV_TOKEN,
      FAKE_TV_NAME: LEGACY_TV_NAME,
      FAKE_TV_DURATION_MS: String(DURATION_MS),
      FAKE_TV_LEGACY: "1",
    },
  });
  await legacyTv.waitFor(/LISTENING/, 10000, "fake legacy tv 监听");
  const mock = startMockTv(MOCK_TV_PORT);
  await mock.ready;
  const server = startHub(mediaDir, dataDir);
  await server.waitFor(/CastHub 已启动/, 20000, "中枢启动");
  await waitForHttp(`http://127.0.0.1:${HTTP_PORT}/api/files?path=`);
  const client = await connectConsole();

  console.log("[2/6] 新协议主链路：queueAdd A/B/C 自动连播到 completed 且不重播 ...");
  const tv = await addDevice(client, `ws://127.0.0.1:${TV_PORT}`, FAKE_TV_NAME);
  assert(tv.type === "casthub", "设备类型为 casthub");
  assert(tv.appVersion === "0.4.0-fake", "helloAck 上报的 appVersion 透出到 DeviceView");
  assert(Array.isArray(tv.capabilities) && tv.capabilities.includes("endReason"), "capabilities 含 endReason");
  fakeTv.lines.length = 0;
  client.messages.length = 0;
  client.send({ type: "queueAdd", deviceId: tv.id, path: names[0], subtitleMode: "off" });
  await waitQueue(client, tv.id, (q) => q.items.length === 1 && q.currentIndex === 0, 8000, "第一项入队");
  await waitTvStatus(client, tv.id, (m) => m.state === "playing", 15000, "第一项 playing");
  await waitQueue(client, tv.id, (q) => q.state === "playing", 8000, "队列 playing");
  client.send({ type: "queueAdd", deviceId: tv.id, path: names[1], subtitleMode: "off" });
  await waitQueue(client, tv.id, (q) => q.items.length === 2, 8000, "第二项入队");
  client.send({ type: "queueAdd", deviceId: tv.id, path: names[2], subtitleMode: "off" });
  await waitQueue(client, tv.id, (q) => q.items.length === 3, 8000, "第三项入队");
  const completed = await waitQueue(
    client,
    tv.id,
    (q) => q.state === "completed" && q.currentIndex === 2,
    30000,
    "队列自动连播到 completed",
  );
  assert(completed.queue.items.length === 3, "completed 后仍保留 3 项");
  await waitUnitCount(fakeTv.lines, "PLAY_RECEIVED ", 3, 15000);
  assert(countLines(fakeTv.lines, "PLAY_RECEIVED ") === 3, "每集只下发一次 play");
  const playSeqs = fakeTv.lines
    .map((line) => /PLAY_RECEIVED (\d+)/.exec(line))
    .filter((match) => match !== null)
    .map((match) => Number(match[1]));
  assert(playSeqs.join(",") === "1,2,3", `playSeq 随每集单调递增（实际 ${playSeqs.join(",")}）`);
  await sleep(DURATION_MS + AUTO_NEXT_DELAY_MS + 1000);
  assert(countLines(fakeTv.lines, "PLAY_RECEIVED ") === 3, "completed 后静默等待不重播");
  assert(
    client.messages.some((m) => m.type === "queue" && m.deviceId === tv.id && m.queue.state === "completed"),
    "completed 状态不被改写",
  );

  console.log("[3/6] control stop 暂停不误跳 / queueRemove + queuePlay 恢复 / queueClear 停播 / 普通 cast 清队列 ...");
  client.send({ type: "queueClear", deviceId: tv.id });
  await waitQueue(client, tv.id, (q) => q.items.length === 0, 8000, "清空旧队列");
  fakeTv.lines.length = 0;
  client.messages.length = 0;
  client.send({ type: "queueAdd", deviceId: tv.id, path: names[0], subtitleMode: "off" });
  await waitTvStatus(client, tv.id, (m) => m.state === "playing", 15000, "重新播放 A");
  client.send({ type: "queueAdd", deviceId: tv.id, path: names[1], subtitleMode: "off" });
  await waitQueue(client, tv.id, (q) => q.items.length === 2, 8000, "加入 B");
  client.send({ type: "control", deviceId: tv.id, action: "stop" });
  const paused = await waitQueue(
    client,
    tv.id,
    (q) => q.state === "paused" && q.currentIndex === 0,
    8000,
    "stop 后队列 paused",
  );
  assert(paused.queue.items.length === 2, "stop 后队列保留 2 项");
  const playsAfterStop = countLines(fakeTv.lines, "PLAY_RECEIVED ");
  await sleep(DURATION_MS + AUTO_NEXT_DELAY_MS + 800);
  assert(countLines(fakeTv.lines, "PLAY_RECEIVED ") === playsAfterStop, "stop 后不自动跳下一项");
  client.send({ type: "queueRemove", deviceId: tv.id, index: 1 });
  await waitQueue(client, tv.id, (q) => q.items.length === 1, 8000, "移除第二项");
  client.send({ type: "queuePlay", deviceId: tv.id });
  await waitQueue(client, tv.id, (q) => q.state === "playing" && q.currentIndex === 0, 15000, "queuePlay 恢复播放");
  await waitUnitCount(fakeTv.lines, "PLAY_RECEIVED ", playsAfterStop + 1, 15000);
  client.send({ type: "queueClear", deviceId: tv.id });
  await waitQueue(client, tv.id, (q) => q.items.length === 0, 8000, "queueClear 停播清空");
  const playsAfterClear = countLines(fakeTv.lines, "PLAY_RECEIVED ");
  await sleep(DURATION_MS + AUTO_NEXT_DELAY_MS + 800);
  assert(countLines(fakeTv.lines, "PLAY_RECEIVED ") === playsAfterClear, "queueClear 后不再自动播放");
  client.messages.length = 0;
  fakeTv.lines.length = 0;
  client.send({ type: "queueAdd", deviceId: tv.id, path: names[0], subtitleMode: "off" });
  await waitTvStatus(client, tv.id, (m) => m.state === "playing", 15000, "普通 cast 前 A 播放中");
  client.send({ type: "queueAdd", deviceId: tv.id, path: names[1], subtitleMode: "off" });
  await waitQueue(client, tv.id, (q) => q.items.length === 2, 8000, "普通 cast 前加入 B");
  client.send({ type: "cast", deviceId: tv.id, path: names[2], subtitleMode: "off" });
  const clearedByCast = await waitQueue(client, tv.id, (q) => q.items.length === 0, 8000, "普通 cast 清空队列");
  assert(clearedByCast.queue.state === "idle", "普通 cast 后队列为空且 idle");
  await waitUnitCount(fakeTv.lines, "PLAY_RECEIVED ", 2, 15000);
  const castPlay = fakeTv.lines.filter((line) => line.includes("PLAY_RECEIVED ")).pop() ?? "";
  assert(castPlay.includes(names[2]), "普通 cast 播放的是新片 C");

  console.log("[4/6] 精确竞态：过期 playSeq 注入被丢弃，不误跳下一集 ...");
  const mockTv = await addDevice(client, `ws://127.0.0.1:${MOCK_TV_PORT}`, MOCK_TV_NAME);
  assert(mockTv.appVersion === "0.4.0-mock", "Mock 电视 appVersion 透出");
  client.messages.length = 0;
  client.send({ type: "queueAdd", deviceId: mockTv.id, path: names[0], subtitleMode: "off" });
  await mock.waitPlays(1, 15000);
  mock.sendStatus({ type: "status", state: "playing", positionMs: 0, durationMs: 10000, playSeq: 1 });
  await waitQueue(client, mockTv.id, (q) => q.state === "playing" && q.currentIndex === 0, 8000, "Mock 第一项 playing");
  client.send({ type: "queueAdd", deviceId: mockTv.id, path: names[1], subtitleMode: "off" });
  client.send({ type: "queueAdd", deviceId: mockTv.id, path: names[2], subtitleMode: "off" });
  await waitQueue(client, mockTv.id, (q) => q.items.length === 3, 8000, "Mock 队列 3 项");
  mock.sendStatus({
    type: "status",
    state: "idle",
    positionMs: 10000,
    durationMs: 10000,
    playSeq: 1,
    endReason: "natural",
  });
  await mock.waitPlays(2, 15000);
  assert(mock.plays[1].seq === 2, "第二集 playSeq=2");
  mock.sendStatus({ type: "status", state: "playing", positionMs: 0, durationMs: 10000, playSeq: 2 });
  await waitQueue(client, mockTv.id, (q) => q.state === "playing" && q.currentIndex === 1, 8000, "Mock 第二项 playing");
  // 第 1 集迟到的 natural 包：playSeq=1 与当前 2 不符，必须被丢弃。
  mock.sendStatus({
    type: "status",
    state: "idle",
    positionMs: 10000,
    durationMs: 10000,
    playSeq: 1,
    endReason: "natural",
  });
  await sleep(AUTO_NEXT_DELAY_MS + 900);
  const afterStale = client.messages.filter((m) => m.type === "queue" && m.deviceId === mockTv.id).pop();
  assert(afterStale.queue.currentIndex === 1 && afterStale.queue.state === "playing", "过期 playSeq 未改变队列状态");
  assert(mock.plays.length === 2, "过期 playSeq 未触发第三集下发");

  console.log("[5/6] 遥控返回：片尾 98% manual 不跳集；切集倒计时期间 manual 取消切集 ...");
  mock.sendStatus({
    type: "status",
    state: "idle",
    positionMs: 9800,
    durationMs: 10000,
    playSeq: 2,
    endReason: "manual",
  });
  const manualPaused = await waitQueue(
    client,
    mockTv.id,
    (q) => q.state === "paused" && q.currentIndex === 1,
    8000,
    "98% manual 后队列 paused",
  );
  assert(manualPaused.queue.items.length === 3, "manual 后队列项不丢失");
  await sleep(AUTO_NEXT_DELAY_MS + 900);
  assert(mock.plays.length === 2, "98% manual 未跳下一集");
  client.send({ type: "queuePlay", deviceId: mockTv.id });
  await mock.waitPlays(3, 15000);
  assert(mock.plays[2].seq === 3, "恢复播放使用新的 playSeq=3");
  mock.sendStatus({ type: "status", state: "playing", positionMs: 0, durationMs: 10000, playSeq: 3 });
  await waitQueue(client, mockTv.id, (q) => q.state === "playing" && q.currentIndex === 1, 8000, "恢复后 playing");
  mock.sendStatus({
    type: "status",
    state: "idle",
    positionMs: 10000,
    durationMs: 10000,
    playSeq: 3,
    endReason: "natural",
  });
  await waitQueue(client, mockTv.id, (q) => q.state === "switching", 5000, "自然结束进入切集倒计时");
  mock.sendStatus({ type: "status", state: "idle", positionMs: 0, durationMs: 0, playSeq: 3, endReason: "manual" });
  const cancelled = await waitQueue(
    client,
    mockTv.id,
    (q) => q.state === "paused" && q.currentIndex === 1,
    5000,
    "倒计时期间 manual 取消切集",
  );
  assert(cancelled.queue.items.length === 3, "取消切集后队列项保留");
  await sleep(AUTO_NEXT_DELAY_MS + 900);
  assert(mock.plays.length === 3, "倒计时期间 manual 后第三集未下发");

  console.log("[6/6] 旧版 TV App 兼容：无 capabilities/playSeq/endReason 仍靠 95% 启发式连播 ...");
  const legacy = await addDevice(client, `ws://127.0.0.1:${LEGACY_TV_PORT}`, LEGACY_TV_NAME);
  assert(legacy.capabilities === undefined, "旧版设备 capabilities 为空");
  assert(legacy.appVersion === undefined, "旧版设备 appVersion 为空");
  legacyTv.lines.length = 0;
  client.messages.length = 0;
  client.send({ type: "queueAdd", deviceId: legacy.id, path: names[0], subtitleMode: "off" });
  await waitTvStatus(client, legacy.id, (m) => m.state === "playing", 15000, "旧版第一项 playing");
  client.send({ type: "queueAdd", deviceId: legacy.id, path: names[1], subtitleMode: "off" });
  await waitQueue(client, legacy.id, (q) => q.items.length === 2, 8000, "旧版队列 2 项");
  await waitQueue(
    client,
    legacy.id,
    (q) => q.currentIndex === 1 && q.state === "playing",
    20000,
    "旧版 95% 启发式自动连播到第二项",
  );
  await waitUnitCount(legacyTv.lines, "PLAY_RECEIVED ", 2, 15000);
  assert(countLines(legacyTv.lines, "PLAY_RECEIVED ") === 2, "旧版设备按 95% 启发式只下发两次 play");

  mock.close();
  client.close();
  await stopHub(server);
  console.log("\n✅ E2E-APP-QUEUE 全部通过");
}

main()
  .then(() => {
    cleanup();
    setTimeout(() => process.exit(0), 300);
  })
  .catch((error) => {
    console.error("\n❌ E2E-APP-QUEUE 失败:", error?.stack ?? error);
    cleanup();
    setTimeout(() => process.exit(1), 300);
  });
