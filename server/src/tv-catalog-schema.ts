// 外部电视应用目录的元数据校验与合并：纯函数、零 I/O、无模块级可变状态，供 tv-desktop.ts 在拿到目录 JSON 后调用。
// 依赖方向固定为 tv-catalog-schema.ts → tv-apps.ts（只单向引用类型），tv-apps.ts 不反向依赖本模块。

import type { TvAppDefinition, TvAppVariant } from "./tv-apps";

/** 外部目录最多注册多少个第三方应用（内置 4 个不占名额）。 */
export const MAX_EXTERNAL_CATALOG_APPS = 64;

/** 单个外部应用最多保留多少个变体。 */
export const MAX_EXTERNAL_APP_VARIANTS = 16;

/** 外部目录允许声明的 ABI，未知架构一律丢弃。 */
export const ALLOWED_EXTERNAL_ABIS = ["armeabi-v7a", "arm64-v8a", "x86", "x86_64"] as const;

/** 变体级输入（外部目录的 meta.variants[]），全部字段按 unknown 校验。 */
export interface CatalogAppVariantMetaInput {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  packageName?: unknown;
  activity?: unknown;
  minSdk?: unknown;
  maxSdk?: unknown;
  abis?: unknown;
  autoPriority?: unknown;
  assetName?: unknown;
}

/** 应用级输入（外部目录的 meta）。 */
export interface CatalogAppMetaInput {
  id?: unknown;
  name?: unknown;
  vendor?: unknown;
  description?: unknown;
  homepage?: unknown;
  repo?: unknown;
  releaseTagPattern?: unknown;
  installKind?: unknown;
  packageName?: unknown;
  assetName?: unknown;
  defaultVariant?: unknown;
  variants?: unknown;
  notice?: unknown;
}

/** 目录里的单个条目：release 资产（内置应用用）与可选 meta（外部应用用）。 */
export interface CatalogAppEntryLike {
  meta?: CatalogAppMetaInput | null;
  assets?: unknown;
  [key: string]: unknown;
}

/** 目录 JSON 的最小形状；真实文件还带 schemaVersion / generatedAt / mirrors，这里只关心 apps。 */
export interface CatalogPayloadLike {
  apps?: Record<string, CatalogAppEntryLike>;
  [key: string]: unknown;
}

export interface MergeCatalogAppsResult {
  apps: TvAppDefinition[];
  addedIds: string[];
  warnings: string[];
}

const APP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PACKAGE_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ACTIVITY_PATTERN = /^[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+$/;
/** 去掉 C0 控制字符与 DEL：逐码点过滤，避免在正则里写控制字符字面量。 */
function stripControlChars(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x1f && code !== 0x7f) out += ch;
  }
  return out;
}

const MAX_APP_NAME_LENGTH = 64;
const MAX_VENDOR_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 240;
const MAX_VARIANT_DESCRIPTION_LENGTH = 160;
const MAX_HOMEPAGE_LENGTH = 512;
const MAX_PACKAGE_NAME_LENGTH = 128;
const MAX_ASSET_NAME_LENGTH = 160;
const MIN_SDK_FLOOR = 1;
const MIN_SDK_CEILING = 100;
const DEFAULT_VENDOR = "自定义目录";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 去控制字符 + trim；非字符串一律当空串。 */
function cleanText(value: unknown): string {
  return typeof value === "string" ? stripControlChars(value).trim() : "";
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/** 主页链接只保留可解析的 https://，其余（javascript: / http: / file:）一律剥成空串。 */
function cleanHomepage(value: unknown): string | null {
  const raw = cleanText(value);
  if (!raw) return "";
  if (raw.length > MAX_HOMEPAGE_LENGTH) return null;
  if (!/^https:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return raw;
  } catch {
    return null;
  }
}

function cleanRepo(value: unknown): string {
  const raw = cleanText(value);
  return raw && REPO_PATTERN.test(raw) ? raw : "";
}

function cleanPackageName(value: unknown): string {
  const raw = cleanText(value);
  if (!raw || raw.length > MAX_PACKAGE_NAME_LENGTH) return "";
  return PACKAGE_NAME_PATTERN.test(raw) ? raw : "";
}

/** 资产名：允许留空（简写模式），但不允许路径分隔符、`..` 或控制字符。 */
function cleanAssetName(value: unknown): string | null {
  if (value === undefined || value === null) return "";
  const raw = cleanText(value);
  if (!raw) return "";
  if (raw.length > MAX_ASSET_NAME_LENGTH) return null;
  if (raw.includes("/") || raw.includes("\\") || raw.includes("..")) return null;
  return raw;
}

function parseSdk(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < MIN_SDK_FLOOR || value > MIN_SDK_CEILING) return null;
  return value;
}

