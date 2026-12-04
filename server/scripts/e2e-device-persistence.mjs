#!/usr/bin/env node
// 设备配对持久化 E2E：添加设备 -> 重启中枢 -> 自动恢复并重连 -> 电视换码后只输新码重新配对 -> 删除后记录同步清空。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, "..");
const HTTP_PORT = Number(process.env.E2E_PERSIST_PORT ?? 9450);
const TV_PORT = Number(process.env.E2E_PERSIST_TV_PORT ?? 9550);
const TOKEN = "654321";
const CONSOLE_TOKEN = "e2e-persist-console-token-123456";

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
    }
  };
}

async function stopProcess(proc) {
  if (!proc || proc.child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    proc.child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.child.kill();
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function waitForHttp(url, timeoutMs = 20000) {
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
  throw new Error("服务未就绪: " + url);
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
        reject(new Error("等待超时: " + label));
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
  if (!condition) throw new Error("断言失败: " + message);
  console.log("✓ " + message);
}

function deviceList(message) {
  return Array.isArray(message?.list) ? message.list.filter((item) => item?.type === "casthub") : [];
}

function startServer(name, port, dataDir, mediaDir, configDir) {
  return startProcess(name, ["--import", "tsx", "src/index.ts"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      DATA_DIR: dataDir,
      MEDIA_DIR: mediaDir,
      CASTHUB_CONFIG_DIR: configDir,
      CONSOLE_TOKEN
    }
  });
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-persist-"));
  const mediaDir = path.join(tempDir, "media");
  const dataRoot = path.join(tempDir, "data-root");
  const configDir = path.join(tempDir, "config");
  const devicesFile = path.join(dataRoot, "data", "devices.json");
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  console.log("测试 DATA_DIR:", dataRoot);

  console.log("\n[1/7] 启动 fake-tv ...");
  let fakeTv = startProcess("fake-tv", ["scripts/fake-tv.mjs"], {
    cwd: SERVER_DIR,
    env: { ...process.env, FAKE_TV_PORT: String(TV_PORT), FAKE_TV_TOKEN: TOKEN, FAKE_TV_NAME: "Persist TV", FAKE_TV_SKIP_PROBE: "1" }
  });
  await fakeTv.waitFor(/LISTENING/, 10000, "fake-tv 监听");

  console.log("\n[2/7] 第一次启动中枢并添加设备 ...");
  let server = startServer("server-1", HTTP_PORT, dataRoot, mediaDir, configDir);
  await waitForHttp(`http://127.0.0.1:${HTTP_PORT}/`);
  assert(server.lines.some((line) => line.includes("设备配对记录:") && line.includes("devices.json")), "启动日志包含配对记录路径");
  const console1 = await ConsoleClient.connect(`ws://127.0.0.1:${HTTP_PORT}/console?token=${CONSOLE_TOKEN}`);
  const initial = await console1.waitFor((msg) => msg.type === "devices", 5000, "初始设备列表");
  assert(deviceList(initial).length === 0, "首次启动没有已保存的设备");

  // 回归：WebSocket 还在 CONNECTING 时删除设备，close 会异步触发 error；
  // 没有 error 监听会导致整个中枢进程退出。
  const unreachableAddress = `ws://127.0.0.1:${TV_PORT + 200}`;
  console1.send({ type: "addDevice", address: unreachableAddress, token: TOKEN });
  const withUnreachable = await console1.waitFor(
    (msg) => msg.type === "devices" && deviceList(msg).length === 1,
    5000,
    "添加不可达设备"
  );
  const unreachableDevice = deviceList(withUnreachable)[0];
  console1.send({ type: "removeDevice", id: unreachableDevice.id });
  await console1.waitFor((msg) => msg.type === "devices" && deviceList(msg).length === 0, 5000, "删除不可达设备");
  await sleep(300);
  assert(server.child.exitCode === null, "删除 CONNECTING 状态的设备后中枢进程仍然存活");

  console1.send({ type: "addDevice", address: `ws://127.0.0.1:${TV_PORT}`, token: TOKEN });
  const added = await console1.waitFor(
    (msg) => msg.type === "devices" && deviceList(msg).some((item) => item.address === `ws://127.0.0.1:${TV_PORT}`),
    10000,
    "添加设备"
  );
  const firstDevice = deviceList(added).find((item) => item.address === `ws://127.0.0.1:${TV_PORT}`);
  const online1 = await console1.waitFor((msg) => msg.type === "devices" && deviceList(msg).some((item) => item.id === firstDevice.id && item.online), 15000, "添加设备后上线");
  assert(deviceList(online1)[0].online === true, "设备添加后成功配对并在线");
  assert(deviceList(online1)[0].deviceName === "Persist TV", "设备名来自电视 helloAck");
  const savedAfterAdd = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
  assert(savedAfterAdd.version === 1, "devices.json 版本为 1");
  assert(savedAfterAdd.devices.length === 1, "devices.json 保存 1 条配对记录");
  assert(savedAfterAdd.devices[0].id === firstDevice.id, "保存的设备 id 与控制台一致");
  assert(savedAfterAdd.devices[0].address === `ws://127.0.0.1:${TV_PORT}`, "保存的设备地址正确");
  assert(savedAfterAdd.devices[0].token === TOKEN, "保存的配对码正确");
  assert(savedAfterAdd.devices[0].deviceName === "Persist TV", "保存的设备名正确");
  console1.close();
  await stopProcess(server);

  console.log("\n[3/7] 重启中枢，验证自动加载与重连 ...");
  server = startServer("server-2", HTTP_PORT + 1, dataRoot, mediaDir, configDir);
  await waitForHttp(`http://127.0.0.1:${HTTP_PORT + 1}/`);
  const console2 = await ConsoleClient.connect(`ws://127.0.0.1:${HTTP_PORT + 1}/console?token=${CONSOLE_TOKEN}`);
  const restored = await console2.waitFor((msg) => msg.type === "devices" && deviceList(msg).length === 1, 5000, "恢复设备列表");
  const restoredDevice = deviceList(restored)[0];
  assert(restoredDevice.id === firstDevice.id, "重启后设备 id 保持不变");
  assert(restoredDevice.address === `ws://127.0.0.1:${TV_PORT}`, "重启后设备地址保持不变");
  assert(restoredDevice.deviceName === "Persist TV", "重启后设备名保持不变");
  const online = await console2.waitFor((msg) => msg.type === "devices" && deviceList(msg).some((item) => item.id === firstDevice.id && item.online), 15000, "重启后自动重连");
  assert(deviceList(online)[0].online === true, "重启后无需重新配对，自动恢复在线");

  console.log("\n[4/7] 电视端换码后只输入新配对码重新配对 ...");
  const NEW_TOKEN = "778899";
  await stopProcess(fakeTv);
  fakeTv = startProcess("fake-tv-new-code", ["scripts/fake-tv.mjs"], {
    cwd: SERVER_DIR,
    env: { ...process.env, FAKE_TV_PORT: String(TV_PORT), FAKE_TV_TOKEN: NEW_TOKEN, FAKE_TV_NAME: "Persist TV", FAKE_TV_SKIP_PROBE: "1" }
  });
  await fakeTv.waitFor(/LISTENING/, 10000, "fake-tv 换码后监听");
  const invalid = await console2.waitFor(
    (msg) => msg.type === "devices" && deviceList(msg).some((item) => item.id === firstDevice.id && item.pairingInvalid === true),
    15000,
    "旧配对码失效状态"
  );
  const invalidDevice = deviceList(invalid).find((item) => item.id === firstDevice.id);
  assert(invalidDevice.pairingInvalid === true, "旧配对码失效时设备标记 pairingInvalid");
  assert(invalidDevice.online === false, "旧配对码失效时设备离线");

  // 清空已收消息，避免 waitFor 命中换码前的旧在线状态。
  console2.messages.length = 0;
  console2.send({ type: "updateDeviceToken", id: firstDevice.id, token: NEW_TOKEN });
  const repaired = await console2.waitFor(
    (msg) => msg.type === "devices" && deviceList(msg).some((item) => item.id === firstDevice.id && item.online),
    15000,
    "新配对码重新上线"
  );
  const repairedDevice = deviceList(repaired).find((item) => item.id === firstDevice.id);
  assert(repairedDevice.id === firstDevice.id, "重新配对后设备 id 保持不变");
  assert(repairedDevice.online === true, "只输入新配对码后设备恢复在线");
  assert(repairedDevice.pairingInvalid !== true, "重新配对后清除配对失效标记");
  const savedAfterRepair = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
  assert(savedAfterRepair.devices.length === 1, "重新配对不会新增重复设备记录");
  assert(savedAfterRepair.devices[0].token === NEW_TOKEN, "devices.json 已更新为新配对码");

  console.log("\n[5/7] 删除设备，验证记录同步清理 ...");
  console2.send({ type: "removeDevice", id: firstDevice.id });
  await console2.waitFor((msg) => msg.type === "devices" && deviceList(msg).length === 0, 5000, "删除设备");
  const savedAfterRemove = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
  assert(savedAfterRemove.devices.length === 0, "删除后 devices.json 不再保留该设备");
  console2.close();

  console.log("\n[6/7] 再次重启，确认删除不会被恢复 ...");
  await stopProcess(server);
  server = startServer("server-3", HTTP_PORT + 2, dataRoot, mediaDir, configDir);
  await waitForHttp(`http://127.0.0.1:${HTTP_PORT + 2}/`);
  const console3 = await ConsoleClient.connect(`ws://127.0.0.1:${HTTP_PORT + 2}/console?token=${CONSOLE_TOKEN}`);
  const empty = await console3.waitFor((msg) => msg.type === "devices", 5000, "删除后的设备列表");
  assert(deviceList(empty).length === 0, "删除设备后重启仍为空列表");
  console3.close();

  console.log("\n[7/7] 清理 ...");
  await stopProcess(server);
  await stopProcess(fakeTv);
  console.log("\n✅ E2E-DEVICE-PERSISTENCE 全部通过");
  console.log("临时目录:", tempDir);
}

main().catch(async (error) => {
  console.error("\n❌ E2E-DEVICE-PERSISTENCE 失败:", error);
  cleanup();
  process.exit(1);
});
