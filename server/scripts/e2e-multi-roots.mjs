#!/usr/bin/env node
// CastHub 多 MEDIA_DIR 根目录端到端测试：离线容错、跨根浏览/搜索、同名外挂字幕隔离、
// 跨根队列连播、历史记录反算、签名篡改与跨根逃逸拦截，以及 MEDIA_DIRS 环境变量启动。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { deriveRootId } from "../src/media-roots.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, "..");
const HTTP_PORT = Number(process.env.E2E_MULTI_ROOTS_PORT ?? 9475);
const TV_PORT = Number(process.env.E2E_MULTI_ROOTS_TV_PORT ?? 9476);
const SECOND_PORT = Number(process.env.E2E_MULTI_ROOTS_SECOND_PORT ?? 9477);
const CONSOLE_TOKEN = "multi-roots-e2e-console-token";
const TV_TOKEN = "975310";
const DURATION_MS = 1500;
const AUTO_NEXT_DELAY_MS = 250;
const FAKE_TV_NAME = "Fake Multi Roots TV";
const MOVIES_SUB_MARKER = "MOVIES_SUB_MARKER";
const ANIME_SUB_MARKER = "ANIME_SUB_MARKER";
const VIDEO_BYTES = 256 * 1024;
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

function startHub(port, extraEnv) {
  return startProcess("server", ["--import", "tsx", "src/index.ts"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      MEDIA_DIR: "",
      MEDIA_DIRS: "",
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

async function httpGet(port, pathname, withToken = true) {
  const headers = withToken ? { "x-casthub-token": CONSOLE_TOKEN } : {};
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { headers });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

function waitQueue(client, deviceId, predicate, timeoutMs, label) {
  return client.waitFor((m) => m.type === "queue" && m.deviceId === deviceId && predicate(m.queue), timeoutMs, label);
}

function waitTvStatus(client, deviceId, predicate, timeoutMs, label) {
  return client.waitFor((m) => m.type === "tvStatus" && m.deviceId === deviceId && predicate(m), timeoutMs, label);
}

function tailAfter(line, marker) {
  const index = line.indexOf(marker);
  return index < 0 ? "" : line.slice(index + marker.length).trim();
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

function srtText(marker) {
  return `1\n00:00:00,000 --> 00:00:02,000\n${marker}\n`;
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-e2e-multi-roots-"));
  const dirA = path.join(tempDir, "movies");
  const dirB = path.join(tempDir, "anime");
  const missingDirC = path.join(tempDir, "usb-offline");
  const dataDir = path.join(tempDir, "data-root");
  const configDir = path.join(tempDir, "cfg");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(path.join(dirA, "sub"), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const video = Buffer.alloc(VIDEO_BYTES, 0x2a);
  for (const name of ["shared.mp4", "a.mp4"]) fs.writeFileSync(path.join(dirA, name), video);
  fs.writeFileSync(path.join(dirA, "sub", "nested.mp4"), video);
  fs.writeFileSync(path.join(dirA, "shared.srt"), srtText(MOVIES_SUB_MARKER), "utf8");
  for (const name of ["shared.mp4", "b.mp4"]) fs.writeFileSync(path.join(dirB, name), video);
  fs.writeFileSync(path.join(dirB, "shared.srt"), srtText(ANIME_SUB_MARKER), "utf8");
  const escapeDir = path.join(dirA, "escape_dir");
  fs.symlinkSync(dirB, escapeDir, process.platform === "win32" ? "junction" : "dir");
  assert(fs.lstatSync(escapeDir).isSymbolicLink(), "跨根链接创建成功: escape_dir -> 番剧盘");

  const configPath = path.join(configDir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        mediaDirs: [
          { id: "movies", name: "电影盘", path: dirA },
          { id: "anime", name: "番剧盘", path: dirB },
          { id: "usb", name: "离线移动盘", path: missingDirC },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  console.log("测试临时目录:", tempDir);
  console.log("config.json:", configPath);

  console.log("[准备] 启动 fake-tv 与中枢（config.json 三根，其中 usb 离线）...");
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
  const server = startHub(HTTP_PORT, { CASTHUB_CONFIG_DIR: configDir, DATA_DIR: dataDir });
  await server.waitFor(/CastHub 已启动/, 25000, "中枢启动");
  await waitForHttp(`http://127.0.0.1:${HTTP_PORT}/api/files?path=`);
  const client = await ConsoleClient.connect(`ws://127.0.0.1:${HTTP_PORT}/console?token=${CONSOLE_TOKEN}`);
  await client.waitFor((m) => m.type === "devices", 5000, "初始 devices");
  const tv = await addDevice(client, `ws://127.0.0.1:${TV_PORT}`, FAKE_TV_NAME);

  console.log("[1/8] 离线盘容错与 /api/media-roots ...");
  assert(!fs.existsSync(missingDirC), "启动前离线根目录不存在");
  assert(
    server.lines.some((line) => line.includes("媒体根目录:") && line.includes("离线 1 个")),
    "启动日志报告 2 个在线根与 1 个离线根",
  );
  const rootsRes = await httpGet(HTTP_PORT, "/api/media-roots");
  assert(rootsRes.status === 200, `/api/media-roots 返回 200（实际 ${rootsRes.status}）`);
  const rootsBody = rootsRes.json;
  assert(rootsBody.isMultiRoot === true, "isMultiRoot === true");
  assert(Array.isArray(rootsBody.roots) && rootsBody.roots.length === 2, "在线根目录 2 个");
  assert(
    rootsBody.roots
      .map((r) => r.id)
      .sort()
      .join(",") === "anime,movies",
    "在线根 id 为 movies/anime",
  );
  assert(
    rootsBody.roots.every((r) => r.virtualPath === `~${r.id}`),
    "在线根 virtualPath 均带 ~ 前缀",
  );
  assert(Array.isArray(rootsBody.offlineRoots) && rootsBody.offlineRoots.length === 1, "离线根目录 1 个");
  assert(rootsBody.offlineRoots[0].id === "usb", "离线根 id 为 usb");
  assert(rootsBody.offlineRoots[0].path === missingDirC, "离线根 path 为配置中的缺失目录");
  assert(typeof rootsBody.offlineRoots[0].reason === "string", `离线根带离线原因: ${rootsBody.offlineRoots[0].reason}`);
  assert(!fs.existsSync(missingDirC), "中枢启动后仍未自动创建离线根目录");

  console.log("[2/8] 多根顶层与子目录浏览 ...");
  const topRes = await httpGet(HTTP_PORT, "/api/files?path=");
  assert(topRes.status === 200, `GET /api/files?path= 返回 200（实际 ${topRes.status}）`);
  assert(topRes.json.isMultiRoot === true, "顶层响应 isMultiRoot === true");
  const topDirs = topRes.json.entries.filter((entry) => entry.isDir);
  assert(topDirs.length === 2, `顶层列出 2 个根目录（实际 ${topDirs.length}）`);
  assert(
    topDirs.some((entry) => entry.name === "电影盘" && entry.path === "~movies"),
    "顶层含 电影盘 -> ~movies",
  );
  assert(
    topDirs.some((entry) => entry.name === "番剧盘" && entry.path === "~anime"),
    "顶层含 番剧盘 -> ~anime",
  );

  const moviesRes = await httpGet(HTTP_PORT, `/api/files?path=${encodeURIComponent("~movies")}`);
  assert(moviesRes.status === 200, "GET /api/files?path=~movies 返回 200");
  const moviePaths = moviesRes.json.entries.map((entry) => entry.path);
  assert(
    moviePaths.length > 0 && moviePaths.every((p) => p.startsWith("~movies/")),
    "根 A 条目 path 均带 ~movies/ 前缀",
  );
  for (const expected of ["~movies/shared.mp4", "~movies/shared.srt", "~movies/a.mp4", "~movies/sub"]) {
    assert(moviePaths.includes(expected), `根 A 列出 ${expected}`);
  }
  assert(!moviePaths.some((p) => p.includes("escape_dir")), "跨根链接 escape_dir 不出现在列表中");

  const animeRes = await httpGet(HTTP_PORT, `/api/files?path=${encodeURIComponent("~anime")}`);
  const animePaths = animeRes.json.entries.map((entry) => entry.path);
  assert(animePaths.length > 0 && animePaths.every((p) => p.startsWith("~anime/")), "根 B 条目 path 均带 ~anime/ 前缀");
  for (const expected of ["~anime/shared.mp4", "~anime/shared.srt", "~anime/b.mp4"]) {
    assert(animePaths.includes(expected), `根 B 列出 ${expected}`);
  }

  const nestedRes = await httpGet(HTTP_PORT, `/api/files?path=${encodeURIComponent("~movies/sub")}`);
  assert(
    nestedRes.json.entries.map((entry) => entry.path).includes("~movies/sub/nested.mp4"),
    "子目录浏览返回 ~movies/sub/nested.mp4",
  );

  console.log("[3/8] 跨根有界搜索 ...");
  const searchAll = await httpGet(HTTP_PORT, "/api/files?path=&q=shared");
  const searchAllPaths = searchAll.json.entries.map((entry) => entry.path);
  assert(searchAllPaths.includes("~movies/shared.mp4"), "顶层跨根搜索命中 ~movies/shared.mp4");
  assert(searchAllPaths.includes("~anime/shared.mp4"), "顶层跨根搜索命中 ~anime/shared.mp4");
  const searchMovies = await httpGet(HTTP_PORT, `/api/files?path=${encodeURIComponent("~movies")}&q=shared`);
  const searchMoviesPaths = searchMovies.json.entries.map((entry) => entry.path);
  assert(searchMoviesPaths.includes("~movies/shared.mp4"), "根内搜索命中 ~movies/shared.mp4");
  assert(!searchMoviesPaths.some((p) => p.startsWith("~anime/")), "根内搜索不越界到 ~anime");

  console.log("[4/8] 同名外挂字幕隔离与真实播放 ...");
  client.send({ type: "getSubtitles", path: "~movies/shared.mp4" });
  const moviesSubs = await client.waitFor(
    (m) => m.type === "subtitles" && m.path === "~movies/shared.mp4",
    15000,
    "根 A 字幕列表",
  );
  const moviesExternal = moviesSubs.list.tracks.find((track) => track.source === "external");
  assert(!!moviesExternal, `根 A 视频识别到外挂字幕轨: ${moviesExternal ? moviesExternal.label : "-"}`);
  client.send({ type: "getSubtitles", path: "~anime/shared.mp4" });
  const animeSubs = await client.waitFor(
    (m) => m.type === "subtitles" && m.path === "~anime/shared.mp4",
    15000,
    "根 B 字幕列表",
  );
  const animeExternal = animeSubs.list.tracks.find((track) => track.source === "external");
  assert(!!animeExternal, `根 B 视频识别到外挂字幕轨: ${animeExternal ? animeExternal.label : "-"}`);
  assert(moviesExternal.id !== animeExternal.id, "同名视频在不同根下的外挂字幕 trackId 不同");
  assert(animeExternal.supports.app === true, "根 B 外挂字幕支持 APP 投屏");

  fakeTv.lines.length = 0;
  client.messages.length = 0;
  client.send({
    type: "cast",
    deviceId: tv.id,
    path: "~anime/shared.mp4",
    subtitleMode: "auto",
    subtitleTrack: animeExternal.id,
  });
  await waitTvStatus(client, tv.id, (m) => m.state === "playing", 20000, "根 B 视频开始播放");
  const playUrlLine = await fakeTv.waitFor(/PLAY_URL /, 10000, "PLAY_URL");
  const mediaUrl = tailAfter(playUrlLine, "PLAY_URL ");
  assert(mediaUrl.includes("~anime/shared.mp4"), "播放 URL 指向 ~anime/shared.mp4");
  const mediaRes = await fetch(mediaUrl);
  assert(mediaRes.status === 200, `媒体 URL 返回 200（实际 ${mediaRes.status}）`);
  const mediaBytes = (await mediaRes.arrayBuffer()).byteLength;
  assert(mediaBytes === VIDEO_BYTES, `媒体正文大小与源文件一致（实际 ${mediaBytes}）`);
  const subtitleLine = await fakeTv.waitFor(/PLAY_SUBTITLE /, 10000, "PLAY_SUBTITLE");
  const subtitlePayload = JSON.parse(tailAfter(subtitleLine, "PLAY_SUBTITLE "));
  assert(subtitlePayload && subtitlePayload.source === "external", "下发字幕轨来源为 external");
  assert(
    typeof subtitlePayload.url === "string" && subtitlePayload.url.includes("/api/subtitle?"),
    "外挂字幕 URL 走 /api/subtitle 签名地址",
  );
  const subtitleRes = await fetch(subtitlePayload.url);
  assert(subtitleRes.status === 200, `字幕 URL 返回 200（实际 ${subtitleRes.status}）`);
  const subtitleText = await subtitleRes.text();
  assert(subtitleText.includes(ANIME_SUB_MARKER), "字幕正文来自根 B（含 ANIME_SUB_MARKER）");
  assert(!subtitleText.includes(MOVIES_SUB_MARKER), "字幕正文不含根 A 的 MOVIES_SUB_MARKER");

  console.log("[5/8] 跨根播放队列自动连播 ...");
  fakeTv.lines.length = 0;
  client.messages.length = 0;
  client.send({ type: "queueAdd", deviceId: tv.id, path: "~movies/a.mp4", subtitleMode: "off" });
  await waitQueue(client, tv.id, (q) => q.items.length === 1 && q.currentIndex === 0, 10000, "根 A 视频入队");
  await waitTvStatus(client, tv.id, (m) => m.state === "playing", 20000, "队列第一集播放");
  client.send({ type: "queueAdd", deviceId: tv.id, path: "~anime/b.mp4", subtitleMode: "off" });
  await waitQueue(client, tv.id, (q) => q.items.length === 2, 10000, "根 B 视频入队");
  const completed = await waitQueue(
    client,
    tv.id,
    (q) => q.state === "completed" && q.currentIndex === 1,
    30000,
    "跨根队列自动连播到 completed",
  );
  assert(completed.queue.items.length === 2, "completed 后仍保留 2 项");
  await waitUnitCount(fakeTv.lines, "PLAY_RECEIVED ", 2, 15000);
  const playedUrls = fakeTv.lines
    .filter((line) => line.includes("PLAY_RECEIVED "))
    .map((line) => tailAfter(line, "PLAY_RECEIVED ").split(" ").slice(1).join(" "));
  assert(playedUrls.length === 2, `两集各下发一次 play（实际 ${playedUrls.length} 次）`);
  assert(playedUrls[0].includes("~movies/a.mp4"), "第一集来自根 A");
  assert(playedUrls[1].includes("~anime/b.mp4"), "第二集来自根 B（跨根自动连播）");

  console.log("[6/8] 历史记录多根反算 ...");
  // 等服务端把根 B 的完成记录真正写库后再查询：getHistory 的回复可能晚于上一集的 history 广播，
  // 因此清空历史消息缓存并用轮询等待「新到的 history」同时包含两根路径，避免命中旧广播。
  const waitHistory = async (timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      client.messages.length = 0;
      client.send({ type: "getHistory" });
      try {
        const msg = await client.waitFor((m) => m.type === "history", 3000, "历史记录");
        const paths = msg.list.map((entry) => entry.relPath).filter((value) => typeof value === "string");
        if (paths.includes("~movies/a.mp4") && paths.includes("~anime/b.mp4")) return paths;
      } catch {
        // 继续重试
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error("等待两根历史记录超时");
  };
  const relPaths = await waitHistory();
  assert(relPaths.includes("~movies/a.mp4"), "历史记录含 ~movies/a.mp4");
  assert(relPaths.includes("~anime/b.mp4"), "历史记录含 ~anime/b.mp4");
  assert(
    relPaths.some((p) => p.startsWith("~movies/")),
    "历史记录存在 ~movies/ 前缀条目",
  );
  assert(
    relPaths.some((p) => p.startsWith("~anime/")),
    "历史记录存在 ~anime/ 前缀条目",
  );
  assert(
    relPaths.every((p) => p.startsWith("~movies/") || p.startsWith("~anime/")),
    "历史记录 relPath 全部按各自根反算",
  );

  console.log("[7/8] 安全防线：签名篡改、状态码与跨根逃逸 ...");
  const moviesUrlLine = fakeTv.lines.find((line) => line.includes("PLAY_RECEIVED ") && line.includes("~movies/a.mp4"));
  assert(!!moviesUrlLine, "取到 ~movies/a.mp4 的已签名播放 URL");
  const signedUrl = new URL(tailAfter(moviesUrlLine, "PLAY_RECEIVED ").split(" ").slice(1).join(" "));
  const expires = signedUrl.searchParams.get("expires");
  const sig = signedUrl.searchParams.get("sig");
  assert(!!expires && !!sig, "播放 URL 携带 expires 与 sig");
  const tamperedUrl = `http://127.0.0.1:${HTTP_PORT}/media/~anime/a.mp4?expires=${expires}&sig=${encodeURIComponent(sig)}`;
  const tamperedRes = await fetch(tamperedUrl);
  assert(tamperedRes.status === 401, `根 A 签名换到根 B 路径被拒（401，实际 ${tamperedRes.status}）`);

  const ghostRes = await httpGet(HTTP_PORT, `/api/files?path=${encodeURIComponent("~ghost")}`);
  assert(ghostRes.status === 403, `不存在的根 ~ghost 返回 403（实际 ${ghostRes.status}）`);
  const missingRes = await httpGet(HTTP_PORT, `/api/files?path=${encodeURIComponent("~movies/not-exist")}`);
  assert(missingRes.status === 404, `根内不存在路径返回 404（实际 ${missingRes.status}）`);
  const escapeListRes = await httpGet(HTTP_PORT, `/api/files?path=${encodeURIComponent("~movies/escape_dir")}`);
  assert(escapeListRes.status === 403, `跨根链接目录返回 403（实际 ${escapeListRes.status}）`);

  const escapeMediaRes = await fetch(`http://127.0.0.1:${HTTP_PORT}/media/~movies/escape_dir/b.mp4`, {
    headers: { "x-casthub-token": CONSOLE_TOKEN },
  });
  console.log("  跨根链接媒体请求状态码:", escapeMediaRes.status);
  assert(
    escapeMediaRes.status === 403 || escapeMediaRes.status === 404,
    `跨根链接文件 /media 被拒（403/404，实际 ${escapeMediaRes.status}）`,
  );
  assert(escapeMediaRes.status !== 200, "跨根链接文件未泄露内容");

  fakeTv.lines.length = 0;
  client.messages.length = 0;
  client.send({ type: "cast", deviceId: tv.id, path: "~movies/escape_dir/b.mp4", subtitleMode: "off" });
  const castError = await client.waitFor((m) => m.type === "error", 10000, "跨根投屏被拒");
  assert(castError.message === "路径非法", `跨根投屏返回 路径非法（实际 ${castError.message}）`);
  await sleep(800);
  assert(countLines(fakeTv.lines, "PLAY_RECEIVED ") === 0, "跨根投屏未向电视下发 play");

  console.log("[8/8] MEDIA_DIRS 环境变量多根启动 ...");
  const emptyConfigDir = path.join(tempDir, "cfg-empty");
  fs.mkdirSync(emptyConfigDir, { recursive: true });
  const second = startHub(SECOND_PORT, {
    CASTHUB_CONFIG_DIR: emptyConfigDir,
    DATA_DIR: path.join(tempDir, "data-second"),
    MEDIA_DIRS: JSON.stringify([dirA, dirB]),
  });
  await second.waitFor(/CastHub 已启动/, 25000, "第二中枢启动");
  await waitForHttp(`http://127.0.0.1:${SECOND_PORT}/api/media-roots`);
  const secondRoots = await httpGet(SECOND_PORT, "/api/media-roots");
  assert(secondRoots.status === 200, "第二中枢 /api/media-roots 返回 200");
  assert(secondRoots.json.isMultiRoot === true, "MEDIA_DIRS 启动后 isMultiRoot === true");
  assert(secondRoots.json.roots.length === 2, "MEDIA_DIRS 启动后在线根 2 个");
  assert(secondRoots.json.offlineRoots.length === 0, "MEDIA_DIRS 启动无离线根");
  const expectedIds = [deriveRootId(dirA), deriveRootId(dirB)].sort().join(",");
  assert(
    secondRoots.json.roots
      .map((root) => root.id)
      .sort()
      .join(",") === expectedIds,
    `根 ID 由路径确定性推导: ${expectedIds}`,
  );
  await stopHub(second);

  console.log("[收尾] 关闭控制台连接与中枢 ...");
  client.close();
  await stopHub(server);
  console.log("\n✅ E2E-MULTI-ROOTS 全部通过（8 个场景）");
}

main()
  .then(() => {
    cleanup();
    process.exit(0);
  })
  .catch((error) => {
    console.error("\n❌ E2E-MULTI-ROOTS 失败:", error?.stack ?? error);
    cleanup();
    process.exit(1);
  });
