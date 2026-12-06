// 多根目录注册表单元测试：只覆盖纯逻辑与临时目录，不启动服务、不访问网络。
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const mediaRoots = require("../dist/media-roots.js");
const { readConfigFile, resolveServerConfig } = require("../dist/index.js");

const {
  MAX_MEDIA_ROOTS,
  ROOT_ID_PATTERN,
  MediaRootRegistry,
  createSingleMediaRootRegistry,
  deriveRootId,
  loadMediaRootRegistry,
  normalizeMediaDirSpecs,
  parseMediaDirsEnv,
} = mediaRoots;

const IS_WINDOWS = process.platform === "win32";
const WORK_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "casthub-media-roots-"));
const created = [WORK_ROOT];

function tempDir(name) {
  const dir = path.join(WORK_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function withEnv(vars, run) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    const value = vars[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const key of Object.keys(saved)) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test.after(() => {
  for (const dir of created.reverse()) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结论
    }
  }
});

test("deriveRootId：同一路径稳定且符合 ROOT_ID_PATTERN", () => {
  const dir = tempDir("Movies");
  const first = deriveRootId(dir);
  const second = deriveRootId(dir);
  assert.equal(first, second);
  assert.match(first, ROOT_ID_PATTERN);
  assert.ok(first.startsWith("movies_"), first);
  assert.equal(first.length, "movies_".length + 8);
  // 末尾分隔符不影响结果
  assert.equal(deriveRootId(dir + path.sep), first);
});

test("deriveRootId：中文目录名回退 root_<8位hex>", () => {
  const dir = tempDir("电影");
  const id = deriveRootId(dir);
  assert.match(id, /^root_[0-9a-f]{8}$/);
});

test("deriveRootId：与 mediaDirs 数组顺序无关", () => {
  const a = tempDir("alpha");
  const b = tempDir("beta");
  const specs1 = normalizeMediaDirSpecs([a, b], WORK_ROOT);
  const specs2 = normalizeMediaDirSpecs([b, a], WORK_ROOT);
  assert.equal(specs1[0].id, specs2[1].id);
  assert.equal(specs1[1].id, specs2[0].id);
});

test("deriveRootId：Windows 下大小写不同视为同一根", () => {
  if (!IS_WINDOWS) return;
  assert.equal(deriveRootId("C:\\Movies"), deriveRootId("c:\\movies"));
});

test("normalizeMediaDirSpecs：非法显式 id 抛错", () => {
  const dir = tempDir("id-check");
  assert.throws(() => normalizeMediaDirSpecs([{ id: "Bad", path: dir }], WORK_ROOT), /根目录 ID 非法/);
  assert.throws(() => normalizeMediaDirSpecs([{ id: "../evil", path: dir }], WORK_ROOT), /根目录 ID 非法/);
  assert.throws(() => normalizeMediaDirSpecs([{ id: "a".repeat(33), path: dir }], WORK_ROOT), /根目录 ID 非法/);
});

test("normalizeMediaDirSpecs：重复 id / 重复路径抛错", () => {
  const a = tempDir("dup-a");
  const b = tempDir("dup-b");
  assert.throws(
    () =>
      normalizeMediaDirSpecs(
        [
          { id: "same", path: a },
          { id: "same", path: b },
        ],
        WORK_ROOT,
      ),
    /重复的根目录 ID/,
  );
  // 显式不同 id、同一目录：必须被路径去重拦下（否则两个根指向同一块盘）
  assert.throws(
    () =>
      normalizeMediaDirSpecs(
        [
          { id: "one", path: a },
          { id: "two", path: a + path.sep },
        ],
        WORK_ROOT,
      ),
    /包含重复目录/,
  );
  if (IS_WINDOWS) {
    assert.throws(
      () =>
        normalizeMediaDirSpecs(
          [
            { id: "one", path: a },
            { id: "two", path: a.toUpperCase() },
          ],
          WORK_ROOT,
        ),
      /包含重复目录/,
    );
  }
});

test("normalizeMediaDirSpecs：相对路径按 baseDir 解析且 name 缺省取目录名", () => {
  const specs = normalizeMediaDirSpecs(["rel/movies"], WORK_ROOT);
  assert.equal(specs[0].path, path.resolve(WORK_ROOT, "rel/movies"));
  assert.equal(specs[0].name, "movies");
  assert.match(specs[0].id, ROOT_ID_PATTERN);
  const named = normalizeMediaDirSpecs([{ path: "rel/movies", name: "  我的电影  " }], WORK_ROOT);
  assert.equal(named[0].name, "我的电影");
});

