// 投屏协调器单元测试：内存 mock 注入 devices/dlna/history，不启动服务、不访问网络。
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  createCastCoordinator,
  isCastControlAction,
  resolveCastStartTimeoutMs,
  DEFAULT_CAST_START_TIMEOUT_MS,
  MIN_CAST_START_TIMEOUT_MS,
  MAX_CAST_START_TIMEOUT_MS,
} = require("../dist/cast-coordinator.js");
const { ConsoleActionError } = require("../dist/console-errors.js");
const { HistoryRecorder } = require("../dist/history.js");

const BASE_URL = "http://192.168.1.10:3210";
const SIGNING_KEY = Buffer.from("casthub-test-signing-key-0123456789", "utf8");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createMemoryStore() {
  const rows = new Map();
  return {
    upsert(entry) {
      rows.set(entry.path, { ...entry });
    },
    get(filePath) {
      const row = rows.get(filePath);
      return row ? { ...row } : null;
    },
    list(limit = 200) {
      return Array.from(rows.values())
        .slice(0, limit)
        .map((row) => ({ ...row }));
    },
    remove(filePath) {
      return rows.delete(filePath);
    },
    close() {},
  };
}

function createDevicesMock() {
  const online = new Set();
  const controlCalls = [];
  const playCalls = [];
  return {
    online,
    controlCalls,
    playCalls,
    onDevicesChanged: null,
    onTvStatus: null,
    onDeviceError: null,
    onPlaybackEnded: null,
    has: (deviceId) => online.has(deviceId),
    list: () => [],
    control: (deviceId, action, positionMs) => {
      controlCalls.push({ deviceId, action, positionMs });
      return true;
    },
    sendPlay: (deviceId, url, title) => {
      playCalls.push({ deviceId, url, title });
      return true;
    },
  };
}

function createDlnaMock() {
  const online = new Set();
  const playCalls = [];
  const controlCalls = [];
  let playImpl = async () => {};
  let controlImpl = async () => true;
  return {
    online,
    playCalls,
    controlCalls,
    onDevicesChanged: null,
    onTvStatus: null,
    onDeviceError: null,
    onDeviceRemoved: null,
    onPlaybackEnded: null,
    has: (deviceId) => online.has(deviceId),
    list: () => [],
    play: (...args) => {
      playCalls.push({ args });
      return playImpl(...args);
    },
    control: (deviceId, action, positionMs, value) => {
      controlCalls.push({ deviceId, action, positionMs, value });
      return controlImpl(deviceId, action, positionMs, value);
    },
    setPlayImpl(fn) {
      playImpl = fn;
    },
    setControlImpl(fn) {
      controlImpl = fn;
    },
    stopCalls: () => controlCalls.filter((call) => call.action === "stop").length,
  };
}

function createHarness() {
  const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-coord-"));
  fs.writeFileSync(path.join(mediaRoot, "a.mp4"), "");
  fs.writeFileSync(path.join(mediaRoot, "b.mp4"), "");
  fs.mkdirSync(path.join(mediaRoot, "folder"));
  const store = createMemoryStore();
  const history = new HistoryRecorder(store);
  const devices = createDevicesMock();
  const dlna = createDlnaMock();
  const broadcasts = [];
  const plannerCtx = {
    mediaRoot,
    realMediaRoot: mediaRoot,
    publicBaseUrl: BASE_URL,
    mediaSigningKey: SIGNING_KEY,
    embeddedCacheDir: path.join(mediaRoot, ".embedded-cache"),
  };
  const coordinator = createCastCoordinator({
    devices,
    dlna,
    history,
    mediaRoot,
    realMediaRoot: mediaRoot,
    plannerCtx,
    publicBaseUrl: BASE_URL,
    mediaSigningKey: SIGNING_KEY,
    historyRelPath: (filePath) => {
      const rel = path.relative(mediaRoot, filePath).split(path.sep).join("/");
      return rel && !rel.startsWith("..") ? rel : null;
    },
    emit: {
      broadcast: (payload) => broadcasts.push(payload),
      broadcastDevices: () => broadcasts.push({ type: "devices" }),
      broadcastHistory: () => broadcasts.push({ type: "history" }),
    },
  });
  return {
    coordinator,
    devices,
    dlna,
    history,
    store,
    broadcasts,
    mediaRoot,
    // 必须用 realpathSync.native：生产侧 resolveWithinReal 走 fsp.realpath（Win32 语义，
    // 会规范化盘符/目录名大小写），而 JS 版 realpathSync 保留调用方大小写，
    // 在 C:\WINDOWS\Temp 一类路径下两者不一致会导致历史记录查不到（CI windows-latest 即如此）。
    filePath: (name) => fs.realpathSync.native(path.join(mediaRoot, name)),
    dispose: () => fs.rmSync(mediaRoot, { recursive: true, force: true }),
  };
}

