// 电视应用目录：把「下载地址 + adb 命令模板」抽成可扩展的目录，Aerial 桌面与红果短剧共用同一套安装流程。
// 本模块只有静态数据与纯解析函数（不发网络、不碰文件系统），方便单测；网络与 adb 都在 tv-desktop.ts。

import tvAppsMeta from "./tv-apps-meta.json";

/** 内置应用 id（tv-apps-meta.json 里登记的 4 个）。 */
export type BuiltInTvAppId = "casthub" | "aerial" | "hongguo" | "tvbox";

/** 应用 id：除内置 4 个外，还允许外部目录带进来的第三方 id；用 string 保持既有字面量引用兼容。 */
export type TvAppId = string;

/** 应用来源：builtin 为内置目录，catalog 为外部目录合并进来的第三方应用。 */
export type TvAppSource = "builtin" | "catalog";

/** 同一个应用的不同发行变体（独立包名，可同时安装）。 */
export interface TvAppVariant {
  id: string;
  name: string;
  description: string;
  /** Android 包名，用于 dumpsys / pm grant / uninstall。 */
  packageName: string;
  /** 启动组件：<包名>/<Activity>。 */
  activity: string;
  /** 最低 Android 版本（只用于面板提示与自动匹配）。 */
  minSdk: number;
  /** 最高 Android 版本（含）；用于「只给老系统用」的变体（红果 Android 5 兼容版）。 */
  maxSdk?: number;
  /** 该变体只包含这些 ABI；留空表示不限架构。 */
  abis?: readonly string[];
  /** 自动匹配时的优先级：越大越优先；默认变体给 100，保证兼容时行为不变。 */
  autoPriority?: number;
  /** 发布资产文件名模板，`{version}` 会替换成去掉 v 前缀的版本号。 */
  assetName: string;
}

export interface TvAppDefinition {
  id: TvAppId;
  /** 来源：内置目录，或外部目录合并进来的第三方应用。 */
  readonly source: TvAppSource;
  name: string;
  vendor: string;
  description: string;
  homepage: string;
  /** GitHub owner/repo，可以是没有源码的 release-only 仓库。 */
  repo: string;
  /** 可选：只接受 tag_name 匹配该正则的 Release（用于多平台混发仓库，跳过 desktop/webos/linux 等包）。 */
  releaseTagPattern?: string;
  /** 可选：该应用 APK 的最大字节数；未配置时使用下载器默认的 200 MiB 上限。 */
  maxApkBytes?: number;
  /** launcher：会接管电视桌面（需要额外授权步骤）；app：普通应用。 */
  installKind: "launcher" | "app";
  defaultVariant: string;
  variants: TvAppVariant[];
  /** 面板提示（第三方内容来源、合规等）。 */
  notice: string;
  /** 外部目录合并时记录的共用包名（全部变体同包名才填）；内置应用由 tv-desktop 的 sharedPackageApp 计算。 */
  readonly sharedPackage?: string;
}

export interface TvAppReleaseInfo {
  appId: string;
  variantId: string;
  packageName: string;
  tag: string;
  /** 去掉 v 前缀的版本号，用于和电视上已装版本比较。 */
  version: string;
  apkName: string;
  apkUrl: string;
  sizeBytes: number;
  sha256: string | null;
  publishedAt: string | null;
  channel: "github" | "catalog" | "mirror" | "custom";
}

interface TvAppMetaEntry {
  id: string;
  repo: string;
  releaseTagPattern?: string;
}

/** 发布仓库等纯数据放在 JSON 里，供 TS 后端与 build-tv-catalog.mjs 共用，避免两处漂移。 */
function appMeta(id: TvAppId): Pick<TvAppDefinition, "repo" | "releaseTagPattern"> {
  const entry = (tvAppsMeta as { apps: TvAppMetaEntry[] }).apps.find((item) => item.id === id);
  if (!entry) throw new Error("tv-apps-meta.json 缺少应用: " + id);
  return { repo: entry.repo, releaseTagPattern: entry.releaseTagPattern };
}