test("normalizeMediaDirSpecs：空数组 / 超上限 / 空路径 / NUL 抛错", () => {
  assert.throws(() => normalizeMediaDirSpecs([], WORK_ROOT), /不能为空/);
  const many = Array.from({ length: MAX_MEDIA_ROOTS + 1 }, (_item, index) => "d" + index);
  assert.throws(() => normalizeMediaDirSpecs(many, WORK_ROOT), /最多支持/);
  assert.throws(() => normalizeMediaDirSpecs(["   "], WORK_ROOT), /路径不能为空/);
  assert.throws(() => normalizeMediaDirSpecs(["bad\0path"], WORK_ROOT), /非法空字符/);
});

test("parseMediaDirsEnv：JSON 数组支持字符串与对象混用", () => {
  const parsed = parseMediaDirsEnv(JSON.stringify([{ path: "D:\\Movies", id: "movies" }, "E:\\TV"]));
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], { path: "D:\\Movies", id: "movies" });
  assert.equal(parsed[1], "E:\\TV");
});

test("parseMediaDirsEnv：JSON 非法 / 空数组 / 缺 path 抛错", () => {
  assert.throws(() => parseMediaDirsEnv("[not json"), /不是合法的 JSON/);
  assert.throws(() => parseMediaDirsEnv("[]"), /非空数组/);
  assert.throws(() => parseMediaDirsEnv('[{"id":"x"}]'), /缺少 path 字符串/);
});

test("parseMediaDirsEnv：原生分隔符格式（Windows 不误切盘符）", () => {
  if (IS_WINDOWS) {
    const parsed = parseMediaDirsEnv("C:\\Videos; D:\\Movies ;;");
    assert.deepEqual(parsed, ["C:\\Videos", "D:\\Movies"]);
  } else {
    const parsed = parseMediaDirsEnv("/srv/a:/srv/b::");
    assert.deepEqual(parsed, ["/srv/a", "/srv/b"]);
  }
  assert.deepEqual(parseMediaDirsEnv("   "), []);
});

test("readConfigFile：mediaDirs 相对路径按 configDir 解析，非法时抛错", () => {
  const configDir = tempDir("config-dirs");
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ mediaDirs: [{ path: "a", name: "A" }, "b"] }),
    "utf8",
  );
  const config = readConfigFile(configDir);
  assert.equal(config.mediaDirs.length, 2);
  assert.equal(config.mediaDirs[0].path, path.join(configDir, "a"));
  assert.equal(config.mediaDirs[1].path, path.join(configDir, "b"));
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ mediaDirs: [] }), "utf8");
  assert.throws(() => readConfigFile(configDir), /mediaDirs 必须是非空数组/);
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ mediaDirs: ["ok", ""] }), "utf8");
  assert.throws(() => readConfigFile(configDir), /mediaDirs 配置无效/);
});

test("resolveServerConfig：五级优先链", () => {
  const configDir = tempDir("priority");
  const envDirs = tempDir("priority-env-dirs");
  const envDir = tempDir("priority-env-dir");
  const fileDir = tempDir("priority-file-dir");
  const fallbackDir = tempDir("priority-fallback");
  const fallbackDirs = tempDir("priority-fallback-dirs");

  // config.json 同时含 mediaDir 与 mediaDirs：mediaDirs 必须胜出
  const bothInFile = { mediaDir: fileDir, mediaDirs: [{ path: "a", name: "A" }, "b"] };
  fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(bothInFile), "utf8");
  const fileDirsB = path.join(configDir, "b");

  withEnv({ MEDIA_DIRS: envDirs, MEDIA_DIR: envDir }, () => {
    const resolved = resolveServerConfig({ mediaDir: fallbackDir }, configDir);
    assert.equal(resolved.mediaDirs.length, 1);
    assert.equal(resolved.mediaDirs[0].path, path.resolve(envDirs));
    assert.equal(resolved.mediaDir, path.resolve(envDirs));
  });

  withEnv({ MEDIA_DIRS: undefined, MEDIA_DIR: envDir }, () => {
    const resolved = resolveServerConfig({ mediaDir: fallbackDir }, configDir);
    assert.equal(resolved.mediaDirs[0].path, path.resolve(envDir));
  });

  withEnv({ MEDIA_DIRS: undefined, MEDIA_DIR: undefined }, () => {
    // config.json 同时含 mediaDir 与 mediaDirs 时，mediaDirs 胜出
    const fromFile = resolveServerConfig({ mediaDir: fallbackDir }, configDir);
    assert.equal(fromFile.mediaDirs.length, 2);
    assert.equal(fromFile.mediaDirs[0].path, path.join(configDir, "a"));
    assert.equal(fromFile.mediaDirs[1].path, fileDirsB);
    assert.equal(fromFile.mediaDir, path.join(configDir, "a"));

    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ mediaDir: "file-only" }), "utf8");
    const mediaDirOnly = resolveServerConfig({ mediaDir: fallbackDir }, configDir);
    assert.equal(mediaDirOnly.mediaDirs[0].path, path.join(configDir, "file-only"));

    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({}), "utf8");
    const fromArgs = resolveServerConfig({ mediaDir: fallbackDir, mediaDirs: [fallbackDirs] }, configDir);
    assert.equal(fromArgs.mediaDirs[0].path, fallbackDirs);

    const single = resolveServerConfig({ mediaDir: fallbackDir }, configDir);
    assert.equal(single.mediaDirs[0].path, fallbackDir);
  });
});