function seedResumePoint(harness, name, positionMs, durationMs) {
  harness.store.upsert({
    path: harness.filePath(name),
    name,
    positionMs,
    durationMs,
    updatedAt: 0,
    playCount: 1,
    lastDeviceId: "seed",
  });
}

async function captureTimeouts(run) {
  const original = globalThis.setTimeout;
  const captured = [];
  globalThis.setTimeout = (fn, ms) => {
    captured.push({ fn, ms });
    return { unref() {}, ref() {} };
  };
  try {
    await run();
  } finally {
    globalThis.setTimeout = original;
  }
  return captured;
}

test("isCastControlAction：只接受已知控制指令", () => {
  for (const action of ["pause", "resume", "stop", "seek", "volume"]) {
    assert.equal(isCastControlAction(action), true);
  }
  for (const action of ["", "play", "STOP", "unknown"]) {
    assert.equal(isCastControlAction(action), false);
  }
});

test("resolveCastStartTimeoutMs：缺省、非法与上下界钳制", () => {
  const original = process.env.CAST_START_TIMEOUT_MS;
  try {
    delete process.env.CAST_START_TIMEOUT_MS;
    assert.equal(resolveCastStartTimeoutMs(), DEFAULT_CAST_START_TIMEOUT_MS);
    process.env.CAST_START_TIMEOUT_MS = "abc";
    assert.equal(resolveCastStartTimeoutMs(), DEFAULT_CAST_START_TIMEOUT_MS);
    process.env.CAST_START_TIMEOUT_MS = "1";
    assert.equal(resolveCastStartTimeoutMs(), MIN_CAST_START_TIMEOUT_MS);
    process.env.CAST_START_TIMEOUT_MS = "999999";
    assert.equal(resolveCastStartTimeoutMs(), MAX_CAST_START_TIMEOUT_MS);
    process.env.CAST_START_TIMEOUT_MS = "30000";
    assert.equal(resolveCastStartTimeoutMs(), 30000);
  } finally {
    if (original === undefined) delete process.env.CAST_START_TIMEOUT_MS;
    else process.env.CAST_START_TIMEOUT_MS = original;
  }
});

test("bind：同步挂载 devices 4 个与 dlna 5 个回调", () => {
  const harness = createHarness();
  try {
    harness.coordinator.bind();
    const handlers = [
      harness.devices.onDevicesChanged,
      harness.devices.onTvStatus,
      harness.devices.onDeviceError,
      harness.devices.onPlaybackEnded,
      harness.dlna.onDevicesChanged,
      harness.dlna.onTvStatus,
      harness.dlna.onDeviceError,
      harness.dlna.onDeviceRemoved,
      harness.dlna.onPlaybackEnded,
    ];
    assert.equal(handlers.filter((handler) => typeof handler === "function").length, 9);
    harness.dlna.onTvStatus("d1", { state: "playing", positionMs: 1000, durationMs: 2000 });
    assert.ok(harness.broadcasts.some((payload) => payload.type === "tvStatus" && payload.deviceId === "d1"));
    harness.dlna.onDeviceError("d1", "设备离线");
    assert.ok(harness.broadcasts.some((payload) => payload.type === "error" && payload.message === "设备离线"));
  } finally {
    harness.dispose();
  }
});

test("castEpoch：旧投屏异步返回后静默放弃，不覆盖新投屏", async () => {
  const harness = createHarness();
  try {
    harness.dlna.online.add("d1");
    let gateResolve;
    const gate = new Promise((resolve) => {
      gateResolve = resolve;
    });
    let call = 0;
    harness.dlna.setPlayImpl(async () => {
      call += 1;
      if (call === 1) await gate;
    });
    const first = harness.coordinator.castToDevice("d1", "a.mp4", { resume: false, subtitleMode: "off" });
    await sleep(30);
    const second = await harness.coordinator.castToDevice("d1", "b.mp4", { resume: false, subtitleMode: "off" });
    gateResolve();
    const firstResult = await first;
    assert.equal(firstResult, null);
    assert.equal(second.actualRelPath, "b.mp4");
    assert.equal(harness.history.getActiveView("d1").title, "b.mp4");
    assert.equal(harness.dlna.stopCalls(), 0);
  } finally {
    harness.dispose();
  }
});

