#!/usr/bin/env node
// CastHub 投屏前音轨选择端到端测试：音轨探测、APP ExoPlayer 选轨、DLNA 无损 remux、队列继承。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { createAudioSelectedVideo, createSubtitleStrippedVideo } from "../src/embedded-subtitles.ts";
import { listAudioTracks, parseEmbeddedAudioProbe, resolveAudioTrack } from "../src/audio-tracks.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, "..");
const HTTP_PORT = Number(process.env.E2E_AUDIO_PORT ?? 9458);
const TV_PORT = Number(process.env.E2E_AUDIO_TV_PORT ?? 9459);
const CONSOLE_TOKEN = "2468123456789012";
const TV_TOKEN = "135792";
const DLNA_NAME = "Fake Audio DLNA";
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
    try {
      child.kill();
    } catch {
      /* ignore */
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
      /* retry */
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
      /* ignore */
    }
  }
}

function writeProbeSidecar(videoPath, streams) {
  fs.writeFileSync(videoPath + ".ffprobe.json", JSON.stringify({ streams }), "utf8");
}

function textStream(index, codecName, language, title, extra = {}) {
  return { index, codec_type: "subtitle", codec_name: codecName, tags: { language, title }, ...extra };
}

function audioStream(index, codecName, language, title, extra = {}) {
  return { index, codec_type: "audio", codec_name: codecName, tags: { language, title }, ...extra };
}

function parsePayload(line, marker) {
  const index = line.indexOf(marker);
  assert.ok(index >= 0, "缺少日志标记 " + marker + ": " + line);
  return JSON.parse(line.slice(index + marker.length));
}