test("单根兼容：isMultiRoot=false 且虚拟路径不带 ~ 前缀", async () => {
  const mediaRoot = tempDir("single-root");
  fs.mkdirSync(path.join(mediaRoot, "sub"), { recursive: true });
  fs.writeFileSync(path.join(mediaRoot, "sub", "a.mp4"), "x");
  const registry = createSingleMediaRootRegistry(mediaRoot);
  assert.equal(registry.isMultiRoot, false);
  assert.equal(registry.roots.length, 1);
  assert.equal(registry.offlineRoots.length, 0);
  assert.equal(registry.formatVirtualPath(registry.primaryRoot.id, "sub/a.mp4"), "sub/a.mp4");
  assert.equal(registry.formatVirtualPath(registry.primaryRoot.id, ""), "");
  const empty = registry.resolveLexical("");
  assert.ok(empty);
  assert.equal(empty.relativePath, "");
  assert.equal(empty.virtualPath, "");
  const nested = registry.resolveLexical("sub/a.mp4");
  assert.ok(nested);
  assert.equal(nested.targetPath, path.join(mediaRoot, "sub", "a.mp4"));
  assert.equal(nested.virtualPath, "sub/a.mp4");
  // 词法与真实路径双重越界拦截
  assert.equal(registry.resolveLexical("../escape.mp4"), null);
  assert.equal(await registry.resolveReal("../escape.mp4"), null);
  assert.equal(await registry.resolveReal("missing.mp4"), null);
  const real = await registry.resolveReal("sub/a.mp4");
  assert.ok(real);
  assert.equal(real.virtualPath, "sub/a.mp4");
  assert.equal(registry.toVirtualPath(path.join(mediaRoot, "sub", "a.mp4")), "sub/a.mp4");
  assert.equal(registry.toVirtualPath(path.join(WORK_ROOT, "outside.mp4")), null);
});

test("多根：虚拟路径解析、空路径拒绝、旧路径回退主根", () => {
  const rootA = tempDir("multi-a");
  const rootB = tempDir("multi-b");
  fs.mkdirSync(path.join(rootA, "sub"), { recursive: true });
  fs.writeFileSync(path.join(rootA, "sub", "a.mp4"), "x");
  fs.writeFileSync(path.join(rootA, "legacy.mp4"), "x");
  fs.writeFileSync(path.join(rootB, "b.mp4"), "x");
  const specs = normalizeMediaDirSpecs([rootA, rootB], WORK_ROOT);
  const registry = new MediaRootRegistry(
    specs.map((spec) => ({ ...spec, realPath: fs.realpathSync(spec.path) })),
    [],
    true,
  );
  assert.equal(registry.isMultiRoot, true);
  const [specA, specB] = specs;
  const viaVirtual = registry.resolveLexical("~" + specB.id + "/b.mp4");
  assert.ok(viaVirtual);
  assert.equal(viaVirtual.root.id, specB.id);
  assert.equal(viaVirtual.targetPath, path.join(rootB, "b.mp4"));
  assert.equal(viaVirtual.virtualPath, "~" + specB.id + "/b.mp4");
  // 多根模式下空路径不再隐式指向第一根
  assert.equal(registry.resolveLexical(""), null);
  // 旧客户端无前缀路径回退主根
  const legacy = registry.resolveLexical("legacy.mp4");
  assert.ok(legacy);
  assert.equal(legacy.root.id, specA.id);
  // 未知根 ID / 非法根 ID / 跨根越界
  assert.equal(registry.resolveLexical("~unknown_00000000/x.mp4"), null);
  assert.equal(registry.resolveLexical("~Bad/x.mp4"), null);
  assert.equal(registry.resolveLexical("~" + specA.id + "/../b.mp4"), null);
  // 绝对路径入参与反算
  const abs = registry.resolveLexical(path.join(rootB, "b.mp4"));
  assert.ok(abs);
  assert.equal(abs.root.id, specB.id);
  assert.equal(registry.toVirtualPath(path.join(rootB, "b.mp4")), "~" + specB.id + "/b.mp4");
  assert.equal(registry.toVirtualPath(path.join(WORK_ROOT, "nope.mp4")), null);
});

