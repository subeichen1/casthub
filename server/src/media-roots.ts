// 媒体根目录注册表：把 MEDIA_DIR / MEDIA_DIRS 规范化为虚拟根，并负责虚拟路径与真实路径的边界校验。
// 只依赖 Node 内置模块；不持有任何模块级可变状态，也不做网络 I/O。
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

export const MAX_MEDIA_ROOTS = 32;
export const ROOT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const MAX_ROOT_NAME_LENGTH = 64;
const ROOT_ID_HASH_LENGTH = 8;
const ROOT_ID_SLUG_MAX_LENGTH = 20;
const DEFAULT_ROOT_SLUG = "root";
const VIRTUAL_ROOT_PREFIX = "~";

export type MediaDirConfigInput = string | { id?: string; name?: string; path: string };

export interface MediaRootSpec {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface MediaRoot extends MediaRootSpec {
  readonly realPath: string;
}

export interface OfflineMediaRoot extends MediaRootSpec {
  readonly reason: string;
}

export interface MediaRootResolution {
  readonly root: MediaRoot;
  readonly targetPath: string;
  readonly relativePath: string;
  readonly virtualPath: string;
}

export interface ParsedVirtualPath {
  readonly rootId: string | null;
  readonly relativePath: string;
}

export interface LoadMediaRootRegistryOptions {
  /** 单根模式是否自动创建缺失目录（保持 index.ts 原有行为）；多根模式永远不创建。 */
  autoCreateSingle?: boolean;
  /** 离线根目录等可恢复问题的告警回调。 */
  onWarning?: (message: string) => void;
}

/** 去掉控制字符，避免配置里的异常字节进入日志或前端。 */
function stripControlChars(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x1f && code !== 0x7f) out += ch;
  }
  return out;
}

function isDriveRoot(value: string): boolean {
  return /^[A-Za-z]:[\\/]$/.test(value);
}

/** 去掉末尾分隔符，但保留 "D:\" 这类盘符根。 */
function stripTrailingSeparators(value: string): string {
  let out = value;
  while (out.length > 1 && (out.endsWith("/") || out.endsWith("\\"))) {
    if (isDriveRoot(out)) break;
    out = out.slice(0, -1);
  }
  return out;
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, "/");
}

/** 虚拟路径统一使用 "/" 分隔，并去掉首尾多余的分隔符。 */
function stripSlashes(value: string): string {
  return toPosixPath(value).replace(/^\/+/, "").replace(/\/+$/, "");
}

/** 目标路径是否位于 base 之内（含 base 自身）。 */
function isWithin(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) return false;
  return !path.isAbsolute(rel);
}

/** 用于重复目录判定的可比路径：Windows 下忽略大小写，并去掉末尾分隔符。 */
function comparablePath(value: string): string {
  const resolved = stripTrailingSeparators(path.resolve(value));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function rootName(rawName: string | undefined, resolvedPath: string): string {
  const explicit = rawName === undefined ? "" : stripControlChars(rawName).trim().slice(0, MAX_ROOT_NAME_LENGTH);
  if (explicit) return explicit;
  const base = isDriveRoot(resolvedPath) ? resolvedPath : path.basename(resolvedPath);
  const cleaned = stripControlChars(base).trim().slice(0, MAX_ROOT_NAME_LENGTH);
  return cleaned || stripTrailingSeparators(resolvedPath).slice(0, MAX_ROOT_NAME_LENGTH);
}

/**
 * 由绝对路径推导稳定的根目录 ID：<slug>_<8 位 hex>。
 * slug 取自目录名（盘符根取盘符字母），纯非 ASCII 目录名回退 "root"；
 * 哈希键在 Windows 下统一小写，保证 D:\Movies 与 d:\movies 得到同一 ID，且与数组顺序无关。
 */
export function deriveRootId(absPath: string): string {
  const resolved = stripTrailingSeparators(path.resolve(absPath));
  const hashKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const hash = createHash("sha256").update(hashKey, "utf8").digest("hex").slice(0, ROOT_ID_HASH_LENGTH);
  const rawName = isDriveRoot(resolved) ? resolved.slice(0, 1) : path.basename(resolved);
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, ROOT_ID_SLUG_MAX_LENGTH)
    .replace(/-+$/, "");
  return (slug || DEFAULT_ROOT_SLUG) + "_" + hash;
}