const CASTHUB: TvAppDefinition = {
  id: "casthub",
  source: "builtin",
  name: "CastHub TV",
  vendor: "CastHub 官方",
  description: "CastHub 官方 Android TV 接收端，安装后用电视上显示的地址与 8 位配对码连接电脑投屏（不接管桌面）。",
  homepage: "https://github.com/subeichen1/casthub",
  ...appMeta("casthub"),
  installKind: "app",
  defaultVariant: "standard",
  variants: [
    {
      id: "standard",
      name: "官方版",
      description: "官方电视接收端，支持遥控器操作与 8 位安全配对码。",
      packageName: "io.casthub.tv",
      activity: "io.casthub.tv/.MainActivity",
      minSdk: 23,
      autoPriority: 100,
      assetName: "CastHub-TV.apk",
    },
  ],
  notice:
    "CastHub TV 是 CastHub 官方电视接收端，安装包随 CastHub Releases 发布；安装后按电视上显示的地址与 8 位配对码连接电脑。建议电视端与 PC 端保持同一版本。",
};

const AERIAL: TvAppDefinition = {
  id: "aerial",
  source: "builtin",
  name: "Aerial 极简桌面",
  vendor: "pengchujin/aerial-tv",
  description: "把电视桌面换成 Apple TV 风格的极简桌面（会接管 Home 键）。",
  homepage: "https://github.com/pengchujin/aerial-tv",
  ...appMeta("aerial"),
  installKind: "launcher",
  defaultVariant: "standard",
  variants: [
    {
      id: "standard",
      name: "标准版",
      description: "正式版桌面，安装后接管默认桌面。",
      packageName: "app.orchard.tv",
      activity: "app.orchard.tv/.MainActivity",
      minSdk: 21,
      autoPriority: 100,
      assetName: "aerial-standard.apk",
    },
  ],
  notice: "Aerial 会接管电视的默认桌面与 Home 键，属于对电视系统的修改；安装前请确认可以用「还原原桌面」恢复。",
};

const HONGGUO: TvAppDefinition = {
  id: "hongguo",
  source: "builtin",
  name: "红果短剧 TV",
  vendor: "aston314/hongguo-tv",
  description: "第三方短剧播放应用（不接管桌面，装完就是一个普通 App）。",
  homepage: "https://github.com/aston314/hongguo-tv",
  ...appMeta("hongguo"),
  // 该仓库同时发布 desktop-v* / webos-v* / linux-v*，只有 vX.Y.Z 是 Android APK。
  installKind: "app",
  defaultVariant: "standard",
  variants: [
    {
      id: "standard",
      name: "标准版",
      description: "HTML5 优先、失败切 Media3 播放器，适合大多数电视。",
      packageName: "rocks.aston.hongguotv",
      activity: "rocks.aston.hongguotv/.MainActivity",
      minSdk: 23,
      autoPriority: 100,
      assetName: "hongguo-tv-{version}.apk",
    },
    {
      id: "mpv",
      name: "MPV 版",
      description: "内置 MPV 解码，兼容性更好，安装包更大（约 46 MB）。",
      packageName: "rocks.aston.hongguotv.mpv",
      activity: "rocks.aston.hongguotv.mpv/.MainActivity",
      minSdk: 23,
      // 包体大得多、解码路径不同，只在用户手选时用，自动匹配不选它。
      autoPriority: 80,
      assetName: "hongguo-tv-mpv-{version}.apk",
    },
    {
      id: "android5",
      name: "Android 5 兼容版",
      description: "给 Android 5.0 / 5.1 老电视用。",
      packageName: "rocks.aston.hongguotv.android5test",
      activity: "rocks.aston.hongguotv.android5test/.MainActivity",
      minSdk: 21,
      // 只给 Android 5.0/5.1（API 21-22）：标准版 minSdk 23，两者互斥。
      maxSdk: 22,
      autoPriority: 100,
      assetName: "hongguo-tv-android5-{version}.apk",
    },
  ],
  notice: "红果短剧是第三方内容应用，CastHub 只负责下载官方安装包并用 adb 安装，不对内容来源与合规性负责。",
};

/**
 * TVBox（TVBoxOSC）：release-only 仓库，由 GitHub Actions 每日构建上游 TVBoxOS 源码。
 * 六个变体共用同一个包名，同一台电视只能装一个，换版本要先卸载。
 */