test("多根：嵌套根优先匹配最长根", () => {
  const outer = tempDir("nest-outer");
  const inner = path.join(outer, "inner");
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, "movie.mp4"), "x");
  const specs = normalizeMediaDirSpecs([outer, inner], WORK_ROOT);
  const registry = new MediaRootRegistry(
    specs.map((spec) => ({ ...spec, realPath: fs.realpathSync(spec.path) })),
    [],
    true,
  );
  const [outerSpec, innerSpec] = specs;
  const abs = registry.resolveLexical(path.join(inner, "movie.mp4"));
  assert.ok(abs);
  assert.equal(abs.root.id, innerSpec.id);
  assert.equal(abs.relativePath, "movie.mp4");
  assert.equal(registry.toVirtualPath(path.join(inner, "movie.mp4")), "~" + innerSpec.id + "/movie.mp4");
  const outerAbs = registry.resolveLexical(path.join(outer, "top.mp4"));
  assert.ok(outerAbs);
  assert.equal(outerAbs.root.id, outerSpec.id);
});

test("安全红线：跨根 junction 逃逸被 resolveReal 拦截", async () => {
  const rootA = tempDir("escape-a");
  const rootB = tempDir("escape-b");
  fs.writeFileSync(path.join(rootB, "secret.mp4"), "secret");
  let linkKind = "";
  try {
    fs.symlinkSync(rootB, path.join(rootA, "junc"), "junction");
    linkKind = "junction";
  } catch {
    try {
      fs.symlinkSync(rootB, path.join(rootA, "junc"), "dir");
      linkKind = "symlink";
    } catch {
      linkKind = "";
    }
  }
  const specs = normalizeMediaDirSpecs([rootA, rootB], WORK_ROOT);
  const registry = new MediaRootRegistry(
    specs.map((spec) => ({ ...spec, realPath: fs.realpathSync(spec.path) })),
    [],
    true,
  );
  const [specA] = specs;
  if (!linkKind) {
    // 无法创建链接时至少验证词法越界与真实路径越界仍然生效
    assert.equal(registry.resolveLexical("~" + specA.id + "/../escape-b/secret.mp4"), null);
    assert.equal(await registry.resolveReal("~" + specA.id + "/../escape-b/secret.mp4"), null);
    return;
  }
  const lexical = registry.resolveLexical("~" + specA.id + "/junc/secret.mp4");
  assert.ok(lexical, "词法层应允许进入根内子路径");
  const real = await registry.resolveReal("~" + specA.id + "/junc/secret.mp4");
  assert.equal(real, null, "跨根 " + linkKind + " 必须被拦截");
});

test("离线盘容错：缺一个根仍启动、不建目录、isMultiRoot 保持 true", async () => {
  const online = tempDir("offline-online");
  const missing = path.join(WORK_ROOT, "offline-missing");
  const specs = normalizeMediaDirSpecs([online, missing], WORK_ROOT);
  const warnings = [];
  const registry = await loadMediaRootRegistry(specs, { onWarning: (message) => warnings.push(message) });
  assert.equal(registry.isMultiRoot, true);
  assert.equal(registry.roots.length, 1);
  assert.equal(registry.offlineRoots.length, 1);
  assert.equal(registry.offlineRoots[0].path, missing);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /媒体目录不可用，已跳过/);
  assert.equal(fs.existsSync(missing), false, "多根模式不得自动创建缺失目录");
  // 离线根不参与虚拟路径解析
  const offlineId = specs.find((spec) => spec.path === missing).id;
  assert.equal(registry.resolveLexical("~" + offlineId + "/x.mp4"), null);
});

test("离线盘容错：全部不可用抛错；单根仍自动建目录", async () => {
  const missingA = path.join(WORK_ROOT, "all-missing-a");
  const missingB = path.join(WORK_ROOT, "all-missing-b");
  const specs = normalizeMediaDirSpecs([missingA, missingB], WORK_ROOT);
  await assert.rejects(loadMediaRootRegistry(specs), /所有媒体目录都不可访问/);
  assert.equal(fs.existsSync(missingA), false);

  const autoCreated = path.join(WORK_ROOT, "auto-created", "nested");
  const singleSpecs = normalizeMediaDirSpecs([autoCreated], WORK_ROOT);
  const registry = await loadMediaRootRegistry(singleSpecs);
  assert.equal(registry.isMultiRoot, false);
  assert.equal(fs.existsSync(autoCreated), true, "单根模式必须保持自动建目录");
  const noCreate = path.join(WORK_ROOT, "no-create");
  const noCreateSpecs = normalizeMediaDirSpecs([noCreate], WORK_ROOT);
  await assert.rejects(loadMediaRootRegistry(noCreateSpecs, { autoCreateSingle: false }));
  assert.equal(fs.existsSync(noCreate), false);
});