function parseMediaDirEnvItem(item: unknown, index: number): MediaDirConfigInput {
  if (typeof item === "string") {
    const trimmed = item.trim();
    if (!trimmed) throw new Error("MEDIA_DIRS 的第 " + (index + 1) + " 项是空路径");
    return trimmed;
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("MEDIA_DIRS 的第 " + (index + 1) + " 项必须是路径字符串或 { path } 对象");
  }
  const record = item as Record<string, unknown>;
  if (typeof record.path !== "string" || !record.path.trim()) {
    throw new Error("MEDIA_DIRS 的第 " + (index + 1) + " 项缺少 path 字符串");
  }
  if (record.id !== undefined && typeof record.id !== "string") {
    throw new Error("MEDIA_DIRS 的第 " + (index + 1) + " 项 id 必须是字符串");
  }
  if (record.name !== undefined && typeof record.name !== "string") {
    throw new Error("MEDIA_DIRS 的第 " + (index + 1) + " 项 name 必须是字符串");
  }
  const parsed: { id?: string; name?: string; path: string } = { path: record.path.trim() };
  if (typeof record.id === "string") parsed.id = record.id;
  if (typeof record.name === "string") parsed.name = record.name;
  return parsed;
}

/**
 * 解析 MEDIA_DIRS：以 "[" 开头按 JSON 数组解析（可混用字符串与 { path, id, name }），
 * 否则按平台原生分隔符切分（Windows 为 ";"，不会误切 "C:\" 盘符）。
 */
export function parseMediaDirsEnv(raw: string): MediaDirConfigInput[] {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return [];
  if (!trimmed.startsWith("[")) {
    return trimmed
      .split(path.delimiter)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error("MEDIA_DIRS 不是合法的 JSON: " + (error as Error).message);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("MEDIA_DIRS 的 JSON 必须是非空数组");
  }
  return parsed.map((item, index) => parseMediaDirEnvItem(item, index));
}

/**
 * 规范化 mediaDirs 配置：校验数量、路径、显式 ID，补齐缺省的 id / name，
 * 并拦截重复 ID 与重复目录（Windows 下不区分大小写）。
 */
