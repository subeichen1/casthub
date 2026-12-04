#!/usr/bin/env node
// CastHub 投屏前字幕轨端到端测试：listSubtitleTracks / resolveSubtitleTrack / getSubtitles / APP play subtitle。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { HistoryRecorder } from "../src/history.ts";
import { listSubtitleTracks, resolveSubtitleTrack, subtitleLanguageLabel } from "../src/subtitle-tracks.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, "..");
const HTTP_PORT = Number(process.env.E2E_TRACKS_PORT ?? 9456);
const TV_PORT = Number(process.env.E2E_TRACKS_TV_PORT ?? 9457);
const CONSOLE_TOKEN = "2468123456789012";
const TV_TOKEN = "135792";
const FAKE_FFPROBE = path.join(SERVER_DIR, "scripts", "fake-ffprobe.mjs");
const FAKE_FFMPEG = path.join(SERVER_DIR, "scripts", "fake-ffmpeg.mjs");
const children = [];
let exiting = false;

process.env.FFPROBE_PATH = FAKE_FFPROBE;
process.env.FFMPEG_PATH = FAKE_FFMPEG;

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

async function waitForHttp(url, timeoutMs = 20000) {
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

function writeProbeSidecar(videoPath, streams) {
  fs.writeFileSync(videoPath + ".ffprobe.json", JSON.stringify({ streams }), "utf8");
}

function textStream(index, codecName, language, title, extra = {}) {
  return { index, codec_type: "subtitle", codec_name: codecName, tags: { language, title }, ...extra };
}

function createMemoryStore() {
  const entries = new Map();
  return {
    entries,
    upsert(entry) { entries.set(entry.path, entry); },
    get(filePath) { return entries.get(filePath) ?? null; },
    list() { return Array.from(entries.values()); },
    remove(filePath) { return entries.delete(filePath); },
    close() {}
  };
}

function parsePlaySubtitle(line) {
  const marker = "PLAY_SUBTITLE ";
  const index = line.indexOf(marker);
  assert.ok(index >= 0, "fake-tv 输出 PLAY_SUBTITLE: " + line);
  return JSON.parse(line.slice(index + marker.length));
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-e2e-tracks-"));
  const mediaDir = path.join(tempDir, "media");
  const dataDir = path.join(tempDir, "data");
  fs.mkdirSync(mediaDir, { recursive: true });

  const video = path.join(mediaDir, "movie.mp4");
  fs.writeFileSync(video, Buffer.alloc(8192, 0x5a));
  fs.writeFileSync(path.join(mediaDir, "movie.en.srt"), "1\n00:00:01,000 --> 00:00:02,000\nEnglish subtitle\n", "utf8");
  fs.writeFileSync(path.join(mediaDir, "movie.zh-Hant.srt"), "1\n00:00:01,000 --> 00:00:02,000\n繁體字幕\n", "utf8");
  const externalOnly = path.join(mediaDir, "external-only.mp4");
  fs.writeFileSync(externalOnly, Buffer.alloc(8192, 0x5a));
  fs.writeFileSync(path.join(mediaDir, "external-only.en.srt"), "1\n00:00:01,000 --> 00:00:02,000\nExternal only subtitle\n", "utf8");
  const pgsOnly = path.join(mediaDir, "pgs-only.mp4");
  fs.writeFileSync(pgsOnly, Buffer.alloc(8192, 0x5a));
  fs.writeFileSync(path.join(mediaDir, "pgs-only.en.srt"), "1\n00:00:01,000 --> 00:00:02,000\nPGS fallback subtitle\n", "utf8");
  fs.writeFileSync(path.join(mediaDir, "notes.txt"), "not a video", "utf8");
  writeProbeSidecar(video, [
    { index: 0, codec_type: "video", codec_name: "h264" },
    textStream(2, "subrip", "chs", "简体中文", { disposition: { default: 1, forced: 0 } }),
    textStream(3, "ass", "cht", "繁體中文", { disposition: { default: 0, forced: 1 } }),
    textStream(4, "hdmv_pgs_subtitle", "eng", "English PGS", { disposition: { default: 0, forced: 0 } })
  ]);

  console.log("== 单元：历史记录的启动瞬时 idle 防护 ==");
  const guardStore = createMemoryStore();
  const guardHistory = new HistoryRecorder(guardStore, () => 1000);
  guardHistory.startPlayback("guard-tv", { path: "/media/guard.mp4", name: "guard.mp4" });
  const staleIdle = guardHistory.record("guard-tv", { state: "idle", positionMs: 59000, durationMs: 60000 });
  assert.equal(staleIdle, null, "启动瞬时 idle 不写历史");
  assert.equal(guardStore.get("/media/guard.mp4"), null, "启动瞬时 idle 不生成完成记录");
  assert.equal(guardHistory.getActiveView("guard-tv")?.state, "idle", "启动瞬时 idle 仍保留投屏会话");
  guardHistory.record("guard-tv", { state: "playing", positionMs: 1000, durationMs: 60000 });
  guardHistory.record("guard-tv", { state: "idle", positionMs: 59000, durationMs: 60000 });
  const completed = guardStore.get("/media/guard.mp4");
  assert.ok(completed, "真正播放到 95% 后写入历史");
  assert.equal(completed.positionMs, 0, "看完后进度归零");

  console.log("== 单元：字幕轨清单与语言标签 ==");
  assert.equal(subtitleLanguageLabel("chs"), "简体中文", "chs 映射简体中文");
  assert.equal(subtitleLanguageLabel("zh-Hant"), "繁体中文", "zh-Hant 映射繁体中文");
  assert.equal(subtitleLanguageLabel("eng"), "英语", "eng 映射英语");
  const list = await listSubtitleTracks(video, mediaDir);
  assert.equal(list.tracks.filter((track) => track.source === "embedded").length, 3, "识别 3 条内嵌字幕");
  assert.equal(list.tracks.filter((track) => track.source === "external").length, 2, "识别 2 条外挂字幕");
  const embeddedZh = list.tracks.find((track) => track.id === "embedded:2");
  assert.ok(embeddedZh, "存在 embedded:2");
  assert.equal(embeddedZh.language, "chs", "内嵌语言标签");
  assert.equal(embeddedZh.title, "简体中文", "内嵌标题");
  assert.equal(embeddedZh.supports.app, true, "内嵌文本 APP 可选");
  assert.equal(embeddedZh.supports.dlna, true, "内嵌文本 DLNA 可选（fake ffmpeg/ffprobe）");
  assert.ok(embeddedZh.label.includes("简体中文"), "内嵌 label 含语言标题: " + embeddedZh.label);
  const embeddedPgs = list.tracks.find((track) => track.id === "embedded:4");
  assert.ok(embeddedPgs, "存在 embedded:4");
  assert.equal(embeddedPgs.kind, "bitmap", "PGS 标记 bitmap");
  assert.equal(embeddedPgs.supports.app, false, "PGS APP 不可选（Media3 无 PGS 解码器）");
  assert.equal(embeddedPgs.supports.dlna, false, "PGS DLNA 不可选");
  assert.ok(embeddedPgs.appReason && embeddedPgs.appReason.includes("图片字幕"), "PGS 带 APP 不可用原因");
  assert.ok(embeddedPgs.dlnaReason && embeddedPgs.dlnaReason.includes("图片字幕"), "PGS 带 DLNA 不可用原因");
  const externalEn = list.tracks.find((track) => track.source === "external" && track.language === "en");
  assert.ok(externalEn, "存在英文外挂字幕");
  assert.equal(externalEn.supports.app, true, "外挂 SRT APP 可选");
  assert.equal(externalEn.supports.dlna, true, "外挂 SRT DLNA 可选");
  assert.equal(list.autoTrackId, "embedded:2", "默认内嵌轨作为自动优选");

  writeProbeSidecar(externalOnly, [{ index: 0, codec_type: "video", codec_name: "h264" }]);
  writeProbeSidecar(pgsOnly, [
    { index: 0, codec_type: "video", codec_name: "h264" },
    textStream(5, "hdmv_pgs_subtitle", "eng", "English PGS only", { disposition: { default: 1, forced: 0 } })
  ]);
  const externalOnlyList = await listSubtitleTracks(externalOnly, mediaDir);
  assert.equal(externalOnlyList.tracks.filter((track) => track.source === "embedded").length, 0, "外挂测试视频无内嵌字幕");
  assert.equal(externalOnlyList.tracks.filter((track) => track.source === "external").length, 1, "外挂测试视频有 1 条外挂字幕");
  assert.equal(externalOnlyList.autoTrackId, externalOnlyList.tracks[0].id, "外挂轨作为自动优选");

  assert.equal((await resolveSubtitleTrack(video, mediaDir, "embedded:2")).track.streamIndex, 2, "解析 embedded:2");
  assert.equal(await resolveSubtitleTrack(video, mediaDir, "embedded:99"), null, "不存在内嵌轨返回 null");
  assert.ok(await resolveSubtitleTrack(video, mediaDir, externalEn.id), "解析外挂轨 ID");
  const traversal = "external:" + Buffer.from("../outside.srt", "utf8").toString("base64url");
  assert.equal(await resolveSubtitleTrack(video, mediaDir, traversal), null, "拒绝外挂轨路径穿越");

  console.log("== 集成：fake TV 接收 getSubtitles 与 APP 字幕 payload ==");
  const fake = startProcess("fake-tv", ["scripts/fake-tv.mjs"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      FAKE_TV_PORT: String(TV_PORT),
      FAKE_TV_TOKEN: TV_TOKEN,
      FAKE_TV_NAME: "Fake Subtitle TV",
      // 每次 play 后先发一次 idle，验证服务端不会把启动瞬间的 idle 当成播放结束。
      FAKE_TV_PLAY_IDLE: "1"
    }
  });
  await fake.waitFor(/LISTENING/, 10000, "fake-tv 监听");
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
      FFPROBE_PATH: FAKE_FFPROBE,
      FFMPEG_PATH: FAKE_FFMPEG
    }
  });
  await server.waitFor(/CastHub 已启动/, 20000, "中枢启动");
  await waitForHttp("http://127.0.0.1:" + HTTP_PORT + "/api/files?path=");

  const client = await ConsoleClient.connect("ws://127.0.0.1:" + HTTP_PORT + "/console?token=" + CONSOLE_TOKEN);
  await client.waitFor((m) => m.type === "devices", 5000, "初始 devices");
  client.send({ type: "addDevice", address: "ws://127.0.0.1:" + TV_PORT, token: TV_TOKEN });
  const online = await client.waitFor(
    (m) => m.type === "devices" && Array.isArray(m.list) && m.list.some((d) => d.online === true),
    10000,
    "设备上线"
  );
  const device = online.list.find((d) => d.online === true);
  assert.ok(device, "电视已上线");

  client.send({ type: "getSubtitles", path: "movie.mp4" });
  const subtitles = await client.waitFor((m) => m.type === "subtitles" && m.path === "movie.mp4", 10000, "getSubtitles");
  assert.equal(subtitles.list.tracks.length, 5, "getSubtitles 返回 5 条字幕轨");
  assert.equal(subtitles.list.autoTrackId, "embedded:2", "getSubtitles autoTrackId");

  fake.lines.length = 0;
  client.send({ type: "cast", deviceId: device.id, path: "movie.mp4", subtitleMode: "auto", subtitleTrack: "embedded:2" });
  await client.waitFor((m) => m.type === "tvStatus" && m.deviceId === device.id && m.state === "playing", 15000, "内嵌字幕投屏 playing");
  const embeddedPayload = parsePlaySubtitle(await fake.waitFor(/PLAY_SUBTITLE /, 5000, "内嵌字幕 payload"));
  const castingDevices = await client.waitFor(
    (m) => m.type === "devices" && m.list.some((d) => d.id === device.id && d.playback && d.playback.title === "movie.mp4"),
    5000,
    "设备卡片投屏中"
  );
  assert.ok(castingDevices, "投屏开始后设备卡片带 playback");
  assert.equal(embeddedPayload.source, "embedded", "APP 内嵌字幕 source=embedded");
  assert.equal(embeddedPayload.streamIndex, 2, "APP 内嵌字幕 streamIndex=2");
  assert.equal(embeddedPayload.language, "chs", "APP 内嵌字幕 language");
  assert.equal(embeddedPayload.title, "简体中文", "APP 内嵌字幕 title");
  assert.equal(embeddedPayload.codec, "subrip", "APP 内嵌字幕 codec");

  client.messages.length = 0;
  client.send({ type: "control", deviceId: device.id, action: "stop" });
  await client.waitFor((m) => m.type === "tvStatus" && m.deviceId === device.id && m.state === "idle", 5000, "停止内嵌字幕投屏");
  await client.waitFor(
    (m) => m.type === "devices" && m.list.some((d) => d.id === device.id && d.playback === null),
    5000,
    "停止后设备卡片恢复"
  );

  fake.lines.length = 0;
  client.send({ type: "cast", deviceId: device.id, path: "movie.mp4", subtitleMode: "auto", subtitleTrack: externalEn.id });
  await client.waitFor((m) => m.type === "tvStatus" && m.deviceId === device.id && m.state === "playing", 15000, "外挂字幕投屏 playing");
  const externalPayload = parsePlaySubtitle(await fake.waitFor(/PLAY_SUBTITLE /, 5000, "外挂字幕 payload"));
  assert.equal(externalPayload.source, "external", "APP 外挂字幕 source=external");
  assert.equal(externalPayload.mimeType, "application/x-subrip", "APP 外挂字幕 MIME 为 SRT");
  assert.ok(String(externalPayload.url).includes("/api/subtitle?"), "APP 外挂字幕 URL 指向 /api/subtitle");
  const subtitleRes = await fetch(externalPayload.url);
  assert.equal(subtitleRes.status, 200, "APP 外挂字幕 URL 可访问");
  assert.equal(subtitleRes.headers.get("content-type"), "application/x-subrip; charset=utf-8", "APP 外挂字幕 Content-Type");
  assert.ok((await subtitleRes.text()).includes("English subtitle"), "APP 外挂字幕内容正确");

  client.send({ type: "control", deviceId: device.id, action: "stop" });
  await client.waitFor((m) => m.type === "tvStatus" && m.deviceId === device.id && m.state === "idle", 5000, "停止外挂字幕投屏");

  // 只有外挂字幕、没有内嵌轨时，“自动”也必须由中枢下发外挂字幕，否则 APP 端不会显示字幕。
  fake.lines.length = 0;
  client.send({ type: "cast", deviceId: device.id, path: "external-only.mp4", subtitleMode: "auto" });
  await client.waitFor((m) => m.type === "tvStatus" && m.deviceId === device.id && m.state === "playing", 15000, "外挂单轨自动投屏 playing");
  const autoExternalPayload = parsePlaySubtitle(await fake.waitFor(/PLAY_SUBTITLE /, 5000, "外挂单轨自动 payload"));
  assert.equal(autoExternalPayload.source, "external", "APP 自动模式外挂单轨 source=external");
  assert.ok(String(autoExternalPayload.url).includes("/api/subtitle?"), "APP 自动模式外挂 URL 指向 /api/subtitle");
  assert.ok((await (await fetch(autoExternalPayload.url)).text()).includes("External only subtitle"), "APP 自动模式外挂内容正确");

  client.send({ type: "control", deviceId: device.id, action: "stop" });
  await client.waitFor((m) => m.type === "tvStatus" && m.deviceId === device.id && m.state === "idle", 5000, "停止外挂单轨投屏");

  // 只有 PGS 内嵌轨时，ExoPlayer 无法解码，自动模式必须回退到外挂文本字幕。
  fake.lines.length = 0;
  client.send({ type: "cast", deviceId: device.id, path: "pgs-only.mp4", subtitleMode: "auto" });
  await client.waitFor((m) => m.type === "tvStatus" && m.deviceId === device.id && m.state === "playing", 15000, "PGS 回退投屏 playing");
  const pgsFallbackPayload = parsePlaySubtitle(await fake.waitFor(/PLAY_SUBTITLE /, 5000, "PGS 回退 payload"));
  assert.equal(pgsFallbackPayload.source, "external", "PGS 仅内嵌时自动回退外挂字幕");
  assert.ok(String(pgsFallbackPayload.url).includes("/api/subtitle?"), "PGS 回退 URL 指向 /api/subtitle");
  assert.ok((await (await fetch(pgsFallbackPayload.url)).text()).includes("PGS fallback subtitle"), "PGS 回退字幕内容正确");

  client.send({ type: "control", deviceId: device.id, action: "stop" });
  await client.waitFor((m) => m.type === "tvStatus" && m.deviceId === device.id && m.state === "idle", 5000, "停止 PGS 回退投屏");

  fake.lines.length = 0;
  client.send({ type: "cast", deviceId: device.id, path: "movie.mp4", subtitleMode: "auto", subtitleTrack: "embedded:4" });
  const pgsRejected = await client.waitFor(
    (m) => m.type === "error" && typeof m.message === "string" && m.message.includes("图片字幕"),
    5000,
    "显式选择 PGS 被拒绝"
  );
  assert.ok(pgsRejected.message.includes("不支持 APP 投屏"), "PGS APP 投屏错误提示明确");

  fake.lines.length = 0;
  client.send({ type: "cast", deviceId: device.id, path: "movie.mp4", subtitleMode: "off" });
  await client.waitFor((m) => m.type === "tvStatus" && m.deviceId === device.id && m.state === "playing", 15000, "关闭字幕投屏 playing");
  const offPayload = parsePlaySubtitle(await fake.waitFor(/PLAY_SUBTITLE /, 5000, "关闭字幕 payload"));
  assert.equal(offPayload.source, "off", "APP 关闭字幕 source=off");

  client.send({ type: "getSubtitles", path: "../escape.mp4" });
  const invalid = await client.waitFor((m) => m.type === "subtitles" && m.path === "../escape.mp4", 5000, "非法路径响应");
  assert.equal(invalid.list.tracks.length, 0, "非法路径无字幕轨");
  assert.ok(invalid.list.warning && invalid.list.warning.includes("路径非法"), "非法路径返回 warning");
  client.send({ type: "getSubtitles", path: "notes.txt" });
  const nonVideo = await client.waitFor((m) => m.type === "subtitles" && m.path === "notes.txt", 5000, "非视频响应");
  assert.ok(nonVideo.list.warning && nonVideo.list.warning.includes("只能为视频文件"), "非视频返回提示");

  client.close();
  console.log("✅ E2E-SUBTITLE-TRACKS 全部通过");
  server.child.kill("SIGTERM");
  await sleep(300);
}

main()
  .then(() => {
    cleanup();
    setTimeout(() => process.exit(0), 200);
  })
  .catch((error) => {
    console.error("❌ E2E-SUBTITLE-TRACKS 失败:", error && error.stack ? error.stack : error);
    cleanup();
    setTimeout(() => process.exit(1), 200);
  });
