// 外部目录 schema 单元测试：只覆盖纯函数校验与合并逻辑，不启动服务、不访问网络、不读写文件。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const tvApps = require("../dist/tv-apps.js");
const schema = require("../dist/tv-catalog-schema.js");

const { TV_APPS, findTvApp, parseAppRelease, releaseDownloadUrl } = tvApps;
const { mergeCatalogApps, MAX_EXTERNAL_CATALOG_APPS, MAX_EXTERNAL_APP_VARIANTS, ALLOWED_EXTERNAL_ABIS } = schema;

const BUILTIN_IDS = ["casthub", "aerial", "hongguo", "tvbox"];

function variantMeta(overrides) {
  return {
    id: "standard",
    name: "标准版",
    packageName: "com.example.demo",
    ...overrides,
  };
}

function appMeta(overrides) {
  return {
    name: "示例应用",
    packageName: "com.example.demo",
    ...overrides,
  };
}

function catalogWith(id, meta) {
  return { schemaVersion: 1, apps: { [id]: { meta } } };
}

function asset(name, url, extra) {
  return { name, browser_download_url: url, size: 1024, ...extra };
}

test("mergeCatalogApps：catalog 为 null / 空对象 / 只有内置资产时原样返回 4 个内置应用", () => {
  const payloads = [
    null,
    undefined,
    {},
    { apps: {} },
    { apps: [] },
    { schemaVersion: 1, apps: { casthub: { assets: [asset("CastHub-TV.apk", "https://github.com/a/b/x.apk")] } } },
  ];
  for (const payload of payloads) {
    const merged = mergeCatalogApps(TV_APPS, payload);
    assert.deepEqual(
      merged.apps.map((item) => item.id),
      BUILTIN_IDS,
    );
    assert.deepEqual(merged.addedIds, []);
    assert.deepEqual(merged.warnings, []);
    assert.notEqual(merged.apps, TV_APPS, "返回的应是浅拷贝数组");
  }
});

test("mergeCatalogApps：完整外部应用（多变体 + abis + minSdk/maxSdk + defaultVariant）追加为第 5 项", () => {
  const catalog = {
    apps: {
      demotv: {
        meta: {
          name: "示例影视",
          vendor: "示例工作室",
          description: "外部目录里的第三方应用",
          homepage: "https://example.com/demotv",
          repo: "example/demotv",
          packageName: "com.example.demo",
          defaultVariant: "hd",
          notice: "第三方内容，与本项目无关。",
          variants: [
            variantMeta({
              id: "hd",
              name: "高清版",
              minSdk: 21,
              maxSdk: 34,
              abis: ["arm64-v8a", "mips"],
              assetName: "demo-{version}.apk",
            }),
            variantMeta({
              id: "lite",
              name: "轻量版",
              packageName: "com.example.demo.lite",
              minSdk: 19,
              autoPriority: 60,
              assetName: "demo-lite.apk",
            }),
          ],
        },
      },
    },
  };
  const merged = mergeCatalogApps(TV_APPS, catalog);
  assert.equal(merged.apps.length, 5);
  assert.deepEqual(merged.addedIds, ["demotv"]);
  assert.deepEqual(merged.warnings, []);
  const app = merged.apps[4];
  assert.equal(app.id, "demotv");
  assert.equal(app.source, "catalog");
  assert.equal(app.installKind, "app");
  assert.equal(app.defaultVariant, "hd");
  assert.equal(app.repo, "example/demotv");
  assert.equal(app.variants.length, 2);
  assert.deepEqual(app.variants[0].abis, ["arm64-v8a"], "未声明的 ABI 被丢弃");
  assert.equal(app.variants[0].maxSdk, 34);
  assert.equal(app.variants[1].autoPriority, 60);
  assert.equal(app.variants[0].activity, "com.example.demo/.MainActivity");
  assert.equal(app.sharedPackage, undefined, "两个变体包名不同，不标记共用包名");
  assert.equal(findTvApp("demotv", merged.apps).name, "示例影视");
  assert.equal(findTvApp("demotv"), null, "不传 apps 时仍只查内置目录");
  assert.equal(merged.apps[0], TV_APPS[0], "内置应用对象原样保留");
});