test("pendingSeeks：playing 只消费一次并立即删除", async () => {
  const harness = createHarness();
  try {
    harness.devices.online.add("app1");
    seedResumePoint(harness, "a.mp4", 60_000, 600_000);
    const result = await harness.coordinator.castToDevice("app1", "a.mp4", { subtitleMode: "off" });
    assert.equal(result.resumePositionMs, 60_000);
    harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 0, durationMs: 600_000 });
    harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 1000, durationMs: 600_000 });
    const seeks = harness.devices.controlCalls.filter((call) => call.action === "seek");
    assert.equal(seeks.length, 1);
    assert.equal(seeks[0].positionMs, 60_000);
  } finally {
    harness.dispose();
  }
});

test("pendingSeeks：stop 控制立即清除未消费的续播定位", async () => {
  const harness = createHarness();
  try {
    harness.devices.online.add("app1");
    seedResumePoint(harness, "a.mp4", 60_000, 600_000);
    await harness.coordinator.castToDevice("app1", "a.mp4", { subtitleMode: "off" });
    await harness.coordinator.control("app1", "stop");
    harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 0, durationMs: 600_000 });
    assert.equal(harness.devices.controlCalls.filter((call) => call.action === "seek").length, 0);
    assert.equal(harness.history.getActiveView("app1"), null);
  } finally {
    harness.dispose();
  }
});

test("armCastStartTimeout：超时后停止回放并提示", async () => {
  const harness = createHarness();
  const original = process.env.CAST_START_TIMEOUT_MS;
  try {
    harness.devices.online.add("app1");
    process.env.CAST_START_TIMEOUT_MS = "1";
    const captured = await captureTimeouts(async () => {
      await harness.coordinator.castToDevice("app1", "a.mp4", { resume: false, subtitleMode: "off" });
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].ms, MIN_CAST_START_TIMEOUT_MS);
    assert.equal(harness.history.getActiveView("app1").title, "a.mp4");
    captured[0].fn();
    assert.equal(harness.history.getActiveView("app1"), null);
    assert.equal(harness.devices.controlCalls.filter((call) => call.action === "stop").length, 1);
    assert.ok(
      harness.broadcasts.some(
        (payload) =>
          payload.type === "error" && payload.message === "投屏启动超时（电视未在 5 秒内开始播放），已自动结束本次投屏",
      ),
    );
  } finally {
    if (original === undefined) delete process.env.CAST_START_TIMEOUT_MS;
    else process.env.CAST_START_TIMEOUT_MS = original;
    harness.dispose();
  }
});

test("armCastStartTimeout：及时进入 playing 后不再误触发", async () => {
  const harness = createHarness();
  const original = process.env.CAST_START_TIMEOUT_MS;
  try {
    harness.devices.online.add("app1");
    process.env.CAST_START_TIMEOUT_MS = "1";
    const captured = await captureTimeouts(async () => {
      await harness.coordinator.castToDevice("app1", "a.mp4", { resume: false, subtitleMode: "off" });
    });
    assert.equal(captured.length, 1);
    harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 1000, durationMs: 600_000 });
    const stopsBefore = harness.devices.controlCalls.filter((call) => call.action === "stop").length;
    captured[0].fn();
    assert.equal(harness.devices.controlCalls.filter((call) => call.action === "stop").length, stopsBefore);
    assert.equal(harness.history.getActiveView("app1").title, "a.mp4");
  } finally {
    if (original === undefined) delete process.env.CAST_START_TIMEOUT_MS;
    else process.env.CAST_START_TIMEOUT_MS = original;
    harness.dispose();
  }
});

test("cleanupDeviceState：清理定时器、挂起 seek 与队列", async () => {
  const harness = createHarness();
  try {
    harness.dlna.online.add("d1");
    await harness.coordinator.queueAdd("d1", { path: "a.mp4", subtitleMode: "off" });
    await harness.coordinator.queueAdd("d1", { path: "b.mp4", subtitleMode: "off" });
    assert.equal(harness.coordinator.listQueues()[0].items.length, 2);
    harness.coordinator.cleanupDeviceState("d1");
    assert.deepEqual(harness.coordinator.listQueues(), []);
    assert.equal(harness.history.getActiveView("d1"), null);
    assert.equal(harness.broadcasts.filter((payload) => payload.type === "devices").length > 0, true);
  } finally {
    harness.dispose();
  }
});

