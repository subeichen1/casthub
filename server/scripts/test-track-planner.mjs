// 轨道规划单元测试：只覆盖纯决策逻辑，不启动服务、不访问网络、不依赖真实媒体。
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const planner = require("../dist/track-planner.js");
const { ConsoleActionError } = require("../dist/console-errors.js");
const subtitleTracks = require("../dist/subtitle-tracks.js");

const { parseAudioTrackId, prepareAppSubtitlePlan, resolveSubtitleMode } = planner;

const SIGNING_KEY = Buffer.from("casthub-test-signing-key-0123456789", "utf8");

function makeContext(mediaRoot) {
  return {
    mediaRoot,
    realMediaRoot: mediaRoot,
    publicBaseUrl: "http://192.168.1.10:3210",
    mediaSigningKey: SIGNING_KEY,
    embeddedCacheDir: path.join(mediaRoot, ".embedded-cache"),
  };
}

function withResolveStub(impl, run) {
  const original = subtitleTracks.resolveSubtitleTrack;
  subtitleTracks.resolveSubtitleTrack = impl;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      subtitleTracks.resolveSubtitleTrack = original;
    });
}

function embeddedTrack(overrides) {
  return {
    streamIndex: 2,
    codecName: "subrip",
    kind: "text",
    language: "zh",
    title: "简体中文",
    isDefault: true,
    isForced: false,
    ...overrides,
  };
}

function makeMediaDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-planner-"));
  return dir;
}

test("resolveSubtitleMode：缺省为 auto", () => {
  assert.equal(resolveSubtitleMode({}), "auto");
  assert.equal(resolveSubtitleMode({ subtitles: true }), "auto");
});

test("resolveSubtitleMode：subtitles=false 视为 off", () => {
  assert.equal(resolveSubtitleMode({ subtitles: false }), "off");
});

test("resolveSubtitleMode：显式合法模式原样返回", () => {
  for (const mode of ["auto", "server", "off"]) {
    assert.equal(resolveSubtitleMode({ subtitleMode: mode }), mode);
  }
});

test("resolveSubtitleMode：非法模式返回 null", () => {
  for (const bad of ["bogus", "", 1, null, {}]) {
    assert.equal(resolveSubtitleMode({ subtitleMode: bad }), null);
  }
});

test("parseAudioTrackId：空值与 auto 表示自动", () => {
  for (const raw of [undefined, null, "", "auto", "   "]) {
    assert.equal(parseAudioTrackId(raw), undefined);
  }
});

test("parseAudioTrackId：数字索引归一化为 embedded:<n>", () => {
  assert.equal(parseAudioTrackId("2"), "embedded:2");
  assert.equal(parseAudioTrackId(2), "embedded:2");
  assert.equal(parseAudioTrackId(" 7 "), "embedded:7");
});

test("parseAudioTrackId：已带前缀原样保留", () => {
  assert.equal(parseAudioTrackId("embedded:3"), "embedded:3");
});

test("parseAudioTrackId：非法值返回 null", () => {
  for (const raw of ["abc", "-1", "embedded:-1", "external:xyz", 1.5]) {
    assert.equal(parseAudioTrackId(raw), null);
  }
});

test("prepareAppSubtitlePlan：off 模式零 I/O 直接返回 off", async () => {
  const ctx = makeContext(path.join(os.tmpdir(), "casthub-planner-missing"));
  const plan = await prepareAppSubtitlePlan(
    ctx,
    path.join(ctx.mediaRoot, "missing.mp4"),
    "off",
    "embedded:2",
    ctx.mediaRoot,
  );
  assert.deepEqual(plan, { subtitle: { source: "off" } });
});