function parseAbis(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const allowed = new Set<string>(ALLOWED_EXTERNAL_ABIS);
  const seen = new Set<string>();
  for (const item of value) {
    const abi = cleanText(item);
    if (allowed.has(abi)) seen.add(abi);
  }
  return seen.size > 0 ? [...seen] : undefined;
}

function defaultActivity(packageName: string): string {
  return `${packageName}/.MainActivity`;
}

function parseActivity(value: unknown, packageName: string): string {
  const raw = cleanText(value);
  if (raw && ACTIVITY_PATTERN.test(raw) && raw.startsWith(`${packageName}/`)) return raw;
  return defaultActivity(packageName);
}

/** 校验单个变体；不合法返回 null 并记 warning。 */
function parseVariant(
  raw: unknown,
  meta: CatalogAppMetaInput,
  appId: string,
  index: number,
  seen: Set<string>,
  warnings: string[],
): TvAppVariant | null {
  if (!isRecord(raw)) {
    warnings.push(`忽略外部应用 ${appId} 的非法变体: 不是对象`);
    return null;
  }
  const item = raw as CatalogAppVariantMetaInput;
  const id = cleanText(item.id);
  if (!APP_ID_PATTERN.test(id)) {
    warnings.push(`忽略外部应用 ${appId} 的变体: id 非法`);
    return null;
  }
  if (seen.has(id)) {
    warnings.push(`忽略外部应用 ${appId} 的重复变体: ${id}`);
    return null;
  }
  const name = cleanText(item.name);
  if (!name || name.length > MAX_APP_NAME_LENGTH) {
    warnings.push(`忽略外部应用 ${appId} 的变体 ${id}: 名称缺失或过长`);
    return null;
  }
  const packageName = cleanPackageName(cleanText(item.packageName) || cleanText(meta.packageName));
  if (!packageName) {
    warnings.push(`忽略外部应用 ${appId} 的变体 ${id}: packageName 非法`);
    return null;
  }
  const assetName = cleanAssetName(item.assetName !== undefined ? item.assetName : meta.assetName);
  if (assetName === null) {
    warnings.push(`忽略外部应用 ${appId} 的变体 ${id}: assetName 非法`);
    return null;
  }
  const minSdk = parseSdk(item.minSdk) ?? MIN_SDK_FLOOR;
  const maxSdk = parseSdk(item.maxSdk);
  if (maxSdk !== null && minSdk > maxSdk) {
    warnings.push(`忽略外部应用 ${appId} 的变体 ${id}: minSdk 大于 maxSdk`);
    return null;
  }
  const autoPriority =
    typeof item.autoPriority === "number" && Number.isSafeInteger(item.autoPriority) ? item.autoPriority : 100 - index;
  seen.add(id);
  const variant: TvAppVariant = {
    id,
    name,
    description: truncate(cleanText(item.description), MAX_VARIANT_DESCRIPTION_LENGTH),
    packageName,
    activity: parseActivity(item.activity, packageName),
    minSdk,
    abis: parseAbis(item.abis),
    autoPriority,
    assetName,
  };
  if (maxSdk !== null) variant.maxSdk = maxSdk;
  return variant;
}