test("onPlaybackEnded：驱动队列自动连播下一项", async () => {
  const original = process.env.DLNA_AUTO_NEXT_DELAY_MS;
  process.env.DLNA_AUTO_NEXT_DELAY_MS = "1";
  const harness = createHarness();
  try {
    harness.coordinator.bind();
    harness.dlna.online.add("d1");
    await harness.coordinator.queueAdd("d1", { path: "a.mp4", subtitleMode: "off" });
    harness.coordinator.handleTvStatus("d1", { state: "playing", positionMs: 0, durationMs: 1000 });
    await harness.coordinator.queueAdd("d1", { path: "b.mp4", subtitleMode: "off" });
    harness.dlna.onPlaybackEnded("d1");
    await sleep(120);
    assert.equal(harness.dlna.playCalls.length, 2);
    assert.equal(harness.dlna.playCalls[1].args[2], "b.mp4");
    assert.equal(harness.coordinator.listQueues()[0].currentIndex, 1);
  } finally {
    if (original === undefined) delete process.env.DLNA_AUTO_NEXT_DELAY_MS;
    else process.env.DLNA_AUTO_NEXT_DELAY_MS = original;
    harness.dispose();
  }
});

test("实例隔离：两个协调器状态互不串扰", async () => {
  const one = createHarness();
  const two = createHarness();
  try {
    one.devices.online.add("app1");
    await one.coordinator.castToDevice("app1", "a.mp4", { subtitleMode: "off" });
    assert.equal(one.history.getActiveView("app1").title, "a.mp4");
    assert.equal(two.history.getActiveView("app1"), null);
    assert.deepEqual(two.coordinator.listQueues(), []);
    two.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 0, durationMs: 1000 });
    assert.equal(two.devices.controlCalls.length, 0);
  } finally {
    one.dispose();
    two.dispose();
  }
});

test("cast：参数与路径错误文案保持不变", async () => {
  const harness = createHarness();
  try {
    harness.devices.online.add("app1");
    const notify = () => {};
    await assert.rejects(
      () => harness.coordinator.castToDevice("app1", "../evil.mp4", { subtitleMode: "off" }),
      (error) => error instanceof ConsoleActionError && error.message === "路径非法",
    );
    // 与重构前一致：resolveWithinReal 先做 realpath，不存在的文件同样按“路径非法”拦截。
    await assert.rejects(
      () => harness.coordinator.castToDevice("app1", "missing.mp4", { subtitleMode: "off" }),
      (error) => error instanceof ConsoleActionError && error.message === "路径非法",
    );
    await assert.rejects(
      () => harness.coordinator.castToDevice("app1", "folder", { subtitleMode: "off" }),
      (error) => error instanceof ConsoleActionError && error.message === "只能投屏文件",
    );
    await assert.rejects(
      () => harness.coordinator.castToDevice("ghost", "a.mp4", { subtitleMode: "off" }),
      (error) => error instanceof ConsoleActionError && error.message === "设备不存在",
    );
    await assert.rejects(
      () => harness.coordinator.cast("app1", { path: "a.mp4", subtitleMode: "bogus" }, notify),
      (error) => error instanceof ConsoleActionError && error.message === "未知字幕模式",
    );
    await assert.rejects(
      () => harness.coordinator.cast("app1", { path: "a.mp4", subtitleTrack: "bogus" }, notify),
      (error) => error instanceof ConsoleActionError && error.message === "字幕轨标识非法",
    );
    await assert.rejects(
      () => harness.coordinator.cast("app1", { path: "a.mp4", audioTrack: "bogus" }, notify),
      (error) => error instanceof ConsoleActionError && error.message === "音轨标识非法",
    );
  } finally {
    harness.dispose();
  }
});