function ffmpegArgs() {
  const logPath = process.env.FAKE_FFMPEG_LOG;
  if (!logPath || !fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-e2e-audio-"));
  const mediaDir = path.join(tempDir, "media");
  const dataDir = path.join(tempDir, "data");
  const unitCacheDir = path.join(dataDir, "unit-cache");
  const ffmpegLogPath = path.join(tempDir, "ffmpeg-args.log");
  process.env.FAKE_FFMPEG_LOG = ffmpegLogPath;
  fs.writeFileSync(ffmpegLogPath, "", "utf8");
  fs.mkdirSync(mediaDir, { recursive: true });

  const movie = path.join(mediaDir, "movie.mp4");
  fs.writeFileSync(movie, Buffer.alloc(256 * 1024, 0x5a));
  fs.writeFileSync(movie + ".embedded.srt", "1\n00:00:01,000 --> 00:00:03,000\n内嵌音轨测试字幕\n", "utf8");
  const external = path.join(mediaDir, "external.mp4");
  fs.writeFileSync(external, Buffer.alloc(256 * 1024, 0x5b));
  fs.writeFileSync(
    path.join(mediaDir, "external.en.srt"),
    "1\n00:00:01,000 --> 00:00:03,000\nExternal audio subtitle\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(mediaDir, "external.en.srt.embedded.srt"),
    "1\n00:00:01,000 --> 00:00:03,000\nExternal audio subtitle\n",
    "utf8",
  );
  fs.writeFileSync(path.join(mediaDir, "notes.txt"), "not a video", "utf8");

  writeProbeSidecar(movie, [
    { index: 0, codec_type: "video", codec_name: "h264" },
    audioStream(1, "aac", "eng", "English 5.1", {
      channels: 6,
      channel_layout: "5.1(side)",
      sample_rate: "48000",
      bit_rate: "384000",
      disposition: { default: 1, forced: 0 },
    }),
    textStream(2, "subrip", "chs", "简体中文", { disposition: { default: 1, forced: 0 } }),
    audioStream(4, "ac3", "chi", "国语", {
      channels: 2,
      channel_layout: "stereo",
      sample_rate: "48000",
      disposition: { default: 0, forced: 0 },
    }),
    audioStream(7, "dts", "jpn", "日本語", {
      channels: 6,
      channel_layout: "5.1",
      disposition: { default: 0, forced: 0 },
    }),
  ]);
  writeProbeSidecar(external, [
    { index: 0, codec_type: "video", codec_name: "h264" },
    audioStream(1, "aac", "eng", "English Stereo", {
      channels: 2,
      channel_layout: "stereo",
      disposition: { default: 1, forced: 0 },
    }),
  ]);

  console.log("== 单元：解析 ffprobe 音轨、BOM 与大小写标签 ==");
  const parsed = parseEmbeddedAudioProbe(
    "\uFEFF" +
      JSON.stringify({
        streams: [
          { index: 0, codec_type: "video", codec_name: "h264" },
          {
            index: 2,
            codec_type: "audio",
            codec_name: "AAC",
            tags: { Language: "eng", TITLE: "Main 5.1" },
            channels: "6",
            channel_layout: "5.1(side)",
            sample_rate: "48000",
            bit_rate: "448000",
            disposition: { default: "1" },
          },
          {
            index: 3,
            codec_type: "audio",
            codec_name: "ac3",
            tags: { language: "chi" },
            channels: 2,
            channel_layout: "stereo",
            disposition: { default: 0 },
          },
        ],
      }),
  );
  assert.equal(parsed.available, true, "BOM JSON 可解析");
  assert.equal(parsed.tracks.length, 2, "只保留音频流");
  assert.equal(parsed.tracks[0].streamIndex, 2, "保留 stream index");
  assert.equal(parsed.tracks[0].audioIndex, 0, "按音频流顺序生成 audioIndex");
  assert.equal(parsed.tracks[0].language, "eng", "大小写 Language 标签");
  assert.equal(parsed.tracks[0].title, "Main 5.1", "大小写 TITLE 标签");
  assert.equal(parsed.tracks[0].channels, 6, "channels 字符串转数字");
  assert.equal(parsed.tracks[0].isDefault, true, "disposition default 字符串转布尔");
  const malformed = parseEmbeddedAudioProbe("not json");
  assert.equal(malformed.available, false, "非法 JSON 返回 available=false");
  assert.ok(malformed.error?.includes("不是有效 JSON"), "非法 JSON 带错误原因");

  console.log("== 单元：音轨清单、标签与解析 ==");
  const list = await listAudioTracks(movie);
  assert.equal(list.tools.ffprobe, true, "fake ffprobe 可用");
  assert.equal(list.tools.ffmpeg, true, "fake ffmpeg 可用");
  assert.equal(list.tracks.length, 3, "识别 3 条音轨");
  assert.equal(list.autoTrackId, "embedded:1", "默认音轨为自动优选");
  assert.equal(list.tracks[0].id, "embedded:1", "默认音轨排在最前");
  assert.ok(list.tracks[0].label.includes("English 5.1"), "音轨标签包含标题");
  assert.ok(list.tracks[0].label.includes("AAC"), "音轨标签包含编码");
  assert.ok(list.tracks[0].label.includes("5.1"), "音轨标签包含声道布局");
  const chinese = list.tracks.find((track) => track.id === "embedded:4");
  assert.ok(chinese, "存在 embedded:4");
  assert.equal(chinese.language, "chi", "音轨语言保留原值");
  assert.ok(chinese.label.includes("国语"), "音轨标签包含语言标题");
  assert.ok(chinese.label.includes("立体声"), "双声道显示立体声");
  assert.equal(chinese.supports.app, true, "APP 支持内嵌音轨");
  assert.equal(chinese.supports.dlna, true, "DLNA 支持内嵌音轨");
  const resolved = await resolveAudioTrack(movie, "embedded:4");
  assert.ok(resolved, "解析 embedded:4");
  assert.equal(resolved.streamIndex, 4, "解析音轨 streamIndex");
  assert.equal(await resolveAudioTrack(movie, "embedded:99"), null, "不存在音轨返回 null");
  assert.equal(await resolveAudioTrack(movie, "bogus"), null, "非法 ID 返回 null");

  console.log("== 单元：音轨锁定副本缓存 ==");
  const selectedCopy = await createAudioSelectedVideo(movie, { cacheDir: unitCacheDir, audioStreamIndex: 4 });
  assert.ok(fs.existsSync(selectedCopy.videoPath), "生成音轨锁定副本");
  assert.ok(selectedCopy.videoPath.includes(".a4.mux.mp4"), "音轨副本文件名带音轨标记");
  const strippedCopy = await createSubtitleStrippedVideo(movie, { cacheDir: unitCacheDir, audioStreamIndex: 4 });
  assert.ok(fs.existsSync(strippedCopy.videoPath), "生成去字幕+音轨锁定副本");
  assert.ok(strippedCopy.videoPath.includes(".a4.nosubs.mp4"), "去字幕副本文件名带音轨标记");

  console.log("== 集成：启动 fake DLNA / fake TV / 中枢 ==");
  const fakeDlna = startProcess("fake-dlna", ["scripts/fake-dlna.mjs"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      FAKE_DLNA_HTTP_PORT: "0",
      FAKE_DLNA_SSDP_PORT: "0",
      FAKE_DLNA_NAME: DLNA_NAME,
      FAKE_DLNA_MANUFACTURER: "Acme Display",
    },
  });
  const dlnaLocationLine = await fakeDlna.waitFor(/^LOCATION /, 10000, "fake-dlna LOCATION");
  const dlnaLocation = dlnaLocationLine.replace(/^LOCATION /, "").trim();
  await fakeDlna.waitFor(/FAKE_DLNA_READY/, 5000, "fake-dlna ready");

  const fakeTv = startProcess("fake-tv", ["scripts/fake-tv.mjs"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      FAKE_TV_PORT: String(TV_PORT),
      FAKE_TV_TOKEN: TV_TOKEN,
      FAKE_TV_NAME: "Fake Audio TV",
    },
  });
  await fakeTv.waitFor(/LISTENING/, 10000, "fake-tv 监听");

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
      FFMPEG_PATH: FAKE_FFMPEG,
      DLNA_ALLOW_LOOPBACK: "1",
      DLNA_SEED: dlnaLocation,
    },
  });
  await server.waitFor(/CastHub 已启动/, 20000, "中枢启动");
  await waitForHttp("http://127.0.0.1:" + HTTP_PORT + "/api/files?path=");

  const client = await ConsoleClient.connect("ws://127.0.0.1:" + HTTP_PORT + "/console?token=" + CONSOLE_TOKEN);
  const seeded = await client.waitFor(
    (m) =>
      m.type === "devices" &&
      Array.isArray(m.list) &&
      m.list.some((d) => d.type === "dlna" && d.deviceName === DLNA_NAME),
    10000,
    "DLNA 设备出现",
  );
  const dlnaDevice = seeded.list.find((d) => d.type === "dlna" && d.deviceName === DLNA_NAME);
  assert.ok(dlnaDevice, "找到 fake DLNA 设备");

  client.send({ type: "addDevice", address: "ws://127.0.0.1:" + TV_PORT, token: TV_TOKEN });
  const online = await client.waitFor(
    (m) => m.type === "devices" && Array.isArray(m.list) && m.list.some((d) => d.online === true && d.type !== "dlna"),
    10000,
    "电视上线",
  );
  const tvDevice = online.list.find((d) => d.online === true && d.type !== "dlna");
  assert.ok(tvDevice, "找到 fake TV 设备");

  console.log("== 集成：APP getAudioTracks 与音轨 payload ==");
  client.send({ type: "getAudioTracks", path: "movie.mp4" });
  const audioTracks = await client.waitFor(
    (m) => m.type === "audioTracks" && m.path === "movie.mp4",
    10000,
    "getAudioTracks",
  );
  assert.equal(audioTracks.list.tracks.length, 3, "getAudioTracks 返回 3 条音轨");
  assert.equal(audioTracks.list.autoTrackId, "embedded:1", "getAudioTracks autoTrackId");

  fakeTv.lines.length = 0;
  client.messages.length = 0;
  client.send({
    type: "cast",
    deviceId: tvDevice.id,
    path: "movie.mp4",
    subtitleMode: "auto",
    audioTrack: "embedded:4",
  });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === tvDevice.id && m.state === "playing",
    15000,
    "APP 音轨投屏 playing",
  );
  const appAudio = parsePayload(await fakeTv.waitFor(/PLAY_AUDIO /, 5000, "APP 音轨 payload"), "PLAY_AUDIO ");
  assert.deepEqual(
    appAudio,
    { source: "embedded", streamIndex: 4, audioIndex: 1, language: "chi", title: "国语", codec: "ac3" },
    "APP 下发选中音轨",
  );
  const appSubtitle = parsePayload(await fakeTv.waitFor(/PLAY_SUBTITLE /, 5000, "APP 字幕 payload"), "PLAY_SUBTITLE ");
  assert.equal(appSubtitle, null, "未选字幕时 APP 不额外下发字幕");

  client.send({ type: "control", deviceId: tvDevice.id, action: "stop" });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === tvDevice.id && m.state === "idle",
    5000,
    "APP 停止",
  );

  fakeTv.lines.length = 0;
  client.messages.length = 0;
  client.send({ type: "cast", deviceId: tvDevice.id, path: "movie.mp4", subtitleMode: "auto", audioTrack: "auto" });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === tvDevice.id && m.state === "playing",
    15000,
    "APP 自动音轨 playing",
  );
  const autoAudio = parsePayload(await fakeTv.waitFor(/PLAY_AUDIO /, 5000, "APP 自动音轨 payload"), "PLAY_AUDIO ");
  assert.equal(autoAudio, null, "自动音轨不锁定，交由 ExoPlayer 默认选轨");
  client.send({ type: "control", deviceId: tvDevice.id, action: "stop" });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === tvDevice.id && m.state === "idle",
    5000,
    "APP 自动音轨停止",
  );

  client.send({
    type: "cast",
    deviceId: tvDevice.id,
    path: "movie.mp4",
    subtitleMode: "auto",
    audioTrack: "embedded:99",
  });
  const badAppAudio = await client.waitFor(
    (m) => m.type === "error" && typeof m.message === "string" && m.message.includes("音轨不存在或已失效"),
    5000,
    "APP 非法音轨报错",
  );
  assert.ok(badAppAudio.message.includes("音轨不存在"), "APP 非法音轨错误提示");

  console.log("== 集成：DLNA 音轨 remux（纯音轨） ==");
  fakeDlna.lines.length = 0;
  server.lines.length = 0;
  client.messages.length = 0;
  client.send({
    type: "cast",
    deviceId: dlnaDevice.id,
    path: "movie.mp4",
    subtitleMode: "off",
    audioTrack: "embedded:4",
  });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === dlnaDevice.id && m.state === "playing",
    15000,
    "DLNA 音轨投屏 playing",
  );
  const audioOnlyLine = await fakeDlna.waitFor(/^MEDIA_PROBE 206 /, 5000, "DLNA 音轨媒体探测");
  const audioOnlyUrl = new URL(audioOnlyLine.split(/\s+/)[2]);
  assert.equal(audioOnlyUrl.pathname, "/api/embedded-media", "DLNA 使用缓存副本");
  assert.ok(String(audioOnlyUrl.searchParams.get("path")).includes(".a4.nosubs.mp4"), "DLNA 音轨副本带 a4 标记");
  const audioOnlyArgs = ffmpegArgs();
  const audioOnlyArg = audioOnlyArgs.find((args) => args.includes("0:4") && args.includes("-sn"));
  assert.ok(audioOnlyArg, "DLNA 音轨副本 ffmpeg 锁定 0:4 并去字幕");

  client.send({ type: "control", deviceId: dlnaDevice.id, action: "stop" });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === dlnaDevice.id && m.state === "idle",
    5000,
    "DLNA 音轨停止",
  );

  console.log("== 集成：DLNA 音轨 + 内嵌字幕 ==");
  fakeDlna.lines.length = 0;
  server.lines.length = 0;
  client.messages.length = 0;
  client.send({
    type: "cast",
    deviceId: dlnaDevice.id,
    path: "movie.mp4",
    subtitleMode: "auto",
    subtitleTrack: "embedded:2",
    audioTrack: "embedded:4",
  });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === dlnaDevice.id && m.state === "playing",
    15000,
    "DLNA 音轨+内嵌字幕 playing",
  );
  const embeddedLine = await fakeDlna.waitFor(/^MEDIA_PROBE 206 /, 5000, "DLNA 内嵌字幕媒体探测");
  const embeddedUrl = new URL(embeddedLine.split(/\s+/)[2]);
  assert.equal(embeddedUrl.pathname, "/api/embedded-media", "内嵌字幕使用 embedded-media");
  assert.ok(String(embeddedUrl.searchParams.get("path")).includes(".a4.nosubs.mp4"), "内嵌字幕音轨副本带 a4 标记");
  assert.ok(String(embeddedUrl.searchParams.get("subtitle")).endsWith(".srt"), "内嵌字幕 URL 带 SRT 参数");
  const embeddedSubCount = await fakeDlna.waitFor(/^SUBTITLE_URL_COUNT /, 5000, "内嵌字幕 URL 数量");
  assert.equal(embeddedSubCount, "SUBTITLE_URL_COUNT 1", "只下发一条内嵌字幕 URL");
  const embeddedSubGet = await fakeDlna.waitFor(/^SUBTITLE_GET \[0\] 200 /, 5000, "内嵌字幕 GET");
  assert.ok(embeddedSubGet.includes("application/x-subrip"), "内嵌字幕 Content-Type 为 SRT");
  const embeddedSubText = await fakeDlna.waitFor(/^SUBTITLE_TEXT \[0\] /, 5000, "内嵌字幕文本");
  assert.ok(embeddedSubText.includes("内嵌音轨测试字幕"), "内嵌字幕内容正确");
  const embeddedArgs = ffmpegArgs();
  assert.ok(
    embeddedArgs.some((args) => args.includes("-c:s") && args.includes("srt")),
    "抽取内嵌字幕调用 ffmpeg -c:s srt",
  );
  assert.ok(
    embeddedArgs.some((args) => args.includes("0:4") && args.includes("-sn")),
    "内嵌字幕副本同时锁定音轨 0:4",
  );

  client.send({ type: "control", deviceId: dlnaDevice.id, action: "stop" });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === dlnaDevice.id && m.state === "idle",
    5000,
    "DLNA 内嵌字幕停止",
  );

  console.log("== 集成：DLNA 音轨 + 外挂字幕 ==");
  fakeDlna.lines.length = 0;
  server.lines.length = 0;
  client.messages.length = 0;
  client.send({
    type: "cast",
    deviceId: dlnaDevice.id,
    path: "external.mp4",
    subtitleMode: "auto",
    audioTrack: "embedded:1",
  });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === dlnaDevice.id && m.state === "playing",
    15000,
    "DLNA 音轨+外挂字幕 playing",
  );
  const externalLine = await fakeDlna.waitFor(/^MEDIA_PROBE 206 /, 5000, "DLNA 外挂字幕媒体探测");
  const externalUrl = new URL(externalLine.split(/\s+/)[2]);
  assert.equal(externalUrl.pathname, "/api/embedded-media", "外挂字幕使用 embedded-media");
  assert.ok(String(externalUrl.searchParams.get("path")).includes(".a1.nosubs.mp4"), "外挂字幕音轨副本带 a1 标记");
  assert.ok(
    String(externalUrl.searchParams.get("subtitle")).includes(".external.srt"),
    "外挂字幕 URL 指向 external.srt",
  );
  await fakeDlna.waitFor(/^SUBTITLE_URL_COUNT 1/, 5000, "外挂字幕 URL 数量");
  const externalSubGet = await fakeDlna.waitFor(/^SUBTITLE_GET \[0\] 200 /, 5000, "外挂字幕 GET");
  assert.ok(externalSubGet.includes("application/x-subrip"), "外挂字幕 Content-Type 为 SRT");
  const externalSubText = await fakeDlna.waitFor(/^SUBTITLE_TEXT \[0\] /, 5000, "外挂字幕文本");
  assert.ok(externalSubText.includes("External audio subtitle"), "外挂字幕内容正确");
  const externalArgs = ffmpegArgs();
  assert.ok(
    externalArgs.some((args) => args.includes("0:1") && args.includes("-sn")),
    "外挂字幕副本锁定音轨 0:1",
  );

  client.send({ type: "control", deviceId: dlnaDevice.id, action: "stop" });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === dlnaDevice.id && m.state === "idle",
    5000,
    "DLNA 外挂字幕停止",
  );

  console.log("== 集成：DLNA 队列继承音轨选择 ==");
  fakeDlna.lines.length = 0;
  server.lines.length = 0;
  client.messages.length = 0;
  client.send({
    type: "queueAdd",
    deviceId: dlnaDevice.id,
    path: "movie.mp4",
    subtitleMode: "off",
    audioTrack: "embedded:4",
  });
  await client.waitFor(
    (m) => m.type === "tvStatus" && m.deviceId === dlnaDevice.id && m.state === "playing",
    15000,
    "队列音轨 playing",
  );
  const queueLine = await fakeDlna.waitFor(/^MEDIA_PROBE 206 /, 5000, "队列音轨媒体探测");
  const queueUrl = new URL(queueLine.split(/\s+/)[2]);
  assert.ok(String(queueUrl.searchParams.get("path")).includes(".a4.nosubs.mp4"), "队列自动连播继承音轨选择");
  const queueMsg = await client.waitFor(
    (m) =>
      m.type === "queue" &&
      m.deviceId === dlnaDevice.id &&
      Array.isArray(m.queue?.items) &&
      m.queue.items.some((item) => item.audioTrack === "embedded:4"),
    5000,
    "队列状态保留 audioTrack",
  );
  assert.ok(queueMsg, "队列项保留 audioTrack");

  client.send({ type: "queueClear", deviceId: dlnaDevice.id });
  await sleep(500);

  console.log("== 集成：非法路径与音轨标识 ==");
  client.send({ type: "getAudioTracks", path: "../escape.mp4" });
  const invalidPath = await client.waitFor(
    (m) => m.type === "audioTracks" && m.path === "../escape.mp4",
    5000,
    "非法路径音轨响应",
  );
  assert.equal(invalidPath.list.tracks.length, 0, "非法路径无音轨");
  assert.ok(invalidPath.list.warning?.includes("路径非法"), "非法路径 warning");
  client.send({ type: "getAudioTracks", path: "notes.txt" });
  const nonVideo = await client.waitFor(
    (m) => m.type === "audioTracks" && m.path === "notes.txt",
    5000,
    "非视频音轨响应",
  );
  assert.ok(nonVideo.list.warning?.includes("只能为视频文件"), "非视频 warning");
  client.send({ type: "cast", deviceId: dlnaDevice.id, path: "movie.mp4", subtitleMode: "off", audioTrack: "bogus" });
  const badDlnaAudio = await client.waitFor(
    (m) => m.type === "error" && typeof m.message === "string" && m.message.includes("音轨标识非法"),
    5000,
    "DLNA 非法音轨标识",
  );
  assert.ok(badDlnaAudio.message.includes("音轨标识非法"), "DLNA 非法音轨标识错误");

  client.close();
  console.log("✅ E2E-AUDIO-TRACKS 全部通过");
  server.child.kill("SIGTERM");
  await sleep(300);
}

main()
  .then(() => {
    cleanup();
    setTimeout(() => process.exit(0), 200);
  })
  .catch((error) => {
    console.error("❌ E2E-AUDIO-TRACKS 失败:", error?.stack ? error.stack : error);
    cleanup();
    setTimeout(() => process.exit(1), 200);
  });
