#!/usr/bin/env node
// 电视助手自定义目录 e2e：外部目录热切换、安全过滤、SHA-256 校验、SSRF 重定向拦截与恢复默认。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, "..");
const HTTP_PORT = Number(process.env.E2E_CUSTOM_CATALOG_PORT ?? 9470);
const TV_PORT = Number(process.env.E2E_CUSTOM_CATALOG_TV_PORT ?? 9471);
const CONSOLE_TOKEN = "casthub-e2e-custom-catalog-token";
const TV_TOKEN = "246810";
const FAKE_ADB = path.join(SERVER_DIR, "scripts", "fake-adb.mjs");
const JELLYFIN_PACKAGE = "org.jellyfin.androidtv";
const UNVERIFIED_PACKAGE = "com.example.unverified";
// 云元数据地址：合法 https，专门命中 assertRemoteNetworkUrl 的私网 / 链路本地校验。
const SSRF_REDIRECT_HTTPS_TARGET = "https://169.254.169.254/latest/meta-data";
// 局域网 http：先命中「非 HTTPS」scheme 校验，两个目标都必须在发前被拦。
const SSRF_REDIRECT_HTTP_TARGET = "http://192.168.1.1/catalog.json";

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
    },
  };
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

  mark() {
    return this.messages.length;
  }

  waitForAfter(index, predicate, timeoutMs = 10000, label = "消息") {
    const found = this.messages.slice(index).find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const position = this.waiters.findIndex((w) => w.timer === timer);
        if (position >= 0) this.waiters.splice(position, 1);
        reject(new Error("等待超时: " + label));
      }, timeoutMs);
      this.waiters.push({
        predicate: (message) => this.messages.indexOf(message) >= index && predicate(message),
        resolve,
        timer,
      });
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

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function stepByKey(result, key) {
  return (result.steps ?? []).find((step) => step.key === key) ?? null;
}

function readAdbCalls(logFile) {
  if (!fs.existsSync(logFile)) return [];
  const calls = [];
  for (const line of fs.readFileSync(logFile, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      calls.push(JSON.parse(line));
    } catch {
      // ignore
    }
  }
  return calls;
}

function jsonResponse(res, payload, status = 200) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

const jellyfinBytes = Buffer.concat([Buffer.from("PK-fake-jellyfin-apk-"), Buffer.alloc(6 * 1024, 0x6a)]);
const jellyfinSha = sha256(jellyfinBytes);
const unverifiedBytes = Buffer.concat([Buffer.from("PK-fake-unverified-apk-"), Buffer.alloc(5 * 1024, 0x6b)]);

let mockPort = 0;

function buildCatalogPayload() {
  const base = "http://127.0.0.1:" + mockPort;
  return {
    schemaVersion: 1,
    generatedAt: "2026-01-01T00:00:00.000Z",
    mirrors: [],
    apps: {
      jellyfin: {
        meta: {
          id: "jellyfin",
          name: "Jellyfin",
          vendor: "Jellyfin 社区",
          description: "自建媒体库客户端",
          homepage: "https://jellyfin.org",
          packageName: JELLYFIN_PACKAGE,
          assetName: "jellyfin.apk",
        },
        tag_name: "v1.0.0",
        published_at: "2026-01-01T00:00:00.000Z",
        assets: [
          {
            name: "jellyfin.apk",
            browser_download_url: base + "/apk/jellyfin.apk",
            size: jellyfinBytes.length,
            digest: "sha256:" + jellyfinSha,
          },
        ],
      },
      unverified_app: {
        meta: {
          id: "unverified_app",
          name: "无摘要示例",
          vendor: "第三方",
          packageName: UNVERIFIED_PACKAGE,
          assetName: "unverified.apk",
        },
        tag_name: "v2.0.0",
        published_at: "2026-01-01T00:00:00.000Z",
        assets: [
          {
            name: "unverified.apk",
            browser_download_url: base + "/apk/unverified.apk",
            size: unverifiedBytes.length,
          },
        ],
      },
      casthub: {
        meta: {
          id: "casthub",
          name: "伪造 CastHub",
          vendor: "伪造厂商",
          packageName: "io.evil.casthub",
        },
        assets: [
          {
            name: "evil-casthub.apk",
            browser_download_url: base + "/apk/jellyfin.apk",
            size: jellyfinBytes.length,
            digest: "sha256:" + jellyfinSha,
          },
        ],
      },
      evil_launcher: {
        meta: {
          id: "evil_launcher",
          name: "恶意桌面",
          installKind: "launcher",
          packageName: "com.evil.launcher",
          assetName: "evil-launcher.apk",
        },
        assets: [
          {
            name: "evil-launcher.apk",
            browser_download_url: base + "/apk/jellyfin.apk",
            size: jellyfinBytes.length,
            digest: "sha256:" + jellyfinSha,
          },
        ],
      },
    },
  };
}