test("control：音量与未知设备文案保持不变", async () => {
  const harness = createHarness();
  try {
    harness.devices.online.add("app1");
    harness.dlna.online.add("d1");
    await assert.rejects(
      () => harness.coordinator.control("app1", "volume", undefined, 10),
      (error) => error instanceof ConsoleActionError && error.message === "casthub 设备不支持音量控制",
    );
    await assert.rejects(
      () => harness.coordinator.control("ghost", "stop"),
      (error) => error instanceof ConsoleActionError && error.message === "设备不存在",
    );
    harness.dlna.setControlImpl(async () => {
      throw new Error("boom");
    });
    const originalError = console.error;
    const logged = [];
    console.error = (...args) => logged.push(args);
    try {
      await assert.rejects(
        () => harness.coordinator.control("d1", "volume", undefined, 10),
        (error) => error instanceof ConsoleActionError && error.message === "音量控制失败（设备可能不支持）",
      );
    } finally {
      console.error = originalError;
    }
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], "[console-ws] 音量控制失败:");
  } finally {
    harness.dispose();
  }
});

test("queueAdd：字幕轨与音轨标识校验文案保持不变", async () => {
  const harness = createHarness();
  try {
    harness.dlna.online.add("d1");
    await assert.rejects(
      () => harness.coordinator.queueAdd("d1", { path: "a.mp4", subtitleTrack: "bogus" }),
      (error) => error instanceof ConsoleActionError && error.message === "字幕轨标识非法",
    );
    await assert.rejects(
      () => harness.coordinator.queueAdd("d1", { path: "a.mp4", audioTrack: "bogus" }),
      (error) => error instanceof ConsoleActionError && error.message === "音轨标识非法",
    );
    await assert.rejects(
      () => harness.coordinator.queueAdd("d1", { path: "missing.mp4" }),
      (error) => error instanceof ConsoleActionError && error.message === "文件不存在",
    );
  } finally {
    harness.dispose();
  }
});

async function withQueueDelay(delay, run) {
  const original = process.env.QUEUE_AUTO_NEXT_DELAY_MS;
  process.env.QUEUE_AUTO_NEXT_DELAY_MS = String(delay);
  try {
    await run();
  } finally {
    if (original === undefined) delete process.env.QUEUE_AUTO_NEXT_DELAY_MS;
    else process.env.QUEUE_AUTO_NEXT_DELAY_MS = original;
  }
}

test("TV App 队列：devices.onPlaybackEnded 驱动自动连播下一项", async () => {
  await withQueueDelay(1, async () => {
    const harness = createHarness();
    try {
      harness.coordinator.bind();
      harness.devices.online.add("app1");
      await harness.coordinator.queueAdd("app1", { path: "a.mp4", subtitleMode: "off" });
      harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 0, durationMs: 1000 });
      await harness.coordinator.queueAdd("app1", { path: "b.mp4", subtitleMode: "off" });
      assert.equal(harness.devices.playCalls.length, 1);
      // TV App 通过 status 精确上报自然播完，设备通道回调驱动队列跳下一项。
      harness.devices.onPlaybackEnded("app1");
      await sleep(150);
      assert.equal(harness.devices.playCalls.length, 2);
      assert.ok(harness.devices.playCalls[1].url.includes("b.mp4"));
      assert.equal(harness.coordinator.listQueues()[0].currentIndex, 1);
    } finally {
      harness.dispose();
    }
  });
});

test("endReason=manual：进度 98% 也不跳下一项，队列转 paused", async () => {
  await withQueueDelay(1, async () => {
    const harness = createHarness();
    try {
      harness.coordinator.bind();
      harness.devices.online.add("app1");
      await harness.coordinator.queueAdd("app1", { path: "a.mp4", subtitleMode: "off" });
      harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 0, durationMs: 10_000 });
      await harness.coordinator.queueAdd("app1", { path: "b.mp4", subtitleMode: "off" });
      harness.coordinator.handleTvStatus("app1", {
        state: "idle",
        positionMs: 9800,
        durationMs: 10_000,
        endReason: "manual",
      });
      const view = harness.coordinator.listQueues()[0];
      assert.equal(view.state, "paused");
      assert.equal(view.currentIndex, 0);
      await sleep(150);
      assert.equal(harness.devices.playCalls.length, 1);
    } finally {
      harness.dispose();
    }
  });
});