/** 校验并构造单个外部应用；不合法返回 null 并记 warning。 */
function parseExternalApp(rawId: string, rawMeta: unknown, warnings: string[]): TvAppDefinition | null {
  if (!isRecord(rawMeta)) {
    warnings.push(`忽略外部应用 ${rawId}: meta 不是对象`);
    return null;
  }
  const meta = rawMeta as CatalogAppMetaInput;
  const declaredId = cleanText(meta.id);
  if (declaredId && declaredId !== rawId) {
    warnings.push(`拒绝外部应用 ${rawId}: meta.id 与目录键不一致`);
    return null;
  }
  if (!APP_ID_PATTERN.test(rawId)) {
    warnings.push(`忽略外部应用 ${rawId}: id 格式非法`);
    return null;
  }
  // 安全红线：外部目录不得申请 launcher（会接管电视桌面）。
  if (meta.installKind !== undefined && meta.installKind !== "app") {
    warnings.push(`拒绝外部应用 ${rawId}: 外部目录不允许申请 launcher 权限`);
    return null;
  }
  const name = cleanText(meta.name);
  if (!name || name.length > MAX_APP_NAME_LENGTH) {
    warnings.push(`拒绝外部应用 ${rawId}: 名称缺失或超过 ${MAX_APP_NAME_LENGTH} 字符`);
    return null;
  }
  const homepage = cleanHomepage(meta.homepage);
  if (homepage === null) {
    warnings.push(`外部应用 ${rawId} 的 homepage 不是可用的 https 链接，已剥离`);
  }
  const notice = truncate(cleanText(meta.notice), MAX_DESCRIPTION_LENGTH);
  const rawVariants = Array.isArray(meta.variants) ? meta.variants : [];
  const variants: TvAppVariant[] = [];
  if (rawVariants.length > 0) {
    if (rawVariants.length > MAX_EXTERNAL_APP_VARIANTS) {
      warnings.push(`外部应用 ${rawId} 的变体超过 ${MAX_EXTERNAL_APP_VARIANTS} 个，其余已忽略`);
    }
    const seen = new Set<string>();
    const limited = rawVariants.slice(0, MAX_EXTERNAL_APP_VARIANTS);
    for (let index = 0; index < limited.length; index += 1) {
      const variant = parseVariant(limited[index], meta, rawId, index, seen, warnings);
      if (variant) variants.push(variant);
    }
    if (variants.length === 0) {
      warnings.push(`拒绝外部应用 ${rawId}: 没有合法变体`);
      return null;
    }
  } else {
    const packageName = cleanPackageName(meta.packageName);
    if (!packageName) {
      warnings.push(`拒绝外部应用 ${rawId}: 缺少合法的 packageName`);
      return null;
    }
    const assetName = cleanAssetName(meta.assetName);
    if (assetName === null) {
      warnings.push(`拒绝外部应用 ${rawId}: assetName 非法`);
      return null;
    }
    variants.push({
      id: "default",
      name: "标准版",
      description: "",
      packageName,
      activity: parseActivity(undefined, packageName),
      minSdk: MIN_SDK_FLOOR,
      autoPriority: 100,
      assetName,
    });
  }
  const wantedDefault = cleanText(meta.defaultVariant);
  const defaultVariant = variants.some((variant) => variant.id === wantedDefault) ? wantedDefault : variants[0].id;
  const firstPackage = variants[0].packageName;
  const sharedPackage = variants.every((variant) => variant.packageName === firstPackage) ? firstPackage : undefined;
  const releaseTagPattern = cleanText(meta.releaseTagPattern);
  const base: TvAppDefinition = {
    id: rawId,
    source: "catalog",
    name,
    vendor: truncate(cleanText(meta.vendor) || DEFAULT_VENDOR, MAX_VENDOR_LENGTH),
    description: truncate(cleanText(meta.description), MAX_DESCRIPTION_LENGTH),
    homepage: homepage ?? "",
    repo: cleanRepo(meta.repo),
    installKind: "app",
    defaultVariant,
    variants,
    notice,
  };
  return {
    ...base,
    ...(releaseTagPattern ? { releaseTagPattern } : {}),
    ...(sharedPackage ? { sharedPackage } : {}),
  };
}

/**
 * 把外部目录里的 meta 合并进内置应用列表。
 * 任何异常输入都只会被忽略（并记 warning），绝不抛错阻断内置应用展示。
 */
export function mergeCatalogApps(builtInApps: readonly TvAppDefinition[], catalog: unknown): MergeCatalogAppsResult {
  const apps: TvAppDefinition[] = [...builtInApps];
  const addedIds: string[] = [];
  const warnings: string[] = [];
  if (!isRecord(catalog)) return { apps, addedIds, warnings };
  const rawApps = catalog.apps;
  if (!isRecord(rawApps)) return { apps, addedIds, warnings };

  const builtInIds = new Set(builtInApps.map((app) => app.id));
  let truncated = false;
  for (const [rawId, entry] of Object.entries(rawApps)) {
    // 标准目录里内置应用只有 release 资产、没有 meta，静默跳过即可。
    if (!isRecord(entry) || entry.meta === undefined || entry.meta === null) continue;
    if (builtInIds.has(rawId)) {
      warnings.push(`忽略外部目录对内置应用的覆盖: ${rawId}`);
      continue;
    }
    if (addedIds.length >= MAX_EXTERNAL_CATALOG_APPS) {
      if (!truncated) {
        truncated = true;
        warnings.push(`外部目录应用超过 ${MAX_EXTERNAL_CATALOG_APPS} 个，其余已忽略`);
      }
      continue;
    }
    const parsed = parseExternalApp(rawId, entry.meta, warnings);
    if (!parsed) continue;
    apps.push(parsed);
    addedIds.push(parsed.id);
  }
  return { apps, addedIds, warnings };
}