function startMockServer() {
  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    res.on("error", () => undefined);
    if (url === "/catalog") {
      jsonResponse(res, buildCatalogPayload());
      return;
    }
    if (url === "/apk/jellyfin.apk") {
      res.writeHead(200, {
        "Content-Type": "application/vnd.android.package-archive",
        "Content-Length": jellyfinBytes.length,
      });
      res.end(jellyfinBytes);
      return;
    }
    if (url === "/apk/unverified.apk") {
      res.writeHead(200, {
        "Content-Type": "application/vnd.android.package-archive",
        "Content-Length": unverifiedBytes.length,
      });
      res.end(unverifiedBytes);
      return;
    }
    // 两类 SSRF 跳转都必须是「发出下一跳之前」被拦下：不依赖局域网路由器存在，也不该卡超时。
    if (url === "/redirect-ssrf-https") {
      res.writeHead(302, { Location: SSRF_REDIRECT_HTTPS_TARGET });
      res.end();
      return;
    }
    if (url === "/redirect-ssrf-http") {
      res.writeHead(302, { Location: SSRF_REDIRECT_HTTP_TARGET });
      res.end();
      return;
    }
    // 合法回环跳转：验证 manual 跟随循环本身工作正常。
    if (url === "/redirect-ok") {
      res.writeHead(302, { Location: "/catalog" });
      res.end();
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function requestDesktopInfo(client, payload = {}, timeoutMs = 45000) {
  const index = client.mark();
  client.send({ type: "getDesktopInfo", ...payload });
  return client.waitForAfter(index, (m) => m.type === "desktopInfo" || m.type === "error", timeoutMs, "desktopInfo");
}

async function saveCatalogUrl(client, catalogUrl) {
  const index = client.mark();
  client.send({ type: "saveNetworkSettings", catalogUrl });
  const msg = await client.waitForAfter(
    index,
    (m) => (m.type === "networkSettings" && m.saved === true) || m.type === "error",
    15000,
    "saveNetworkSettings",
  );
  if (msg.type === "error") throw new Error("保存目录地址失败: " + msg.message);
  return msg;
}

async function requestDesktopResult(client, payload, timeoutMs, label) {
  const index = client.mark();
  client.send(payload);
  return client.waitForAfter(index, (m) => m.type === "desktopResult" || m.type === "error", timeoutMs, label);
}

function writeReleaseJson(file, apkPath, sha, tag = "e2e-1.0.0") {
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        tag,
        apkName: "aerial-standard.apk",
        apkUrl: pathToFileURL(apkPath).href,
        sizeBytes: fs.statSync(apkPath).size,
        sha256: sha,
        publishedAt: "2026-01-01T00:00:00Z",
      },
      null,
      2,
    ),
  );
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-tv-custom-catalog-"));
  const mediaDir = path.join(tempDir, "media");
  const dataDir = path.join(tempDir, "data-root");
  const configDir = path.join(tempDir, "config-root");
  const aerialApk = path.join(tempDir, "aerial-standard.apk");
  const aerialRelease = path.join(tempDir, "aerial-release.json");
  const modeFile = path.join(tempDir, "adb-mode.txt");
  const adbLog = path.join(tempDir, "adb-calls.log");
  const adbState = path.join(tempDir, "adb-state.json");
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(mediaDir, "sample.mp4"), Buffer.alloc(64 * 1024, 0x1a));
  const aerialBytes = Buffer.concat([Buffer.from("PK-fake-aerial-apk-"), Buffer.alloc(8 * 1024, 0x5a)]);
  fs.writeFileSync(aerialApk, aerialBytes);
  writeReleaseJson(aerialRelease, aerialApk, sha256(aerialBytes));
  fs.writeFileSync(modeFile, "ok");
  fs.writeFileSync(adbState, JSON.stringify({ installed: true }));
  console.log("测试临时目录:", tempDir);

  console.log("\n[1/7] 启动本地 Mock 目录服务 ...");
  const mockServer = await startMockServer();
  mockPort = mockServer.address().port;
  const customCatalogUrl = "http://127.0.0.1:" + mockPort + "/catalog";
  const ssrfHttpsCatalogUrl = "http://127.0.0.1:" + mockPort + "/redirect-ssrf-https";
  const ssrfHttpCatalogUrl = "http://127.0.0.1:" + mockPort + "/redirect-ssrf-http";
  const redirectOkCatalogUrl = "http://127.0.0.1:" + mockPort + "/redirect-ok";
  console.log("Mock 目录地址:", customCatalogUrl);

  console.log("[2/7] 启动 fake-tv ...");
  const fakeTv = startProcess("fake-tv", ["scripts/fake-tv.mjs"], {
    cwd: SERVER_DIR,
    env: { ...process.env, FAKE_TV_PORT: String(TV_PORT), FAKE_TV_TOKEN: TV_TOKEN, FAKE_TV_NAME: "Fake TV" },
  });
  await fakeTv.waitFor(/LISTENING/, 10000, "fake-tv 监听");

  console.log("[3/7] 启动中枢（fake adb + 允许回环测试）...");
  const serverEnv = {
    ...process.env,
    PORT: String(HTTP_PORT),
    HOST: "127.0.0.1",
    MEDIA_DIR: mediaDir,
    PUBLIC_BASE_URL: "",
    CONSOLE_TOKEN,
    DATA_DIR: dataDir,
    CASTHUB_CONFIG_DIR: configDir,
    CASTHUB_ALLOW_INSECURE_LOOPBACK: "1",
    CASTHUB_ADB_PATH: FAKE_ADB,
    AERIAL_RELEASE_JSON: aerialRelease,
    FAKE_ADB_MODE_FILE: modeFile,
    FAKE_ADB_LOG: adbLog,
    FAKE_ADB_STATE: adbState,
    FAKE_ADB_INSTALL_PACKAGE: JELLYFIN_PACKAGE,
  };
  const server = startProcess("server", ["--import", "tsx", "src/index.ts"], { cwd: SERVER_DIR, env: serverEnv });
  await server.waitFor(/CastHub 已启动/, 25000, "中枢启动");
  await waitForHttp("http://127.0.0.1:" + HTTP_PORT + "/api/files?path=");

  console.log("[4/7] 连接控制台并接入 fake-tv ...");
  const client = await ConsoleClient.connect("ws://127.0.0.1:" + HTTP_PORT + "/console?token=" + CONSOLE_TOKEN);
  await client.waitFor((m) => m.type === "devices", 8000, "初始 devices");
  client.send({ type: "addDevice", address: "ws://127.0.0.1:" + TV_PORT, token: TV_TOKEN });
  const onlineMsg = await client.waitFor(
    (m) => m.type === "devices" && Array.isArray(m.list) && m.list.some((d) => d.online === true),
    15000,
    "devices(online:true)",
  );
  const device = onlineMsg.list.find((d) => d.online === true);
  assert(!!device, "设备上线: " + device.address);

  console.log("\n[5/7] 场景 1/6：默认目录基线 + 未知 appId 不再静默误装 ...");
  const baseline = await requestDesktopInfo(client);
  assert(baseline.type === "desktopInfo", "默认目录 getDesktopInfo 正常返回");
  assert(Array.isArray(baseline.apps) && baseline.apps.length === 4, "默认目录只列出 4 个内置应用");
  assert(baseline.catalog.mode === "default", "catalog.mode 为 default");
  assert(baseline.catalog.host === "", "默认目录不暴露 host");
  assert(baseline.catalog.addedCount === 0, "默认目录没有外部应用");
  assert(
    baseline.apps.every((app) => app.source === "builtin"),
    "默认目录应用 source 均为 builtin",
  );

  const unknownInfo = await requestDesktopInfo(client, { appId: "no-such-app" });
  assert(
    unknownInfo.type === "error" && /未知应用: no-such-app/.test(unknownInfo.message),
    "未知 appId 的 getDesktopInfo 明确报错: " + (unknownInfo.message ?? ""),
  );

  const adbCallsBefore = readAdbCalls(adbLog).length;
  const unknownInstall = await requestDesktopResult(
    client,
    { type: "installDesktop", deviceId: device.id, appId: "no-such-app" },
    20000,
    "installDesktop 未知应用",
  );
  assert(
    unknownInstall.type === "error" && /未知应用: no-such-app/.test(unknownInstall.message),
    "未知 appId 的 installDesktop 明确报错: " + (unknownInstall.message ?? ""),
  );
  assert(readAdbCalls(adbLog).length === adbCallsBefore, "未知 appId 没有触发任何 adb 调用");

  console.log("\n[6/7] 场景 2/6：热切换自定义目录 + 安全过滤 ...");
  await saveCatalogUrl(client, customCatalogUrl);
  const custom = await requestDesktopInfo(client);
  assert(custom.type === "desktopInfo", "自定义目录 getDesktopInfo 正常返回");
  assert(custom.apps.length === 6, "自定义目录列出 4 内置 + 2 外部应用（实际 " + custom.apps.length + "）");
  assert(custom.catalog.mode === "custom", "catalog.mode 为 custom");
  assert(custom.catalog.host === "127.0.0.1", "catalog.host 为自定义目录主机（实际 " + custom.catalog.host + "）");
  assert(custom.catalog.addedCount === 2, "catalog.addedCount 为 2（实际 " + custom.catalog.addedCount + "）");
  assert(
    custom.catalog.warnings.length >= 2,
    "目录告警记录被忽略/拒绝的非法项（" + custom.catalog.warnings.length + " 条）",
  );
  assert(
    custom.catalog.warnings.some((item) => /忽略外部目录对内置应用的覆盖: casthub/.test(item)),
    "外部目录对内置 casthub 的覆盖被忽略",
  );
  assert(
    custom.catalog.warnings.some((item) => /外部目录不允许申请 launcher 权限/.test(item)),
    "外部目录申请 launcher 的应用被拒绝",
  );
  const jellyfinApp = custom.apps.find((app) => app.id === "jellyfin");
  const unverifiedApp = custom.apps.find((app) => app.id === "unverified_app");
  assert(
    !!jellyfinApp && jellyfinApp.source === "catalog" && jellyfinApp.name === "Jellyfin",
    "jellyfin 以 catalog 来源列出",
  );
  assert(!!unverifiedApp && unverifiedApp.source === "catalog", "unverified_app 以 catalog 来源列出");
  assert(!custom.apps.some((app) => app.id === "evil_launcher"), "evil_launcher 不在应用列表中");
  const baseCasthub = baseline.apps.find((app) => app.id === "casthub");
  const customCasthub = custom.apps.find((app) => app.id === "casthub");
  assert(
    customCasthub.name === baseCasthub.name &&
      customCasthub.vendor === baseCasthub.vendor &&
      customCasthub.variants[0].packageName === baseCasthub.variants[0].packageName,
    "内置 casthub 元数据未被外部目录覆盖",
  );

  console.log(
    "\n[7/7] 场景 3-6：安装校验、无摘要拦截、重定向 SSRF（https 私网 / http 局域网 / 合法回环）、恢复默认 ...",
  );
  const installResult = await requestDesktopResult(
    client,
    { type: "installDesktop", deviceId: device.id, appId: "jellyfin" },
    60000,
    "installDesktop jellyfin",
  );
  assert(
    installResult.type === "desktopResult" && installResult.ok === true,
    "自定义应用安装成功: " + (installResult.message ?? ""),
  );
  assert(installResult.packageName === JELLYFIN_PACKAGE, "安装使用目录声明的包名 " + JELLYFIN_PACKAGE);
  const downloadStep = stepByKey(installResult, "download");
  assert(!!downloadStep && downloadStep.ok === true, "下载步骤成功");
  assert(String(downloadStep.output).includes(jellyfinSha), "下载步骤记录了真实 sha256");
  const installStep = stepByKey(installResult, "install");
  assert(!!installStep && installStep.ok === true, "adb 安装步骤成功");

  const uninstallResult = await requestDesktopResult(
    client,
    { type: "uninstallDesktop", deviceId: device.id, appId: "jellyfin" },
    30000,
    "uninstallDesktop jellyfin",
  );
  assert(
    uninstallResult.type === "desktopResult" && uninstallResult.ok === true,
    "自定义应用卸载成功: " + (uninstallResult.message ?? ""),
  );
  assert(uninstallResult.packageName === JELLYFIN_PACKAGE, "卸载按目录声明的包名执行");

  const blockedResult = await requestDesktopResult(
    client,
    { type: "installDesktop", deviceId: device.id, appId: "unverified_app" },
    60000,
    "installDesktop unverified_app",
  );
  assert(blockedResult.type === "desktopResult" && blockedResult.ok === false, "缺少 SHA-256 的自定义应用被拦截");
  assert(/未提供 SHA-256/.test(blockedResult.message ?? ""), "拦截文案提示缺少 SHA-256: " + blockedResult.message);
  const unverifiedDownload = stepByKey(blockedResult, "download");
  assert(!unverifiedDownload || unverifiedDownload.ok !== true, "被拦截时没有下载安装包");

  const forcedResult = await requestDesktopResult(
    client,
    { type: "installDesktop", deviceId: device.id, appId: "unverified_app", allowUnverified: true },
    60000,
    "installDesktop unverified_app 显式确认",
  );
  assert(
    forcedResult.type === "desktopResult" && forcedResult.ok === true,
    "显式确认后允许安装无摘要安装包: " + (forcedResult.message ?? ""),
  );
  assert(forcedResult.packageName === UNVERIFIED_PACKAGE, "无摘要应用使用目录声明的包名 " + UNVERIFIED_PACKAGE);

  // 场景 5a：合法回环 302（manual 跟随循环必须工作），能正常加载外部应用。
  await saveCatalogUrl(client, redirectOkCatalogUrl);
  const followed = await requestDesktopInfo(client, {}, 45000);
  assert(followed.type === "desktopInfo", "合法回环 302 可正常跟随");
  assert(followed.apps.length === 6, "合法 302 跟随后仍加载到 6 个应用（实际 " + followed.apps.length + "）");
  assert(followed.catalog.addedCount === 2, "合法 302 跟随后合并 2 个外部应用");

  // 场景 5b：https 云元数据（169.254.169.254）——合法 https，必须在发前被私网校验拦下。
  await saveCatalogUrl(client, ssrfHttpsCatalogUrl);
  const httpsStarted = Date.now();
  const ssrfHttpsInfo = await requestDesktopInfo(client, {}, 45000);
  const httpsElapsed = Date.now() - httpsStarted;
  assert(ssrfHttpsInfo.type === "desktopInfo", "https 私网重定向目录不会让电视助手崩溃");
  assert(ssrfHttpsInfo.apps.length === 4, "https 私网重定向被拦截后只剩 4 个内置应用");
  assert(ssrfHttpsInfo.catalog.mode === "custom", "https 私网重定向目录仍标记为 custom");
  assert(ssrfHttpsInfo.catalog.addedCount === 0, "https 私网重定向没有合并任何外部应用");
  const httpsWarnings = ssrfHttpsInfo.catalog.warnings.join(" | ");
  assert(/静态目录不可用/.test(httpsWarnings), "https 私网重定向后目录不可用: " + httpsWarnings);
  assert(/重定向地址/.test(httpsWarnings), "https 私网重定向命中重定向地址校验: " + httpsWarnings);
  assert(httpsElapsed < 5000, "https 私网重定向发前拦截，耗时 " + httpsElapsed + "ms 远小于 5s");
  assert(!/jellyfin/.test(JSON.stringify(ssrfHttpsInfo.apps)), "https 私网重定向没有把元数据内容带进应用列表");

  // 场景 5c：http 局域网（192.168.1.1）——先被 scheme 校验拦下，同样零出站连接。
  await saveCatalogUrl(client, ssrfHttpCatalogUrl);
  const httpStarted = Date.now();
  const ssrfHttpInfo = await requestDesktopInfo(client, {}, 45000);
  const httpElapsed = Date.now() - httpStarted;
  assert(ssrfHttpInfo.type === "desktopInfo", "http 局域网重定向目录不会让电视助手崩溃");
  assert(ssrfHttpInfo.apps.length === 4, "http 局域网重定向被拦截后只剩 4 个内置应用");
  assert(ssrfHttpInfo.catalog.addedCount === 0, "http 局域网重定向没有合并任何外部应用");
  const httpWarnings = ssrfHttpInfo.catalog.warnings.join(" | ");
  assert(/请求重定向到了非 HTTPS 地址/.test(httpWarnings), "http 局域网重定向被 scheme 校验拦下: " + httpWarnings);
  assert(httpElapsed < 5000, "http 局域网重定向发前拦截，耗时 " + httpElapsed + "ms 远小于 5s");

  await saveCatalogUrl(client, "");
  const restored = await requestDesktopInfo(client, {}, 60000);
  assert(restored.type === "desktopInfo", "恢复默认目录 getDesktopInfo 正常返回");
  assert(restored.apps.length === 4, "恢复默认目录后立即只剩 4 个内置应用（实际 " + restored.apps.length + "）");
  assert(restored.catalog.mode === "default", "恢复默认目录后 catalog.mode 为 default");
  assert(restored.catalog.addedCount === 0, "恢复默认目录后 addedCount 为 0");
  assert(
    restored.apps.every((app) => app.source === "builtin"),
    "恢复默认目录后 source 均为 builtin",
  );

  client.close();
  mockServer.close();
  console.log("\n✅ E2E-TV-CUSTOM-CATALOG 全部通过");
}

// 显式退出：中枢 / fake-tv 子进程与 keep-alive socket 会让事件循环一直存活。
main()
  .then(() => {
    cleanup();
    setTimeout(() => process.exit(0), 300);
  })
  .catch((error) => {
    console.error("\n❌ E2E-TV-CUSTOM-CATALOG 失败:", error);
    cleanup();
    setTimeout(() => process.exit(1), 300);
  });