const TVBOX: TvAppDefinition = {
  id: "tvbox",
  source: "builtin",
  name: "TVBox（TVBoxOSC）",
  vendor: "j4Uq/TVBoxOSC",
  description: "第三方影视聚合客户端（不接管桌面，装完是一个普通 App），源地址需要自己配置。",
  homepage: "https://github.com/j4Uq/TVBoxOSC",
  ...appMeta("tvbox"),
  installKind: "app",
  defaultVariant: "java",
  variants: [
    {
      id: "java",
      name: "Java 标准版",
      description: "内置 Java 解析器，armv7 + arm64 双架构，绝大多数电视选这个。",
      packageName: "com.github.tvbox.osc.jun",
      activity: "com.github.tvbox.osc.jun/com.github.tvbox.osc.ui.activity.HomeActivity",
      minSdk: 19,
      // 双架构兜底：设备架构读不出来或专版不适用时选它。
      autoPriority: 100,
      assetName: "TVBox_q215613905_{version}-java.apk",
    },
    {
      id: "java32",
      name: "Java 32 位版",
      description: "仅 armeabi-v7a，给 32 位的老电视用。",
      packageName: "com.github.tvbox.osc.jun",
      activity: "com.github.tvbox.osc.jun/com.github.tvbox.osc.ui.activity.HomeActivity",
      minSdk: 19,
      abis: ["armeabi-v7a", "armeabi"],
      // 32 位专版：设备只有 32 位 ABI 时优先，包体更小、不会因缺 arm64 库闪退。
      autoPriority: 105,
      assetName: "TVBox_q215613905_{version}-java32.apk",
    },
    {
      id: "java64",
      name: "Java 64 位版",
      description: "仅 arm64-v8a，包体更小。",
      packageName: "com.github.tvbox.osc.jun",
      activity: "com.github.tvbox.osc.jun/com.github.tvbox.osc.ui.activity.HomeActivity",
      minSdk: 21,
      abis: ["arm64-v8a", "x86_64"],
      // 64 位专版：设备带 64 位 ABI 时优先。
      autoPriority: 105,
      assetName: "TVBox_q215613905_{version}-java64.apk",
    },
    {
      id: "python",
      name: "Python 标准版",
      description: "内置 Python 解析器，能跑部分 Java 版跑不动的源，包体更大（约 50 MB）。",
      packageName: "com.github.tvbox.osc.jun",
      activity: "com.github.tvbox.osc.jun/com.github.tvbox.osc.ui.activity.HomeActivity",
      minSdk: 19,
      autoPriority: 90,
      assetName: "TVBox_q215613905_{version}-python.apk",
    },
    {
      id: "python32",
      name: "Python 32 位版",
      description: "Python 解析器 + 仅 armeabi-v7a。",
      packageName: "com.github.tvbox.osc.jun",
      activity: "com.github.tvbox.osc.jun/com.github.tvbox.osc.ui.activity.HomeActivity",
      minSdk: 19,
      abis: ["armeabi-v7a", "armeabi"],
      autoPriority: 95,
      assetName: "TVBox_q215613905_{version}-python32.apk",
    },
    {
      id: "python64",
      name: "Python 64 位版",
      description: "Python 解析器 + 仅 arm64-v8a。",
      packageName: "com.github.tvbox.osc.jun",
      activity: "com.github.tvbox.osc.jun/com.github.tvbox.osc.ui.activity.HomeActivity",
      minSdk: 21,
      abis: ["arm64-v8a", "x86_64"],
      autoPriority: 95,
      assetName: "TVBox_q215613905_{version}-python64.apk",
    },
  ],
  notice:
    "TVBox 是第三方影视聚合客户端，CastHub 只负责下载官方构建并用 adb 安装，不对内容来源与合规性负责；源地址需要自己在应用里配置。六个变体共用同一个包名 com.github.tvbox.osc.jun，同一台电视只能装一个，换版本请先卸载。",
};

export const TV_APPS: readonly TvAppDefinition[] = [CASTHUB, AERIAL, HONGGUO, TVBOX];

/** 按 id 查应用；传入 apps 时在给定列表（含外部目录合并结果）里查，不传时与旧行为一致。 */
export function findTvApp(
  appId: string | null | undefined,
  apps: readonly TvAppDefinition[] = TV_APPS,
): TvAppDefinition | null {
  if (!appId) return null;
  return apps.find((app) => app.id === appId) ?? null;
}