export function normalizeMediaDirSpecs(inputs: readonly MediaDirConfigInput[], baseDir: string): MediaRootSpec[] {
  if (!Array.isArray(inputs)) throw new Error("mediaDirs 必须是数组");
  if (inputs.length === 0) throw new Error("mediaDirs 不能为空数组");
  if (inputs.length > MAX_MEDIA_ROOTS) {
    throw new Error("mediaDirs 最多支持 " + MAX_MEDIA_ROOTS + " 个根目录，当前为 " + inputs.length + " 个");
  }
  const specs: MediaRootSpec[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  for (let index = 0; index < inputs.length; index += 1) {
    const item = inputs[index];
    const label = "mediaDirs 的第 " + (index + 1) + " 项";
    let rawPath = "";
    let rawId: string | undefined;
    let rawName: string | undefined;
    if (typeof item === "string") {
      rawPath = item;
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      rawPath = typeof record.path === "string" ? record.path : "";
      if (record.id !== undefined && typeof record.id !== "string") {
        throw new Error(label + " id 必须是字符串");
      }
      if (record.name !== undefined && typeof record.name !== "string") {
        throw new Error(label + " name 必须是字符串");
      }
      if (typeof record.id === "string") rawId = record.id;
      if (typeof record.name === "string") rawName = record.name;
    } else {
      throw new Error(label + " 必须是路径字符串或 { path } 对象");
    }
    const trimmedPath = rawPath.trim();
    if (!trimmedPath) throw new Error(label + " 路径不能为空");
    if (trimmedPath.includes("\0")) throw new Error(label + " 路径包含非法空字符");
    const resolvedPath = stripTrailingSeparators(path.resolve(baseDir, trimmedPath));
    const id = rawId === undefined ? deriveRootId(resolvedPath) : rawId.trim();
    if (!ROOT_ID_PATTERN.test(id)) {
      throw new Error("mediaDirs 的根目录 ID 非法: " + id + "（只允许小写字母、数字、下划线、短横线，1-32 字符）");
    }
    if (seenIds.has(id)) throw new Error("mediaDirs 存在重复的根目录 ID: " + id);
    const comparable = comparablePath(resolvedPath);
    if (seenPaths.has(comparable)) throw new Error("mediaDirs 包含重复目录: " + resolvedPath);
    seenIds.add(id);
    seenPaths.add(comparable);
    specs.push({ id, name: rootName(rawName, resolvedPath), path: resolvedPath });
  }
  return specs;
}

/**
 * 媒体根注册表：所有路径解析都必须经过这里，避免多根场景下跨根越界或虚拟路径跳变。
 */
export class MediaRootRegistry {
  readonly roots: readonly MediaRoot[];
  readonly offlineRoots: readonly OfflineMediaRoot[];
  readonly isMultiRoot: boolean;
  private readonly rootsById: Map<string, MediaRoot>;

  constructor(roots: readonly MediaRoot[], offlineRoots: readonly OfflineMediaRoot[], isMultiRoot: boolean) {
    if (roots.length === 0) throw new Error("媒体根目录注册表至少需要一个可用根目录");
    this.roots = roots;
    this.offlineRoots = offlineRoots;
    this.isMultiRoot = isMultiRoot;
    const byId = new Map<string, MediaRoot>();
    for (const root of roots) byId.set(root.id, root);
    this.rootsById = byId;
  }

  get primaryRoot(): MediaRoot {
    return this.roots[0];
  }

  getRoot(id: string): MediaRoot | null {
    if (typeof id !== "string" || !id) return null;
    return this.rootsById.get(id) ?? null;
  }

  /**
   * 拆分虚拟路径："~<id>/a/b.mp4" 得到根 ID 与相对路径，其余情况根 ID 为 null。
   * 含 NUL 或根 ID 非法时返回 null。
   */
  parseVirtualPath(input: string): ParsedVirtualPath | null {
    if (typeof input !== "string" || input.includes("\0")) return null;
    const normalized = toPosixPath(input).replace(/^\/+/, "");
    if (!normalized.startsWith(VIRTUAL_ROOT_PREFIX)) {
      return { rootId: null, relativePath: stripSlashes(normalized) };
    }
    const rest = normalized.slice(VIRTUAL_ROOT_PREFIX.length);
    const slashIndex = rest.indexOf("/");
    const rootId = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
    const relativePath = slashIndex === -1 ? "" : stripSlashes(rest.slice(slashIndex + 1));
    if (!ROOT_ID_PATTERN.test(rootId)) return null;
    return { rootId, relativePath };
  }

  /** 把相对路径格式化为对外虚拟路径；单根模式保持既有形态（不带 "~" 前缀）。 */
  formatVirtualPath(rootId: string, relativePath: string): string {
    const rel = stripSlashes(relativePath ?? "");
    if (!this.isMultiRoot) return rel;
    return rel ? VIRTUAL_ROOT_PREFIX + rootId + "/" + rel : VIRTUAL_ROOT_PREFIX + rootId;
  }

  /** 词法层解析：不触碰文件系统，仅做路径边界检查。 */
  resolveLexical(inputPath: string): MediaRootResolution | null {
    // 空字符串代表"媒体库根目录"，单根模式下必须能解析到 primaryRoot。
    if (typeof inputPath !== "string" || inputPath.includes("\0")) return null;
    if (path.isAbsolute(inputPath)) return this.resolveAbsolute(inputPath);
    const parsed = this.parseVirtualPath(inputPath);
    if (!parsed) return null;
    if (parsed.rootId !== null) {
      const root = this.getRoot(parsed.rootId);
      if (!root) return null;
      return this.buildLexicalResolution(root, root.path, parsed.relativePath);
    }
    if (parsed.relativePath === "") {
      // 多根模式的空路径无法确定是哪一块盘，直接拒绝，避免误把第一根暴露出去。
      if (this.isMultiRoot) return null;
      return this.buildLexicalResolution(this.primaryRoot, this.primaryRoot.path, "");
    }
    // 升级期兼容：无前缀的旧客户端路径只在主根内解析。
    return this.buildLexicalResolution(this.primaryRoot, this.primaryRoot.path, parsed.relativePath);
  }

  /**
   * 真实路径解析：在词法结果之上再做 realpath 双侧比对。
   * 软链/junction 指向其它已注册根或根外目录时一律返回 null（不会重新匹配到别的根）。
   */
  async resolveReal(inputPath: string): Promise<MediaRootResolution | null> {
    const lexical = this.resolveLexical(inputPath);
    if (!lexical) return null;
    let realRoot: string;
    let realTarget: string;
    try {
      realRoot = await fsp.realpath(lexical.root.path);
      realTarget = await fsp.realpath(lexical.targetPath);
    } catch {
      return null;
    }
    if (!isWithin(realRoot, realTarget)) return null;
    const relativePath = stripSlashes(toPosixPath(path.relative(realRoot, realTarget)));
    return {
      root: lexical.root,
      targetPath: realTarget,
      relativePath,
      virtualPath: this.formatVirtualPath(lexical.root.id, relativePath),
    };
  }

  /** 把历史记录里的绝对路径映射回虚拟路径；不命中任何根时返回 null。 */
  toVirtualPath(absPath: string): string | null {
    if (typeof absPath !== "string" || !absPath || absPath.includes("\0")) return null;
    if (!path.isAbsolute(absPath)) return null;
    const abs = path.resolve(absPath);
    const match = this.matchAbsolute(abs);
    if (!match) return null;
    const relativePath = stripSlashes(toPosixPath(path.relative(match.base, abs)));
    return this.formatVirtualPath(match.root.id, relativePath);
  }

  private resolveAbsolute(inputPath: string): MediaRootResolution | null {
    const abs = path.resolve(inputPath);
    const match = this.matchAbsolute(abs);
    if (!match) return null;
    const relativePath = stripSlashes(toPosixPath(path.relative(match.base, abs)));
    return {
      root: match.root,
      targetPath: abs,
      relativePath,
      virtualPath: this.formatVirtualPath(match.root.id, relativePath),
    };
  }

  /** 绝对路径归属：同时比对词法路径与真实路径，嵌套根优先取最长匹配。 */
  private matchAbsolute(absPath: string): { root: MediaRoot; base: string } | null {
    let best: { root: MediaRoot; base: string } | null = null;
    for (const root of this.roots) {
      for (const base of [root.path, root.realPath]) {
        if (!base || !isWithin(base, absPath)) continue;
        if (!best || base.length > best.base.length) best = { root, base };
      }
    }
    return best;
  }

  private buildLexicalResolution(root: MediaRoot, base: string, relativePath: string): MediaRootResolution | null {
    const targetPath = path.resolve(base, relativePath);
    if (!isWithin(base, targetPath)) return null;
    const rel = stripSlashes(toPosixPath(path.relative(base, targetPath)));
    return {
      root,
      targetPath,
      relativePath: rel,
      virtualPath: this.formatVirtualPath(root.id, rel),
    };
  }
}

/** 同步构造单根注册表，供仍按单字符串调用的既有代码使用。 */
export function createSingleMediaRootRegistry(mediaRoot: string): MediaRootRegistry {
  const resolved = stripTrailingSeparators(path.resolve(mediaRoot));
  let realPath = resolved;
  try {
    realPath = fs.realpathSync(resolved);
  } catch {
    realPath = resolved;
  }
  const spec: MediaRootSpec = { id: deriveRootId(resolved), name: rootName(undefined, resolved), path: resolved };
  return new MediaRootRegistry([{ ...spec, realPath }], [], false);
}

/**
 * 构建注册表：单根沿用自动建目录；多根绝不自动 mkdir，离线盘跳过并告警，
 * 只要还有一个可用根就继续启动，且 isMultiRoot 保持 true（插拔移动硬盘不会让虚拟路径形态跳变）。
 */
export async function loadMediaRootRegistry(
  specs: readonly MediaRootSpec[],
  options: LoadMediaRootRegistryOptions = {},
): Promise<MediaRootRegistry> {
  if (!Array.isArray(specs) || specs.length === 0) throw new Error("媒体根目录配置不能为空");
  if (specs.length > MAX_MEDIA_ROOTS) {
    throw new Error("媒体根目录最多支持 " + MAX_MEDIA_ROOTS + " 个，当前为 " + specs.length + " 个");
  }
  if (specs.length === 1) {
    const spec = specs[0];
    if (options.autoCreateSingle !== false) {
      try {
        await fsp.mkdir(spec.path, { recursive: true });
      } catch (error) {
        throw new Error("无法创建媒体目录 " + spec.path + ": " + (error as Error).message);
      }
    }
    let realPath: string;
    try {
      realPath = await fsp.realpath(spec.path);
    } catch (error) {
      throw new Error("媒体目录不可访问 " + spec.path + ": " + (error as Error).message);
    }
    return new MediaRootRegistry([{ ...spec, realPath }], [], false);
  }

  const roots: MediaRoot[] = [];
  const offlineRoots: OfflineMediaRoot[] = [];
  for (const spec of specs) {
    let reason = "";
    let realPath = "";
    try {
      const info = await fsp.stat(spec.path);
      if (!info.isDirectory()) {
        reason = "不是目录";
      } else {
        realPath = await fsp.realpath(spec.path);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      reason = code ? "无法访问（" + code + "）" : (error as Error).message;
    }
    if (reason) {
      offlineRoots.push({ ...spec, reason });
      options.onWarning?.("媒体目录不可用，已跳过: " + spec.path + "（" + reason + "）");
      continue;
    }
    roots.push({ ...spec, realPath });
  }
  if (roots.length === 0) {
    const details = offlineRoots.map((root) => root.path + "（" + root.reason + "）").join("、");
    throw new Error("所有媒体目录都不可访问，请检查挂载或路径: " + details);
  }
  return new MediaRootRegistry(roots, offlineRoots, true);
}