test("切集倒计时期间 endReason=manual：取消切集转 paused 且不下发下一项", async () => {
  await withQueueDelay(300, async () => {
    const harness = createHarness();
    try {
      harness.coordinator.bind();
      harness.devices.online.add("app1");
      await harness.coordinator.queueAdd("app1", { path: "a.mp4", subtitleMode: "off" });
      harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 0, durationMs: 1000 });
      await harness.coordinator.queueAdd("app1", { path: "b.mp4", subtitleMode: "off" });
      harness.devices.onPlaybackEnded("app1");
      assert.equal(harness.coordinator.listQueues()[0].state, "switching");
      // 倒计时尚未到点，用户按遥控器返回。
      harness.coordinator.handleTvStatus("app1", {
        state: "idle",
        positionMs: 0,
        durationMs: 0,
        endReason: "manual",
      });
      const view = harness.coordinator.listQueues()[0];
      assert.equal(view.state, "paused");
      assert.equal(view.currentIndex, 0);
      await sleep(450);
      assert.equal(harness.devices.playCalls.length, 1);
      assert.equal(harness.coordinator.listQueues()[0].state, "paused");
    } finally {
      harness.dispose();
    }
  });
});

test("queueClear：TV App 播放中清空队列会调用 devices.control(stop)", async () => {
  const harness = createHarness();
  try {
    harness.coordinator.bind();
    harness.devices.online.add("app1");
    await harness.coordinator.queueAdd("app1", { path: "a.mp4", subtitleMode: "off" });
    harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 0, durationMs: 1000 });
    await harness.coordinator.queueClear("app1");
    const stops = harness.devices.controlCalls.filter((call) => call.action === "stop");
    assert.equal(stops.length, 1);
    assert.equal(stops[0].deviceId, "app1");
    assert.deepEqual(harness.coordinator.listQueues(), []);
  } finally {
    harness.dispose();
  }
});

test("普通 cast：TV App 有队列时先预检并清空旧队列", async () => {
  const harness = createHarness();
  try {
    harness.coordinator.bind();
    harness.devices.online.add("app1");
    await harness.coordinator.queueAdd("app1", { path: "a.mp4", subtitleMode: "off" });
    harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 0, durationMs: 1000 });
    await harness.coordinator.queueAdd("app1", { path: "b.mp4", subtitleMode: "off" });
    assert.equal(harness.coordinator.listQueues()[0].items.length, 2);
    const result = await harness.coordinator.cast("app1", { path: "b.mp4", subtitleMode: "off" }, () => {});
    assert.ok(result);
    assert.deepEqual(harness.coordinator.listQueues(), []);
    assert.ok(harness.devices.playCalls[harness.devices.playCalls.length - 1].url.includes("b.mp4"));
  } finally {
    harness.dispose();
  }
});

// ---- 多根目录：投屏签名、跨根篡改拦截、跨根队列与历史反算 ----

const mediaRootsModule = require("../dist/media-roots.js");
const securityModule = require("../dist/security.js");