export function findTvVariant(app: TvAppDefinition, variantId: string | null | undefined): TvAppVariant | null {
  const wanted = variantId?.trim() ? variantId.trim() : app.defaultVariant;
  return app.variants.find((variant) => variant.id === wanted) ?? null;
}

/** 发布资产文件名：把 `{version}` 换成版本号（没有占位符时原样返回）。 */
export function resolveAssetName(variant: TvAppVariant, version: string): string {
  return variant.assetName.replace(/\{version\}/g, version);
}

/** tag 形如 v0.2.182 / 2.0.0 → 0.2.182 / 2.0.0。 */
export function versionFromTag(tag: string): string {
  const trimmed = (tag ?? "").trim();
  return trimmed.replace(/^v/i, "");
}

function parseSha256Digest(digest: unknown): string | null {
  if (typeof digest !== "string") return null;
  const match = digest.match(/^sha256:([0-9a-f]{64})$/i);
  return match ? match[1].toLowerCase() : null;
}

/** 测试环境放行本机 http:// 资产：与 tv-release-resolver / tv-desktop 的 CASTHUB_ALLOW_INSECURE_LOOPBACK 语义一致。 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/** 目录资产地址：默认必须 https；仅显式开启测试开关时放行本机回环 http。 */
function isAllowedAssetUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    const allowLoopback = (process.env.CASTHUB_ALLOW_INSECURE_LOOPBACK ?? "").trim() === "1";
    return parsed.protocol === "http:" && allowLoopback && isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/** 从 GitHub release JSON 里挑出该变体的 APK；资产缺失时返回 null。 */
export function parseAppRelease(
  app: TvAppDefinition,
  variant: TvAppVariant,
  payload: unknown,
): TvAppReleaseInfo | null {
  if (!payload || typeof payload !== "object") return null;
  const data = payload as Record<string, unknown>;
  const tag = typeof data.tag_name === "string" ? data.tag_name : "";
  const version = versionFromTag(tag) || versionFromTag(typeof data.name === "string" ? data.name : "");
  const expected = resolveAssetName(variant, version);
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const external = app.source === "catalog";
  // 外部目录的简写配置（assetName 留空）只在目录恰好有 1 个 HTTPS APK 时命中，绝不盲猜。
  const pickAnyApk = external && !variant.assetName.trim();
  if (pickAnyApk) {
    const apkAssets: Record<string, unknown>[] = [];
    for (const item of assets) {
      if (!item || typeof item !== "object") continue;
      const asset = item as Record<string, unknown>;
      const name = typeof asset.name === "string" ? asset.name : "";
      if (!/\.apk$/i.test(name)) continue;
      const url = typeof asset.browser_download_url === "string" ? asset.browser_download_url : "";
      if (!isAllowedAssetUrl(url)) continue;
      apkAssets.push(asset);
    }
    if (apkAssets.length !== 1) return null;
    const only = apkAssets[0];
    return buildRelease(app, variant, data, tag, version, typeof only.name === "string" ? only.name : "", only);
  }
  for (const item of assets) {
    if (!item || typeof item !== "object") continue;
    const asset = item as Record<string, unknown>;
    const name = typeof asset.name === "string" ? asset.name : "";
    // 有版本号时按精确文件名匹配；拿不到版本号时退回「前缀 + .apk」，避免装错变体。
    const matches = version
      ? name === expected
      : name.startsWith(variant.assetName.split("{version}")[0]) && /\.apk$/i.test(name);
    if (!matches) continue;
    const url = typeof asset.browser_download_url === "string" ? asset.browser_download_url : "";
    if (!isAllowedAssetUrl(url)) continue;
    return buildRelease(app, variant, data, tag, version, name, asset);
  }
  return null;
}

/** GitHub 下载域名：非这些域名（或没有 repo）时，外部目录的下载通道标记为 catalog。 */
const GITHUB_RELEASE_HOSTS = ["github.com", "objects.githubusercontent.com", "raw.githubusercontent.com"];

