#!/usr/bin/env node
// CastHub 投屏启动超时端到端测试：电视接受指令但永不进入 PLAYING 时自动结束会话。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, "..");
const HTTP_PORT = Number(process.env.E2E_TIMEOUT_PORT ?? 9435);
const CONSOLE_TOKEN = "e2e-cast-timeout-token";
const FAKE_DEVICE_NAME = "Fake Timeout TV";
const TIMEOUT_MS = 5000;
const children = [];
let exiting = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanup() {
  if (exiting) return;
  exiting = true;
  for (const child of children) {
    try { child.kill(); } catch { /* ignore */ }
  }
}
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(130); });

function startProcess(name, args, options) {
  const child = spawn(process.execPath, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const lines = [];
  const absorb = (chunk) => {
    const text = chunk.toString();
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) {
        lines.push(line);
        process.stdout.write("[" + name + "] " + line + "\n");
      }
    }
  };
  child.stdout.on("data", absorb);
  child.stderr.on("data", absorb);
  child.on("exit", (code) => {
    if (!exiting && code !== 0 && code !== null) console.error("[" + name + "] 进程退出 code=" + code);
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
      throw new Error("等待超时: " + label);
    }
  };
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers: { "x-casthub-token": CONSOLE_TOKEN } });
      if (res.ok) return;
    } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error("服务未就绪: " + url);
}

async function stopHub(handle) {
  const child = handle.child;
  if (child.exitCode !== null) return child.exitCode;
  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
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

class ConsoleClient {
  constructor(url) {
    this.messages = [];
    this.waiters = [];
    this.ws = new WebSocket(url);
    this.ws.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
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
  send(payload) { this.ws.send(JSON.stringify(payload)); }
  waitFor(predicate, timeoutMs = 10000, label = "消息") {
    const found = this.messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((w) => w.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("等待超时: " + label));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, timer });
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

function assert(condition, message) {
  if (!condition) throw new Error("断言失败: " + message);
  console.log("✓ " + message);
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-e2e-timeout-"));
  const mediaDir = path.join(tempDir, "media");
  const dataDir = path.join(tempDir, "data-root");
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.writeFileSync(path.join(mediaDir, "timeout.mp4"), Buffer.alloc(256 * 1024, 0x2a));
  fs.writeFileSync(path.join(mediaDir, "timeout.srt"), "1\n00:00:01,000 --> 00:00:02,000\nTimeout subtitle\n", "utf8");

  const fake = startProcess("fake-timeout-dlna", ["scripts/fake-dlna.mjs"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      FAKE_DLNA_HTTP_PORT: "0",
      FAKE_DLNA_SSDP_PORT: "0",
      FAKE_DLNA_NAME: FAKE_DEVICE_NAME,
      FAKE_DLNA_MANUFACTURER: "Generic",
      FAKE_DLNA_MODEL_NAME: "TimeoutTV",
      FAKE_DLNA_IGNORE_PLAY: "1"
    }
  });
  const locationLine = await fake.waitFor(/^LOCATION /, 10000, "fake LOCATION");
  const location = locationLine.replace(/^LOCATION /, "").trim();
  await fake.waitFor(/FAKE_DLNA_READY/, 5000, "fake ready");

  const server = startProcess("server", ["--import", "tsx", "src/index.ts"], {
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
      DLNA_SEED: location,
      CAST_START_TIMEOUT_MS: String(TIMEOUT_MS)
    }
  });
  await server.waitFor(/CastHub 已启动/, 20000, "中枢启动");
  await waitForHttp("http://127.0.0.1:" + HTTP_PORT + "/api/files?path=");

  const client = await ConsoleClient.connect("ws://127.0.0.1:" + HTTP_PORT + "/console?token=" + CONSOLE_TOKEN);
  const devicesMsg = await client.waitFor(
    (m) => m.type === "devices" && Array.isArray(m.list) && m.list.some((d) => d.type === "dlna" && d.deviceName === FAKE_DEVICE_NAME),
    10000,
    "fake DLNA 设备"
  );
  const device = devicesMsg.list.find((d) => d.type === "dlna" && d.deviceName === FAKE_DEVICE_NAME);
  assert(!!device, "DLNA 设备出现");

  client.messages.length = 0;
  const castAt = Date.now();
  client.send({ type: "cast", deviceId: device.id, path: "timeout.mp4", subtitleMode: "off" });
  const error = await client.waitFor((m) => m.type === "error" && /投屏启动超时/.test(m.message), TIMEOUT_MS + 10000, "投屏启动超时错误");
  const elapsed = Date.now() - castAt;
  assert(elapsed >= TIMEOUT_MS - 1000, "超时提示不早于设定时长（实际 " + elapsed + "ms）");
  assert(error.message.includes(String(TIMEOUT_MS / 1000) + " 秒"), "错误提示包含超时秒数");
  assert(!client.messages.some((m) => m.type === "tvStatus" && m.state === "playing"), "电视未进入 playing");

  await sleep(500);
  const latestDevices = [...client.messages].reverse().find((m) => m.type === "devices");
  const current = latestDevices?.list.find((d) => d.id === device.id);
  assert(!!current, "超时后仍能收到设备列表");
  assert(current.playback === null || current.playback === undefined, "超时后设备卡片退出投屏中（playback 为空）");
  assert(fake.lines.some((line) => line.startsWith("DIDL_RECEIVED ")), "电视确实收到过投屏指令");

  client.close();
  await stopHub(server);
  console.log("\n✅ E2E-CAST-TIMEOUT 全部通过");
}

main()
  .then(() => {
    cleanup();
    setTimeout(() => process.exit(0), 300);
  })
  .catch((error) => {
    console.error("\n❌ E2E-CAST-TIMEOUT 失败:", error && error.stack ? error.stack : error);
    cleanup();
    setTimeout(() => process.exit(1), 300);
  });