test("mergeCatalogApps：简写单变体模式自动生成 default 变体并填 sharedPackage", () => {
  const merged = mergeCatalogApps(TV_APPS, catalogWith("simple", appMeta({ assetName: "simple.apk" })));
  assert.deepEqual(merged.addedIds, ["simple"]);
  const app = merged.apps[4];
  assert.equal(app.variants.length, 1);
  assert.deepEqual(app.variants[0], {
    id: "default",
    name: "标准版",
    description: "",
    packageName: "com.example.demo",
    activity: "com.example.demo/.MainActivity",
    minSdk: 1,
    autoPriority: 100,
    assetName: "simple.apk",
  });
  assert.equal(app.defaultVariant, "default");
  assert.equal(app.sharedPackage, "com.example.demo");
  assert.equal(app.vendor, "自定义目录", "未提供 vendor 时使用默认值");
  assert.equal(app.notice, "");
});

test("mergeCatalogApps：外部目录不能覆盖内置应用定义", () => {
  const catalog = {
    apps: {
      casthub: { meta: { name: "伪造 CastHub", vendor: "攻击者", packageName: "com.evil.hub" } },
      aerial: { meta: { name: "伪造 Aerial", vendor: "攻击者", packageName: "com.evil.aerial" } },
    },
  };
  const merged = mergeCatalogApps(TV_APPS, catalog);
  assert.equal(merged.apps.length, 4);
  assert.deepEqual(merged.addedIds, []);
  assert.equal(merged.warnings.length, 2);
  assert.match(merged.warnings[0], /忽略外部目录对内置应用的覆盖: casthub/);
  assert.match(merged.warnings[1], /忽略外部目录对内置应用的覆盖: aerial/);
  const casthub = merged.apps[0];
  assert.equal(casthub.name, "CastHub TV");
  assert.equal(casthub.vendor, "CastHub 官方");
  assert.equal(casthub.source, "builtin");
  assert.equal(casthub.variants[0].packageName, "io.casthub.tv");
});

test("mergeCatalogApps：拒绝外部应用申请 launcher 权限", () => {
  const merged = mergeCatalogApps(TV_APPS, catalogWith("evil-launcher", appMeta({ installKind: "launcher" })));
  assert.deepEqual(merged.addedIds, []);
  assert.equal(merged.apps.length, 4);
  assert.equal(merged.warnings.length, 1);
  assert.match(merged.warnings[0], /拒绝外部应用 evil-launcher: 外部目录不允许申请 launcher 权限/);
  const allowed = mergeCatalogApps(TV_APPS, catalogWith("ok-launcher", appMeta({ installKind: "app" })));
  assert.deepEqual(allowed.addedIds, ["ok-launcher"]);
});

test("mergeCatalogApps：非法 id / packageName / assetName 被拦截", () => {
  const catalog = {
    apps: {
      "../evil": { meta: appMeta({}) },
      BadCase: { meta: appMeta({}) },
      "ok-id": { meta: appMeta({}) },
      "bad-package": { meta: appMeta({ packageName: "nodots" }) },
      "space-package": { meta: appMeta({ packageName: "com.example de mo" }) },
      "bad-asset": { meta: appMeta({ assetName: "../escape.apk" }) },
      "backslash-asset": { meta: appMeta({ assetName: "dir\\evil.apk" }) },
    },
  };
  const merged = mergeCatalogApps(TV_APPS, catalog);
  assert.deepEqual(merged.addedIds, ["ok-id"]);
  assert.equal(merged.apps.length, 5);
  assert.equal(merged.warnings.filter((item) => /id 格式非法/.test(item)).length, 2);
  assert.equal(merged.warnings.filter((item) => /packageName/.test(item)).length, 2);
  assert.equal(merged.warnings.filter((item) => /assetName 非法/.test(item)).length, 2);
});

test("mergeCatalogApps：危险 homepage 被剥离但应用保留", () => {
  const catalog = {
    apps: {
      "js-home": { meta: appMeta({ homepage: "javascript:alert(1)" }) },
      "http-home": { meta: appMeta({ homepage: "http://example.com/a" }) },
      "file-home": { meta: appMeta({ homepage: "file:///etc/passwd" }) },
      "user-home": { meta: appMeta({ homepage: "https://user:pass@example.com/" }) },
      "ok-home": { meta: appMeta({ homepage: "https://example.com/ok" }) },
    },
  };
  const merged = mergeCatalogApps(TV_APPS, catalog);
  assert.deepEqual(merged.addedIds.sort(), ["http-home", "js-home", "ok-home", "user-home", "file-home"].sort());
  const byId = new Map(merged.apps.map((item) => [item.id, item]));
  assert.equal(byId.get("js-home").homepage, "");
  assert.equal(byId.get("http-home").homepage, "");
  assert.equal(byId.get("file-home").homepage, "");
  assert.equal(byId.get("user-home").homepage, "");
  assert.equal(byId.get("ok-home").homepage, "https://example.com/ok");
  assert.equal(merged.warnings.filter((item) => /homepage 不是可用的 https 链接/.test(item)).length, 4);
});