function releaseHost(apkUrl: string): string {
  try {
    return new URL(apkUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 组装发布信息；channel 只在内置应用上保持 github，外部目录的非 GitHub 资产标记 catalog。 */
function buildRelease(
  app: TvAppDefinition,
  variant: TvAppVariant,
  data: Record<string, unknown>,
  tag: string,
  version: string,
  apkName: string,
  asset: Record<string, unknown>,
): TvAppReleaseInfo {
  const url = typeof asset.browser_download_url === "string" ? asset.browser_download_url : "";
  const host = releaseHost(url);
  const githubAsset = app.repo !== "" && GITHUB_RELEASE_HOSTS.includes(host);
  const channel = app.source !== "catalog" || githubAsset ? "github" : "catalog";
  return {
    appId: app.id,
    variantId: variant.id,
    packageName: variant.packageName,
    tag: tag || "latest",
    version,
    apkName,
    apkUrl: url,
    sizeBytes: typeof asset.size === "number" ? asset.size : 0,
    sha256: parseSha256Digest(asset.digest),
    publishedAt: typeof data.published_at === "string" ? data.published_at : null,
    channel,
  };
}

/** 本地注入的发布信息（e2e / 内网离线安装），字段与 AERIAL_RELEASE_JSON 一致，可带 variant 限定。 */
export function parseAppCustomRelease(
  app: TvAppDefinition,
  variant: TvAppVariant,
  payload: unknown,
): TvAppReleaseInfo | null {
  if (!payload || typeof payload !== "object") return null;
  const data = payload as Record<string, unknown>;
  if (typeof data.variant === "string" && data.variant !== variant.id) return null;
  if (typeof data.appId === "string" && data.appId !== app.id) return null;
  const url = typeof data.apkUrl === "string" ? data.apkUrl : "";
  if (!url) return null;
  const sha256 =
    typeof data.sha256 === "string" && /^[0-9a-f]{64}$/i.test(data.sha256) ? data.sha256.toLowerCase() : null;
  const tag = typeof data.tag === "string" ? data.tag : "custom";
  return {
    appId: app.id,
    variantId: variant.id,
    packageName: variant.packageName,
    tag,
    version: versionFromTag(tag),
    apkName: typeof data.apkName === "string" ? data.apkName : resolveAssetName(variant, versionFromTag(tag)),
    apkUrl: url,
    sizeBytes: typeof data.sizeBytes === "number" ? data.sizeBytes : 0,
    sha256,
    publishedAt: typeof data.publishedAt === "string" ? data.publishedAt : null,
    channel: "custom",
  };
}

/** 每个应用一个环境变量覆盖：AERIAL_RELEASE_JSON / HONGGUO_RELEASE_JSON。 */
export function releaseJsonEnvName(app: TvAppDefinition): string {
  return app.id.toUpperCase() + "_RELEASE_JSON";
}

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";

function normalizeApiBase(apiBase: string): string {
  return apiBase.replace(/\/+$/, "");
}

export function releasesApiUrl(app: TvAppDefinition, apiBase: string = DEFAULT_GITHUB_API_BASE): string {
  return normalizeApiBase(apiBase) + "/repos/" + app.repo + "/releases/latest";
}

/** 多平台混发仓库：按列表顺序取最近 15 条 Release，由调用方按 Tag 正则与 .apk 资产过滤。 */
export function releasesListApiUrl(app: TvAppDefinition, apiBase: string = DEFAULT_GITHUB_API_BASE): string {
  return normalizeApiBase(apiBase) + "/repos/" + app.repo + "/releases?per_page=15";
}

export function releaseByTagApiUrl(
  app: TvAppDefinition,
  tag: string,
  apiBase: string = DEFAULT_GITHUB_API_BASE,
): string {
  return normalizeApiBase(apiBase) + "/repos/" + app.repo + "/releases/tags/" + encodeURIComponent(tag);
}

/**
 * 从 GitHub `/releases?per_page=15` 列表里选第一条：非 draft、tag 匹配且包含 .apk 资产的正式 Release。
 * 正式版优先；只有列表里没有正式版时，才退回第一条匹配的 prerelease。
 * 返回原始 release 对象，继续交给 parseAppRelease 做变体资产匹配。
 */
export function selectReleaseFromList(app: TvAppDefinition, payload: unknown): Record<string, unknown> | null {
  if (!Array.isArray(payload) || !app.releaseTagPattern) return null;
  let pattern: RegExp;
  try {
    pattern = new RegExp(app.releaseTagPattern);
  } catch {
    return null;
  }
  let firstPrerelease: Record<string, unknown> | null = null;
  for (const item of payload) {
    if (!item || typeof item !== "object") continue;
    const release = item as Record<string, unknown>;
    if (release.draft === true) continue;
    const tag = typeof release.tag_name === "string" ? release.tag_name : "";
    if (!pattern.test(tag)) continue;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const hasApk = assets.some((asset) => {
      if (!asset || typeof asset !== "object") return false;
      const name = (asset as Record<string, unknown>).name;
      return typeof name === "string" && /\.apk$/i.test(name);
    });
    if (!hasApk) continue;
    if (release.prerelease === true) {
      if (!firstPrerelease) firstPrerelease = release;
      continue;
    }
    return release;
  }
  return firstPrerelease;
}

export function releaseDownloadUrl(app: TvAppDefinition, tag: string, assetName: string): string {
  // 外部目录应用可能没有 GitHub 仓库，不能拼出 https://github.com//releases/... 这种坏 URL。
  if (!app.repo) return "";
  return "https://github.com/" + app.repo + "/releases/download/" + encodeURIComponent(tag) + "/" + assetName;
}

/** 面板展示用的变体摘要（不含函数与内部字段）。 */
export function variantSummary(variant: TvAppVariant): {
  id: string;
  name: string;
  description: string;
  packageName: string;
  minSdk: number;
  maxSdk: number | null;
  abis: string[];
  autoPriority: number;
} {
  return {
    id: variant.id,
    name: variant.name,
    description: variant.description,
    packageName: variant.packageName,
    minSdk: variant.minSdk,
    maxSdk: typeof variant.maxSdk === "number" ? variant.maxSdk : null,
    abis: variant.abis ? [...variant.abis] : [],
    autoPriority: variant.autoPriority ?? 100,
  };
}
/** 电视系统属性（adb shell getprop 的子集），用于自动匹配发行变体与判断安装方式。 */
export interface TvDeviceProfile {
  /** 品牌（ro.product.brand）；TCL 等固件会据此改用 U 盘安装。 */
  brand: string | null;
  manufacturer: string | null;
  model: string | null;
  device: string | null;
  /** Android API 级别（ro.build.version.sdk）；读不到为 null。 */
  sdkInt: number | null;
  /** 设备支持的 ABI，按 ro.product.cpu.abilist 顺序；读不到为空数组。 */
  abis: string[];
}

/** getprop 键 → 字段；顺序即优先级（abilist 优先于 abi）。 */
const ABI_KEYS = ["ro.product.cpu.abilist", "ro.product.cpu.abi", "ro.product.cpu.abilist64", "ro.product.cpu.abi2"];

function firstProp(props: Record<string, string>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = (props[key] ?? "").trim();
    if (value) return value;
  }
  return null;
}

/** 解析 `adb shell getprop` 的 `[key]: [value]` 输出；也接受已解析的键值对。 */
export function parseDeviceProfile(input: string | Record<string, string>): TvDeviceProfile {
  const props: Record<string, string> = {};
  if (typeof input === "string") {
    for (const line of input.split(/\r?\n/)) {
      const match = line.match(/^\[([^\]]+)\]:\s*\[(.*)\]$/);
      if (match) props[match[1]] = match[2];
    }
  } else {
    for (const [key, value] of Object.entries(input)) {
      if (typeof value === "string") props[key] = value;
    }
  }
  const sdkRaw = firstProp(props, ["ro.build.version.sdk"]);
  const sdkInt = sdkRaw && /^\d+$/.test(sdkRaw) ? Number.parseInt(sdkRaw, 10) : null;
  const abis: string[] = [];
  for (const key of ABI_KEYS) {
    const value = (props[key] ?? "").trim();
    if (!value) continue;
    for (const abi of value.split(",")) {
      const name = abi.trim();
      if (name && !abis.includes(name)) abis.push(name);
    }
  }
  return {
    brand: firstProp(props, ["ro.product.brand"]),
    manufacturer: firstProp(props, ["ro.product.manufacturer"]),
    model: firstProp(props, ["ro.product.model"]),
    device: firstProp(props, ["ro.product.device"]),
    sdkInt,
    abis,
  };
}

/** 自动匹配结果；reason 是给用户看的一句话依据。 */
export interface TvVariantMatch {
  variant: TvAppVariant;
  /** manual（用户指定）/ auto（按系统属性选中）/ fallback（信息不足，用默认变体）。 */
  source: "manual" | "auto" | "fallback";
  reason: string;
}

function sdkCompatible(variant: TvAppVariant, sdkInt: number | null): boolean {
  if (sdkInt === null) return true;
  if (sdkInt < variant.minSdk) return false;
  if (typeof variant.maxSdk === "number" && sdkInt > variant.maxSdk) return false;
  return true;
}

function abiCompatible(variant: TvAppVariant, abis: readonly string[]): boolean {
  if (!variant.abis || variant.abis.length === 0) return true;
  if (abis.length === 0) return true;
  return variant.abis.some((abi) => abis.includes(abi));
}

function describeProfile(profile: TvDeviceProfile): string {
  const parts: string[] = [];
  if (profile.brand) parts.push(profile.brand);
  if (profile.sdkInt !== null) parts.push("Android API " + profile.sdkInt);
  if (profile.abis.length > 0) parts.push(profile.abis[0]);
  if (profile.model) parts.push(profile.model);
  return parts.join(" · ");
}

/**
 * 按电视系统属性挑发行变体：先按 minSdk/maxSdk 与 ABI 过滤，再按 autoPriority 从高到低、
 * 默认变体优先、目录顺序兜底。用户显式指定变体时直接尊重（source=manual）。
 * 读不到属性时返回默认变体并标 fallback，绝不因为探测失败而挡住安装。
 */
export function matchVariantForDevice(
  app: TvAppDefinition,
  profile: TvDeviceProfile | null,
  requestedVariantId?: string | null,
): TvVariantMatch {
  const requested = (requestedVariantId ?? "").trim();
  if (requested && requested !== "auto") {
    const manual = findTvVariant(app, requested);
    if (manual) return { variant: manual, source: "manual", reason: "手动选择" };
  }
  const fallbackVariant = findTvVariant(app, app.defaultVariant) ?? app.variants[0];
  if (!profile || (profile.sdkInt === null && profile.abis.length === 0)) {
    return { variant: fallbackVariant, source: "fallback", reason: "读不到电视系统属性，使用默认变体" };
  }
  const candidates = app.variants.filter(
    (variant) => sdkCompatible(variant, profile.sdkInt) && abiCompatible(variant, profile.abis),
  );
  if (candidates.length === 0) {
    return {
      variant: fallbackVariant,
      source: "fallback",
      reason: "没有完全匹配的变体（" + describeProfile(profile) + "），使用默认变体",
    };
  }
  // 设备主 ABI（abilist 第一项）匹配得越靠前越优先：同时带 arm64 与 armv7 的电视应装 64 位专版。
  const primaryAbi = profile.abis[0] ?? "";
  const abiRank = (variant: TvAppVariant): number => {
    if (!variant.abis || variant.abis.length === 0) return 99;
    const index = variant.abis.indexOf(primaryAbi);
    return index < 0 ? 98 : index;
  };
  const ranked = [...candidates].sort((a, b) => {
    const priority = (b.autoPriority ?? 100) - (a.autoPriority ?? 100);
    if (priority !== 0) return priority;
    const abi = abiRank(a) - abiRank(b);
    if (abi !== 0) return abi;
    const aDefault = a.id === app.defaultVariant ? 1 : 0;
    const bDefault = b.id === app.defaultVariant ? 1 : 0;
    if (aDefault !== bDefault) return bDefault - aDefault;
    return app.variants.indexOf(a) - app.variants.indexOf(b);
  });
  const chosen = ranked[0];
  // 只要设备属性参与了匹配，即使命中默认变体也算 auto；fallback 只用于信息不足/全部被排除。
  return {
    variant: chosen,
    source: "auto",
    reason: describeProfile(profile) + " → " + chosen.name,
  };
}