function createMultiRootHarness() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-coord-multi-"));
  const rootADir = path.join(base, "rootA");
  const rootBDir = path.join(base, "rootB");
  fs.mkdirSync(rootADir, { recursive: true });
  fs.mkdirSync(rootBDir, { recursive: true });
  fs.writeFileSync(path.join(rootADir, "a.mp4"), "");
  fs.writeFileSync(path.join(rootBDir, "b.mp4"), "");
  const specs = mediaRootsModule.normalizeMediaDirSpecs([rootADir, rootBDir], base);
  const registry = new mediaRootsModule.MediaRootRegistry(
    specs.map((spec) => ({ ...spec, realPath: fs.realpathSync.native(spec.path) })),
    [],
    true,
  );
  const store = createMemoryStore();
  const history = new HistoryRecorder(store);
  const devices = createDevicesMock();
  const dlna = createDlnaMock();
  const broadcasts = [];
  const plannerCtx = {
    mediaRoot: registry.primaryRoot.path,
    realMediaRoot: registry.primaryRoot.realPath,
    publicBaseUrl: BASE_URL,
    mediaSigningKey: SIGNING_KEY,
    embeddedCacheDir: path.join(base, ".embedded-cache"),
    mediaRoots: registry,
  };
  const coordinator = createCastCoordinator({
    devices,
    dlna,
    history,
    mediaRoot: registry.primaryRoot.path,
    realMediaRoot: registry.primaryRoot.realPath,
    mediaRoots: registry,
    plannerCtx,
    publicBaseUrl: BASE_URL,
    mediaSigningKey: SIGNING_KEY,
    historyRelPath: (filePath) => registry.toVirtualPath(filePath),
    emit: {
      broadcast: (payload) => broadcasts.push(payload),
      broadcastDevices: () => broadcasts.push({ type: "devices" }),
      broadcastHistory: () => broadcasts.push({ type: "history" }),
    },
  });
  return {
    coordinator,
    devices,
    dlna,
    history,
    store,
    broadcasts,
    registry,
    specs,
    base,
    rootADir,
    rootBDir,
    virtualA: "~" + specs[0].id + "/a.mp4",
    virtualB: "~" + specs[1].id + "/b.mp4",
    dispose: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

function parseMediaUrl(url) {
  const parsed = new URL(url);
  const expires = Number(parsed.searchParams.get("expires"));
  const sig = parsed.searchParams.get("sig") ?? "";
  const relativePath = decodeURIComponent(parsed.pathname.replace(/^\/media\//, ""));
  return { relativePath, expires, sig };
}

test("多根：castToDevice 用 ~rootB 虚拟路径签名，跨根篡改无法通过校验", async () => {
  const harness = createMultiRootHarness();
  try {
    harness.devices.online.add("app1");
    const result = await harness.coordinator.castToDevice("app1", harness.virtualB, { subtitleMode: "off" });
    assert.equal(result.actualRelPath, harness.virtualB);
    const call = harness.devices.playCalls[0];
    const parsed = parseMediaUrl(call.url);
    assert.equal(parsed.relativePath, harness.virtualB);
    assert.equal(securityModule.verifyMediaPath(SIGNING_KEY, parsed.relativePath, parsed.expires, parsed.sig), true);
    // 把路径换成另一根的同名文件，签名必须失效
    const tampered = parsed.relativePath.replace(/b\.mp4$/, "a.mp4");
    assert.equal(securityModule.verifyMediaPath(SIGNING_KEY, tampered, parsed.expires, parsed.sig), false);
    // 跨根路径越界仍按既有文案拒绝
    await assert.rejects(
      () => harness.coordinator.castToDevice("app1", "~" + harness.specs[0].id + "/../b.mp4", { subtitleMode: "off" }),
      (error) => error instanceof ConsoleActionError && error.message === "路径非法",
    );
  } finally {
    harness.dispose();
  }
});

test("多根：跨根队列第一集结束后自动连播第二根的视频", async () => {
  await withQueueDelay(1, async () => {
    const harness = createMultiRootHarness();
    try {
      harness.coordinator.bind();
      harness.devices.online.add("app1");
      await harness.coordinator.queueAdd("app1", { path: harness.virtualA, subtitleMode: "off" });
      harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 0, durationMs: 1000 });
      await harness.coordinator.queueAdd("app1", { path: harness.virtualB, subtitleMode: "off" });
      assert.equal(harness.devices.playCalls.length, 1);
      assert.equal(parseMediaUrl(harness.devices.playCalls[0].url).relativePath, harness.virtualA);
      harness.devices.onPlaybackEnded("app1");
      await sleep(150);
      assert.equal(harness.devices.playCalls.length, 2);
      assert.equal(parseMediaUrl(harness.devices.playCalls[1].url).relativePath, harness.virtualB);
      const queue = harness.coordinator.listQueues()[0];
      assert.equal(queue.currentIndex, 1);
      assert.deepEqual(
        queue.items.map((item) => item.path),
        [harness.virtualA, harness.virtualB],
      );
    } finally {
      harness.dispose();
    }
  });
});

test("多根：listHistory 对两根下的记录反算各自虚拟路径", async () => {
  const harness = createMultiRootHarness();
  try {
    harness.devices.online.add("app1");
    harness.dlna.online.add("d1");
    await harness.coordinator.castToDevice("app1", harness.virtualA, { subtitleMode: "off" });
    harness.coordinator.handleTvStatus("app1", { state: "playing", positionMs: 10_000, durationMs: 600_000 });
    await harness.coordinator.castToDevice("d1", harness.virtualB, { subtitleMode: "off" });
    harness.coordinator.handleTvStatus("d1", { state: "playing", positionMs: 10_000, durationMs: 600_000 });
    const rows = harness.coordinator.listHistory();
    const byRel = new Map(rows.map((row) => [row.relPath, row]));
    assert.ok(byRel.has(harness.virtualA));
    assert.ok(byRel.has(harness.virtualB));
    assert.equal(byRel.get(harness.virtualA).name, "a.mp4");
    assert.equal(byRel.get(harness.virtualB).name, "b.mp4");
    assert.equal(rows.length, 2);
  } finally {
    harness.dispose();
  }
});