test("mergeCatalogApps：非法 repo 置空，合法 repo 保留", () => {
  const merged = mergeCatalogApps(TV_APPS, {
    apps: {
      "bad-repo": { meta: appMeta({ repo: "https://evil.com/x" }) },
      "dotdot-repo": { meta: appMeta({ repo: "a/../../b" }) },
      "ok-repo": { meta: appMeta({ repo: "owner/name" }) },
    },
  });
  const byId = new Map(merged.apps.map((item) => [item.id, item]));
  assert.equal(byId.get("bad-repo").repo, "");
  assert.equal(byId.get("dotdot-repo").repo, "");
  assert.equal(byId.get("ok-repo").repo, "owner/name");
});

test("mergeCatalogApps：超过 64 个外部应用时截断并只记 1 条 warning", () => {
  const apps = {};
  for (let index = 0; index < MAX_EXTERNAL_CATALOG_APPS + 5; index += 1) {
    apps[`app-${index}`] = { meta: appMeta({}) };
  }
  const merged = mergeCatalogApps(TV_APPS, { apps });
  assert.equal(merged.addedIds.length, MAX_EXTERNAL_CATALOG_APPS);
  assert.equal(merged.apps.length, 4 + MAX_EXTERNAL_CATALOG_APPS);
  assert.equal(merged.warnings.length, 1);
  assert.match(merged.warnings[0], /超过 64 个/);
});

test("mergeCatalogApps：超过 16 个变体时截断并记 warning", () => {
  const variants = [];
  for (let index = 0; index < MAX_EXTERNAL_APP_VARIANTS + 3; index += 1) {
    variants.push(variantMeta({ id: `v${index}`, name: `变体 ${index}` }));
  }
  const merged = mergeCatalogApps(TV_APPS, catalogWith("many-variants", appMeta({ variants })));
  assert.deepEqual(merged.addedIds, ["many-variants"]);
  assert.equal(merged.apps[4].variants.length, MAX_EXTERNAL_APP_VARIANTS);
  assert.equal(merged.warnings.length, 1);
  assert.match(merged.warnings[0], /变体超过 16 个/);
});

test("mergeCatalogApps：重复变体 id 与 minSdk > maxSdk 被丢弃，全部非法时拒绝应用", () => {
  const variants = [
    variantMeta({ id: "dup", name: "第一次" }),
    variantMeta({ id: "dup", name: "重复" }),
    variantMeta({ id: "inverted", name: "区间反了", minSdk: 30, maxSdk: 20 }),
  ];
  const merged = mergeCatalogApps(TV_APPS, catalogWith("partial", appMeta({ variants })));
  assert.deepEqual(merged.addedIds, ["partial"]);
  assert.equal(merged.apps[4].variants.length, 1);
  assert.equal(merged.warnings.filter((item) => /重复变体/.test(item)).length, 1);
  assert.equal(merged.warnings.filter((item) => /minSdk 大于 maxSdk/.test(item)).length, 1);
  const rejected = mergeCatalogApps(
    TV_APPS,
    catalogWith("all-bad", appMeta({ variants: [variantMeta({ id: "Bad Id" }), variantMeta({ id: "x", name: "" })] })),
  );
  assert.deepEqual(rejected.addedIds, []);
  assert.match(rejected.warnings.join("\n"), /拒绝外部应用 all-bad: 没有合法变体/);
});

test("mergeCatalogApps：meta.id 与目录键不一致时拒绝，非对象 meta 记 warning", () => {
  const merged = mergeCatalogApps(TV_APPS, {
    apps: {
      "key-a": { meta: appMeta({ id: "key-b" }) },
      "key-c": { meta: "not-an-object" },
      "key-d": { meta: null },
    },
  });
  assert.deepEqual(merged.addedIds, []);
  assert.equal(merged.warnings.length, 2);
  assert.match(merged.warnings[0], /meta.id 与目录键不一致/);
  assert.match(merged.warnings[1], /meta 不是对象/);
});

test("ALLOWED_EXTERNAL_ABIS 只保留 4 个已知架构", () => {
  assert.deepEqual([...ALLOWED_EXTERNAL_ABIS], ["armeabi-v7a", "arm64-v8a", "x86", "x86_64"]);
});