test("prepareAppSubtitlePlan：auto 模式无可用字幕时不下发字幕", async () => {
  const dir = makeMediaDir();
  try {
    const ctx = makeContext(dir);
    const video = path.join(dir, "plain.mp4");
    fs.writeFileSync(video, "");
    const plan = await prepareAppSubtitlePlan(ctx, video, "auto", undefined, dir);
    assert.deepEqual(plan, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareAppSubtitlePlan：auto 模式外挂字幕回退生成签名 URL", async () => {
  const dir = makeMediaDir();
  try {
    const ctx = makeContext(dir);
    const video = path.join(dir, "movie.mp4");
    const subtitle = path.join(dir, "movie.srt");
    fs.writeFileSync(video, "");
    fs.writeFileSync(subtitle, "1\n00:00:00,000 --> 00:00:01,000\n你好\n");
    const plan = await prepareAppSubtitlePlan(ctx, video, "auto", undefined, dir);
    assert.equal(plan.subtitle.source, "external");
    assert.equal(plan.subtitle.mimeType, planner.APP_EXTERNAL_SUBTITLE_MIME);
    assert.equal(plan.subtitle.title, "movie.srt");
    assert.equal(plan.subtitle.language, undefined);
    assert.match(plan.subtitle.url, /^http:\/\/192\.168\.1\.10:3210\/api\/subtitle\?path=movie\.srt&expires=\d+&sig=/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareAppSubtitlePlan：auto 模式有 APP 可解码内嵌轨时交给 ExoPlayer 自动选", async () => {
  const dir = makeMediaDir();
  try {
    const ctx = makeContext(dir);
    const video = path.join(dir, "movie.mp4");
    fs.writeFileSync(video, "");
    await withResolveStub(
      async () => ({ source: "embedded", track: embeddedTrack({ codecName: "mov_text" }) }),
      async () => {
        const plan = await prepareAppSubtitlePlan(ctx, video, "auto", undefined, dir);
        assert.deepEqual(plan, {});
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareAppSubtitlePlan：显式内嵌文本轨下发 streamIndex 与编码", async () => {
  const dir = makeMediaDir();
  try {
    const ctx = makeContext(dir);
    const video = path.join(dir, "movie.mp4");
    fs.writeFileSync(video, "");
    await withResolveStub(
      async () => ({ source: "embedded", track: embeddedTrack({ streamIndex: 4, codecName: "ass" }) }),
      async () => {
        const plan = await prepareAppSubtitlePlan(ctx, video, "server", "embedded:4", dir);
        assert.deepEqual(plan, {
          subtitle: { source: "embedded", streamIndex: 4, language: "zh", title: "简体中文", codec: "ass" },
        });
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareAppSubtitlePlan：图片字幕（PGS/VobSub）被拦截", async () => {
  const dir = makeMediaDir();
  try {
    const ctx = makeContext(dir);
    const video = path.join(dir, "movie.mp4");
    fs.writeFileSync(video, "");
    for (const codecName of ["hdmv_pgs_subtitle", "dvd_subtitle"]) {
      await withResolveStub(
        async () => ({ source: "embedded", track: embeddedTrack({ codecName, kind: "bitmap" }) }),
        async () => {
          await assert.rejects(
            () => prepareAppSubtitlePlan(ctx, video, "server", "embedded:2", dir),
            (error) => {
              assert.ok(error instanceof ConsoleActionError);
              assert.equal(error.message, "图片字幕（PGS/VobSub 等）不支持 APP 投屏，请选择文本字幕");
              return true;
            },
          );
        },
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareAppSubtitlePlan：ExoPlayer 不支持的内嵌文本编码被拦截", async () => {
  const dir = makeMediaDir();
  try {
    const ctx = makeContext(dir);
    const video = path.join(dir, "movie.mp4");
    fs.writeFileSync(video, "");
    await withResolveStub(
      async () => ({ source: "embedded", track: embeddedTrack({ codecName: "eia_608" }) }),
      async () => {
        await assert.rejects(
          () => prepareAppSubtitlePlan(ctx, video, "server", "embedded:2", dir),
          (error) => {
            assert.ok(error instanceof ConsoleActionError);
            assert.equal(error.message, "ExoPlayer 不支持该内嵌字幕格式（eia_608），请选择其他字幕");
            return true;
          },
        );
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareAppSubtitlePlan：smi 外挂字幕不支持 APP 投屏", async () => {
  const dir = makeMediaDir();
  try {
    const ctx = makeContext(dir);
    const video = path.join(dir, "movie.mp4");
    const subtitle = path.join(dir, "movie.smi");
    fs.writeFileSync(video, "");
    fs.writeFileSync(subtitle, "<SAMI></SAMI>");
    await assert.rejects(
      () =>
        prepareAppSubtitlePlan(ctx, video, "server", `external:${Buffer.from("movie.smi").toString("base64url")}`, dir),
      (error) => {
        assert.ok(error instanceof ConsoleActionError);
        assert.equal(error.message, "该外挂字幕格式暂不支持 APP 投屏");
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareAppSubtitlePlan：字幕轨不存在时报错", async () => {
  const dir = makeMediaDir();
  try {
    const ctx = makeContext(dir);
    const video = path.join(dir, "movie.mp4");
    fs.writeFileSync(video, "");
    await assert.rejects(
      () => prepareAppSubtitlePlan(ctx, video, "server", "embedded:99", dir),
      (error) => {
        assert.ok(error instanceof ConsoleActionError);
        assert.equal(error.message, "字幕轨不存在或已失效");
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 多根目录：外挂字幕 trackId 与签名 URL 必须按根隔离 ----

const mediaRoots = require("../dist/media-roots.js");
const security = require("../dist/security.js");

function makeMultiRootRegistry(names) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-planner-multi-"));
  const dirs = names.map((name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });
  const specs = mediaRoots.normalizeMediaDirSpecs(dirs, base);
  const registry = new mediaRoots.MediaRootRegistry(
    specs.map((spec) => ({ ...spec, realPath: fs.realpathSync(spec.path) })),
    [],
    true,
  );
  return { base, dirs, specs, registry };
}

function readUrlQuery(url) {
  const parsed = new URL(url);
  return {
    path: parsed.searchParams.get("path"),
    expires: Number(parsed.searchParams.get("expires")),
    sig: parsed.searchParams.get("sig") ?? "",
  };
}

function seedSameNameMedia(dirs) {
  for (const dir of dirs) {
    fs.writeFileSync(path.join(dir, "same.mp4"), "");
    fs.writeFileSync(path.join(dir, "same.srt"), "1\n00:00:00,000 --> 00:00:01,000\n你好\n");
  }
}

test("多根：同名视频/字幕在不同根下生成互不相同的 trackId", async () => {
  const { base, dirs, specs, registry } = makeMultiRootRegistry(["rootA", "rootB"]);
  try {
    seedSameNameMedia(dirs);
    const listA = await subtitleTracks.listSubtitleTracks(path.join(dirs[0], "same.mp4"), registry);
    const listB = await subtitleTracks.listSubtitleTracks(path.join(dirs[1], "same.mp4"), registry);
    const externalA = listA.tracks.filter((track) => track.source === "external");
    const externalB = listB.tracks.filter((track) => track.source === "external");
    assert.equal(externalA.length, 1);
    assert.equal(externalB.length, 1);
    assert.notEqual(externalA[0].id, externalB[0].id);
    assert.equal(listA.autoTrackId, externalA[0].id);
    assert.equal(listB.autoTrackId, externalB[0].id);
    const decode = (id) => Buffer.from(id.slice("external:".length), "base64url").toString("utf8");
    assert.equal(decode(externalA[0].id), "~" + specs[0].id + "/same.srt");
    assert.equal(decode(externalB[0].id), "~" + specs[1].id + "/same.srt");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("多根：APP 与 DLNA 外挂字幕 URL 携带各自根的虚拟路径且签名可校验", async () => {
  const { base, dirs, specs, registry } = makeMultiRootRegistry(["rootA", "rootB"]);
  try {
    seedSameNameMedia(dirs);
    const ctx = { ...makeContext(dirs[0]), mediaRoots: registry };
    for (const [index, dir] of dirs.entries()) {
      const video = path.join(dir, "same.mp4");
      const trackId = "external:" + Buffer.from("~" + specs[index].id + "/same.srt", "utf8").toString("base64url");
      const appPlan = await prepareAppSubtitlePlan(ctx, video, "server", trackId, dir);
      assert.equal(appPlan.subtitle.source, "external");
      const appQuery = readUrlQuery(appPlan.subtitle.url);
      assert.equal(appQuery.path, "~" + specs[index].id + "/same.srt");
      assert.equal(security.verifyMediaPath(SIGNING_KEY, appQuery.path, appQuery.expires, appQuery.sig), true);
      // 换根的签名绝不能通过另一条虚拟路径的校验
      const otherPath = "~" + specs[1 - index].id + "/same.srt";
      assert.equal(security.verifyMediaPath(SIGNING_KEY, otherPath, appQuery.expires, appQuery.sig), false);

      const dlnaPlan = await planner.prepareDlnaSubtitlePlan(
        ctx,
        video,
        "server",
        trackId,
        "http://192.168.1.10:3210/media/same.mp4?expires=1&sig=x",
        dir,
      );
      const dlnaQuery = readUrlQuery(dlnaPlan.subtitleUrl);
      assert.equal(dlnaQuery.path, "~" + specs[index].id + "/same.srt");
      assert.equal(security.verifyMediaPath(SIGNING_KEY, dlnaQuery.path, dlnaQuery.expires, dlnaQuery.sig), true);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("多根：跨根 trackId 解析被拒绝，绝不串轨", async () => {
  const { base, dirs, specs, registry } = makeMultiRootRegistry(["rootA", "rootB"]);
  try {
    seedSameNameMedia(dirs);
    const videoA = path.join(dirs[0], "same.mp4");
    const crossTrackId = "external:" + Buffer.from("~" + specs[1].id + "/same.srt", "utf8").toString("base64url");
    assert.equal(await subtitleTracks.resolveSubtitleTrack(videoA, registry, crossTrackId), null);
    const ownTrackId = "external:" + Buffer.from("~" + specs[0].id + "/same.srt", "utf8").toString("base64url");
    const resolved = await subtitleTracks.resolveSubtitleTrack(videoA, registry, ownTrackId);
    assert.equal(resolved.source, "external");
    assert.equal(resolved.relativePath, "same.srt");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