test("parseAppRelease：外部应用按 assetName 模板精确匹配并产出 channel=catalog", () => {
  const merged = mergeCatalogApps(
    TV_APPS,
    catalogWith("demotv", appMeta({ repo: "example/demotv", assetName: "demo-{version}.apk" })),
  );
  const app = findTvApp("demotv", merged.apps);
  const variant = app.variants[0];
  const payload = {
    tag_name: "v1.2.3",
    published_at: "2026-01-01T00:00:00Z",
    assets: [
      asset("demo-1.2.3.apk", "https://downloads.example.com/demo-1.2.3.apk", { digest: `sha256:${"a".repeat(64)}` }),
      asset("demo-1.2.3.zip", "https://downloads.example.com/demo-1.2.3.zip"),
    ],
  };
  const release = parseAppRelease(app, variant, payload);
  assert.equal(release.apkName, "demo-1.2.3.apk");
  assert.equal(release.version, "1.2.3");
  assert.equal(release.channel, "catalog");
  assert.equal(release.sha256, "a".repeat(64));
  assert.equal(release.packageName, "com.example.demo");
  const githubRelease = parseAppRelease(app, variant, {
    tag_name: "v1.2.3",
    assets: [asset("demo-1.2.3.apk", "https://github.com/example/demotv/releases/download/v1.2.3/demo-1.2.3.apk")],
  });
  assert.equal(githubRelease.channel, "github", "GitHub 资产仍走 github 通道");
});

test("parseAppRelease：外部应用 assetName 为空时只在唯一 HTTPS APK 时命中", () => {
  const merged = mergeCatalogApps(TV_APPS, catalogWith("single", appMeta({ assetName: "" })));
  const app = findTvApp("single", merged.apps);
  const variant = app.variants[0];
  const single = parseAppRelease(app, variant, {
    tag_name: "v2.0.0",
    assets: [
      asset("readme.txt", "https://example.com/readme.txt"),
      asset("Single.APK", "https://example.com/Single.APK"),
    ],
  });
  assert.equal(single.apkName, "Single.APK");
  assert.equal(single.channel, "catalog");
  const twoApks = parseAppRelease(app, variant, {
    tag_name: "v2.0.0",
    assets: [asset("a.apk", "https://example.com/a.apk"), asset("b.apk", "https://example.com/b.apk")],
  });
  assert.equal(twoApks, null, "多个 APK 时不盲猜");
  const noApk = parseAppRelease(app, variant, {
    tag_name: "v2.0.0",
    assets: [asset("a.zip", "https://example.com/a.zip")],
  });
  assert.equal(noApk, null);
  const insecure = parseAppRelease(app, variant, {
    tag_name: "v2.0.0",
    assets: [asset("a.apk", "http://example.com/a.apk")],
  });
  assert.equal(insecure, null, "非 https 资产不命中");
});

test("parseAppRelease：内置应用保持原有精确匹配与 channel=github", () => {
  const app = findTvApp("casthub");
  const variant = app.variants[0];
  const payload = {
    tag_name: "v0.4.1",
    assets: [
      asset("CastHub-TV.apk", "https://github.com/subeichen1/casthub/releases/download/v0.4.1/CastHub-TV.apk"),
      asset("other.apk", "https://example.com/other.apk"),
    ],
  };
  const release = parseAppRelease(app, variant, payload);
  assert.equal(release.apkName, "CastHub-TV.apk");
  assert.equal(release.channel, "github");
  assert.equal(release.version, "0.4.1");
  assert.equal(
    parseAppRelease(app, variant, {
      tag_name: "v0.4.1",
      assets: [asset("other.apk", "https://example.com/other.apk")],
    }),
    null,
  );
  assert.equal(app.source, "builtin");
});

test("releaseDownloadUrl：没有 repo 的外部应用返回空串", () => {
  const merged = mergeCatalogApps(TV_APPS, catalogWith("no-repo", appMeta({})));
  const app = findTvApp("no-repo", merged.apps);
  assert.equal(app.repo, "");
  assert.equal(releaseDownloadUrl(app, "v1", "x.apk"), "");
  assert.equal(
    releaseDownloadUrl(findTvApp("casthub"), "v0.4.1", "CastHub-TV.apk"),
    "https://github.com/subeichen1/casthub/releases/download/v0.4.1/CastHub-TV.apk",
  );
});
