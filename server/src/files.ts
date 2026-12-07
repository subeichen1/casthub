// 文件浏览（/api/files）与流服务（/media，含手写 Range 处理）
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Dirent } from "node:fs";
import type * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { MediaFileEntry } from "./types";
import { createSingleMediaRootRegistry, type MediaRootRegistry } from "./media-roots";
import { MEDIA_URL_TTL_MS, safeTokenEquals, signMediaPath, verifyMediaPath } from "./security";
import { markEmbeddedCacheAccessed } from "./embedded-subtitles";
import {
  decodeSubtitleBuffer,
  findSubtitleCandidates,
  selectSubtitle,
  subtitleToSrt,
  type SubtitleFormat,
} from "./subtitles";

const MIME_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".ts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".srt": "application/x-subrip",
  ".vtt": "text/vtt",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

export interface FileRouteOptions {
  consoleToken: string;
  mediaSigningKey: Buffer;
  publicBaseUrl: string;
  /** 内嵌字幕抽取与去字幕副本缓存目录（必须位于 mediaRoot 之外）。 */
  embeddedCacheDir: string;
}

const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;
const SUPPORTED_SUBTITLE_FORMATS: readonly SubtitleFormat[] = ["srt", "vtt", "ass", "ssa", "smi", "sub"];
const MAX_SEARCH_QUERY_LENGTH = 128;
const MAX_SEARCH_TERMS = 8;
const MAX_SEARCH_DEPTH = 8;
const MAX_SEARCH_VISITED_DIRS = 500;
const MAX_SEARCH_SCANNED_ENTRIES = 20000;
const MAX_SEARCH_RESULTS = 2000;

export function mimeTypeOf(fileName: string): string {
  return MIME_TYPES[path.extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

/** 将相对路径安全解析到 root 内；越界返回 null（调用方回 403）。 */
export function resolveWithin(root: string, relative: string): string | null {
  const normalized = relative.replace(/\\/g, "/");
  if (normalized.includes("\0")) return null;
  // 控制台历史记录携带绝对路径；允许绝对路径但必须仍在 mediaRoot 内。
  const resolved = path.isAbsolute(relative)
    ? path.resolve(relative)
    : path.resolve(root, "." + (normalized.startsWith("/") ? normalized : "/" + normalized));
  const rel = path.relative(root, resolved);
  if (rel === "") return resolved;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return resolved;
}

/** 兼容包装：从多格式候选中选出一条字幕，返回其绝对路径。 */
export async function findSubtitleForVideo(videoPath: string): Promise<string | null> {
  const candidates = await findSubtitleCandidates(videoPath);
  return selectSubtitle(candidates)?.path ?? null;
}

/** 生成带签名、可被 DLNA 电视直接 GET 的 /api/subtitle URL。 */
export function buildSubtitleUrl(
  publicBaseUrl: string,
  mediaRoot: string | MediaRootRegistry,
  subtitlePath: string,
  signingKey: Buffer,
): string {
  // 多根模式必须按虚拟路径（~<rootId>/<rel>）签名，否则 /api/subtitle 无法反查到所属根。
  const rel =
    typeof mediaRoot === "string"
      ? path.relative(mediaRoot, subtitlePath).split(path.sep).join("/")
      : mediaRoot.toVirtualPath(subtitlePath);
  if (rel === null) throw new Error("字幕文件不在任何媒体根目录内: " + subtitlePath);
  const expires = Date.now() + MEDIA_URL_TTL_MS;
  const signature = signMediaPath(signingKey, rel, expires);
  return `${publicBaseUrl}/api/subtitle?path=${encodeURIComponent(rel)}&expires=${expires}&sig=${encodeURIComponent(signature)}`;
}

/** 生成内嵌字幕 SRT 的签名 URL；文件位于 embeddedCacheDir。 */
export function buildEmbeddedSubtitleUrl(
  publicBaseUrl: string,
  cacheRoot: string,
  subtitlePath: string,
  signingKey: Buffer,
): string {
  const rel = path.relative(cacheRoot, subtitlePath).split(path.sep).join("/");
  const expires = Date.now() + MEDIA_URL_TTL_MS;
  const signature = signMediaPath(signingKey, rel, expires);
  return `${publicBaseUrl}/api/embedded-subtitle?path=${encodeURIComponent(rel)}&expires=${expires}&sig=${encodeURIComponent(signature)}`;
}

/** 生成去字幕副本的签名 URL；文件位于 embeddedCacheDir。 */
export function buildEmbeddedMediaUrl(
  publicBaseUrl: string,
  cacheRoot: string,
  mediaPath: string,
  signingKey: Buffer,
  subtitlePath?: string,
): string {
  const rel = path.relative(cacheRoot, mediaPath).split(path.sep).join("/");
  const expires = Date.now() + MEDIA_URL_TTL_MS;
  const signature = signMediaPath(signingKey, rel, expires);
  const subtitleQuery = subtitlePath
    ? `&subtitle=${encodeURIComponent(path.relative(cacheRoot, subtitlePath).split(path.sep).join("/"))}`
    : "";
  return `${publicBaseUrl}/api/embedded-media?path=${encodeURIComponent(rel)}&expires=${expires}&sig=${encodeURIComponent(signature)}${subtitleQuery}`;
}

/** 在 resolveWithin 的基础上做 realpath 校验，阻止通过符号链接逃逸 mediaRoot。 */
export async function resolveWithinReal(mediaRoot: string, relative: string): Promise<string | null> {
  const lexical = resolveWithin(mediaRoot, relative);
  if (!lexical) return null;
  try {
    const realRoot = await fsp.realpath(mediaRoot);
    const realTarget = await fsp.realpath(lexical);
    const rel = path.relative(realRoot, realTarget);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return realTarget;
    return null;
  } catch {
    return null;
  }
}

function toEntry(root: string, fullPath: string, name: string, isDir: boolean, size: number): MediaFileEntry {
  const rel = path.relative(root, fullPath).split(path.sep).join("/");
  return { name, path: rel, isDir, size, mimeType: isDir ? "" : mimeTypeOf(name) };
}

interface SearchCollection {
  entries: MediaFileEntry[];
  fullPaths: Map<string, string>;
  truncated: boolean;
}

/** 搜索预算；多根模式按在线根数均分全局配额后逐根传入。 */
interface SearchLimits {
  maxDepth: number;
  maxVisitedDirs: number;
  maxScannedEntries: number;
  maxResults: number;
}

const DEFAULT_SEARCH_LIMITS: SearchLimits = {
  maxDepth: MAX_SEARCH_DEPTH,
  maxVisitedDirs: MAX_SEARCH_VISITED_DIRS,
  maxScannedEntries: MAX_SEARCH_SCANNED_ENTRIES,
  maxResults: MAX_SEARCH_RESULTS,
};

/** 目录列表统一排序：目录优先，其次按名称与路径做中文数字序比较。 */
function sortEntries(entries: MediaFileEntry[]): MediaFileEntry[] {
  return entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    const byName = a.name.localeCompare(b.name, "zh-CN", { numeric: true });
    if (byName !== 0) return byName;
    return a.path.localeCompare(b.path, "zh-CN", { numeric: true });
  });
}

/** 只对当前页的文件取 stat，避免大目录下逐项系统调用。 */
async function fillEntrySizes(
  page: MediaFileEntry[],
  fullPathByEntryPath: Map<string, string>,
  fallbackDir: string | null,
): Promise<void> {
  await Promise.all(
    page
      .filter((entry) => !entry.isDir)
      .map(async (entry) => {
        const fullPath =
          fullPathByEntryPath.get(entry.path) ?? (fallbackDir ? path.join(fallbackDir, entry.name) : null);
        if (!fullPath) {
          entry.size = 0;
          return;
        }
        try {
          const itemStat = await fsp.stat(fullPath);
          entry.size = itemStat.isFile() ? itemStat.size : 0;
        } catch {
          entry.size = 0;
        }
      }),
  );
}

/**
 * 在 target 下按关键词做有界迭代搜索；返回的条目路径由 formatPath 决定
 * （单根为相对 mediaRoot 的路径，多根为 "~<rootId>/<rel>" 虚拟路径）。
 */
async function searchEntries(
  root: string,
  target: string,
  rootDirents: Dirent[],
  terms: string[],
  limits: SearchLimits,
  formatPath: (relativePath: string) => string,
): Promise<SearchCollection> {
  const entries: MediaFileEntry[] = [];
  const fullPaths = new Map<string, string>();
  const pending: Array<{ dir: string; depth: number }> = [];
  let visitedDirs = 1;
  let scannedEntries = 0;
  let truncated = false;

  const scan = (dir: string, depth: number, dirents: Dirent[]): boolean => {
    for (const dirent of dirents) {
      if (scannedEntries >= limits.maxScannedEntries) {
        truncated = true;
        return true;
      }
      scannedEntries += 1;
      if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
      const full = path.join(dir, dirent.name);
      const relative = path.relative(target, full).split(path.sep).join("/").toLowerCase();
      if (terms.every((term) => relative.includes(term))) {
        const entry = toEntry(root, full, dirent.name, dirent.isDirectory(), 0);
        entry.path = formatPath(entry.path);
        entries.push(entry);
        fullPaths.set(entry.path, full);
        if (entries.length >= limits.maxResults) {
          truncated = true;
          return true;
        }
      }
      if (dirent.isDirectory()) {
        if (depth >= limits.maxDepth) {
          truncated = true;
          continue;
        }
        pending.push({ dir: full, depth: depth + 1 });
      }
    }
    return false;
  };

  if (scan(target, 0, rootDirents)) return { entries, fullPaths, truncated };
  for (let index = 0; index < pending.length; index += 1) {
    if (visitedDirs >= limits.maxVisitedDirs) {
      truncated = true;
      break;
    }
    const current = pending[index];
    visitedDirs += 1;
    let childDirents: Dirent[] = [];
    try {
      childDirents = await fsp.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (scan(current.dir, current.depth, childDirents)) break;
  }
  return { entries, fullPaths, truncated };
}

function headerToken(request: FastifyRequest): string {
  const raw = request.headers["x-casthub-token"];
  return Array.isArray(raw) ? (raw[0] ?? "") : String(raw ?? "");
}

function queryToken(request: FastifyRequest): string {
  const query = request.query as Record<string, unknown>;
  return typeof query.token === "string" ? query.token : "";
}

function consoleAuthorized(request: FastifyRequest, options: FileRouteOptions): boolean {
  return safeTokenEquals(options.consoleToken, headerToken(request) || queryToken(request));
}

function mediaAuthorized(request: FastifyRequest, relativePath: string, options: FileRouteOptions): boolean {
  const query = request.query as Record<string, unknown>;
  const expires = typeof query.expires === "string" ? Number(query.expires) : Number.NaN;
  const signature = typeof query.sig === "string" ? query.sig : "";
  if (verifyMediaPath(options.mediaSigningKey, relativePath, expires, signature)) return true;
  return consoleAuthorized(request, options);
}

/** 将已打开的文件按 HTTP Range 规则发送；embedded-media 与 /media 的 Range 语义保持一致。 */
async function sendFileWithRange(
  request: FastifyRequest,
  reply: FastifyReply,
  handle: fsp.FileHandle,
  stat: fs.Stats,
  contentType: string,
  captionInfoUrl?: string,
): Promise<unknown> {
  try {
    const size = stat.size;
    const rawRange = typeof request.headers.range === "string" ? request.headers.range.trim() : "";
    const rangeHeader = !rawRange.startsWith("bytes=") || rawRange.includes(",") ? "" : rawRange;
    let start = 0;
    let end = size > 0 ? size - 1 : 0;
    let statusCode = 200;

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (!match) {
        await handle.close();
        reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
        return;
      }
      const [, startRaw, endRaw] = match;
      if (startRaw === "" && endRaw === "") {
        await handle.close();
        reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
        return;
      }
      if (startRaw === "") {
        if (!/^\d+$/.test(endRaw)) {
          await handle.close();
          reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
          return;
        }
        const suffixLength = Number(endRaw);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
          await handle.close();
          reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
          return;
        }
        start = Math.max(0, size - suffixLength);
      } else {
        if (!/^\d+$/.test(startRaw) || (endRaw !== "" && !/^\d+$/.test(endRaw))) {
          await handle.close();
          reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
          return;
        }
        start = Number(startRaw);
        end = endRaw === "" ? size - 1 : Number(endRaw);
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size || size === 0) {
        await handle.close();
        reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "range not satisfiable" });
        return;
      }
      if (end >= size) end = size - 1;
      statusCode = 206;
    }

    reply.header("Accept-Ranges", "bytes");
    reply.header("Content-Type", contentType);
    if (captionInfoUrl) reply.header("CaptionInfo.sec", captionInfoUrl);
    if (statusCode === 206) reply.header("Content-Range", `bytes ${start}-${end}/${size}`);
    reply.header("Content-Length", statusCode === 206 ? end - start + 1 : size);
    reply.code(statusCode);
    if (request.method === "HEAD" || size === 0) {
      await handle.close();
      reply.send();
      return;
    }
    return reply.send(handle.createReadStream({ start, end, autoClose: true }));
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function registerFileRoutes(
  app: FastifyInstance,
  mediaRootOrRegistry: string | MediaRootRegistry,
  options: FileRouteOptions,
): Promise<void> {
  const registry =
    typeof mediaRootOrRegistry === "string" ? createSingleMediaRootRegistry(mediaRootOrRegistry) : mediaRootOrRegistry;
  await fsp.mkdir(options.embeddedCacheDir, { recursive: true });
  const embeddedRootReal = await fsp.realpath(options.embeddedCacheDir);

  /** /api/files 的增量元数据；既有 entries/total/hasMore 字段保持原样。 */
  const rootMeta = () => ({
    isMultiRoot: registry.isMultiRoot,
    roots: registry.roots.map((root) => ({
      id: root.id,
      name: root.name,
      virtualPath: registry.formatVirtualPath(root.id, ""),
    })),
  });

  app.get("/api/media-roots", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!consoleAuthorized(request, options)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    return reply.send({
      isMultiRoot: registry.isMultiRoot,
      roots: registry.roots.map((root) => ({
        id: root.id,
        name: root.name,
        path: root.path,
        virtualPath: registry.formatVirtualPath(root.id, ""),
      })),
      offlineRoots: registry.offlineRoots.map((root) => ({
        id: root.id,
        name: root.name,
        path: root.path,
        reason: root.reason,
      })),
    });
  });

  app.get("/api/files", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!consoleAuthorized(request, options)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    const query = request.query as { path?: string; limit?: string; offset?: string; q?: string };
    const raw = typeof query.path === "string" ? query.path : "";
    const searchQuery = typeof query.q === "string" ? query.q.trim().slice(0, MAX_SEARCH_QUERY_LENGTH) : "";
    const searchTerms = searchQuery.toLowerCase().split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_TERMS);
    const limit = Math.min(500, Math.max(1, Number.parseInt(query.limit ?? "200", 10) || 200));
    const offset = Math.max(0, Number.parseInt(query.offset ?? "0", 10) || 0);

    const searchMode = searchQuery.length > 0;
    let entries: MediaFileEntry[] = [];
    const fullPathByEntryPath = new Map<string, string>();
    let truncated = false;

    // 多根顶层：无 q 时列出各根目录，有 q 时按根均分配额做跨根有界搜索。
    if (registry.isMultiRoot && raw === "") {
      if (!searchMode) {
        for (const root of registry.roots) {
          entries.push({
            name: root.name,
            path: registry.formatVirtualPath(root.id, ""),
            isDir: true,
            size: 0,
            mimeType: "",
          });
        }
      } else {
        const onlineRoots = registry.roots;
        const perRootLimits: SearchLimits = {
          maxDepth: MAX_SEARCH_DEPTH,
          maxVisitedDirs: Math.max(50, Math.floor(MAX_SEARCH_VISITED_DIRS / onlineRoots.length)),
          maxScannedEntries: Math.max(1000, Math.floor(MAX_SEARCH_SCANNED_ENTRIES / onlineRoots.length)),
          maxResults: MAX_SEARCH_RESULTS,
        };
        for (const root of onlineRoots) {
          let rootDirents: Dirent[];
          try {
            rootDirents = await fsp.readdir(root.path, { withFileTypes: true });
          } catch {
            continue;
          }
          const found = await searchEntries(
            root.realPath,
            root.realPath,
            rootDirents,
            searchTerms,
            perRootLimits,
            (relativePath) => registry.formatVirtualPath(root.id, relativePath),
          );
          if (found.truncated) truncated = true;
          for (const entry of found.entries) {
            entries.push(entry);
            if (entries.length >= MAX_SEARCH_RESULTS) break;
          }
          for (const [entryPath, fullPath] of found.fullPaths) fullPathByEntryPath.set(entryPath, fullPath);
          if (entries.length >= MAX_SEARCH_RESULTS) {
            truncated = true;
            break;
          }
        }
      }
      sortEntries(entries);
      const topPage = entries.slice(offset, offset + limit);
      await fillEntrySizes(topPage, fullPathByEntryPath, null);
      return reply.send({
        entries: topPage,
        total: entries.length,
        offset,
        limit,
        hasMore: offset + topPage.length < entries.length,
        ...rootMeta(),
        ...(searchMode ? { truncated } : {}),
      });
    }

    // 顺序即安全边界：词法越界 403 → 词法目标不存在 404 → 逃逸/悬空软链 403 → 非目录 400。
    // 用 lstat 做存在性判断，不跟随软链，避免对指向根外的软链做目标探测。
    const lexical = registry.resolveLexical(raw);
    if (!lexical) {
      return reply.code(403).send({ error: "forbidden" });
    }
    try {
      await fsp.lstat(lexical.targetPath);
    } catch {
      return reply.code(404).send({ error: "not found" });
    }
    const resolution = await registry.resolveReal(raw);
    if (!resolution) {
      return reply.code(403).send({ error: "forbidden" });
    }
    const target = resolution.targetPath;
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(target);
    } catch {
      return reply.code(404).send({ error: "not found" });
    }
    if (!stat.isDirectory()) {
      return reply.code(400).send({ error: "not a directory" });
    }
    let dirents: Dirent[];
    try {
      dirents = await fsp.readdir(target, { withFileTypes: true });
    } catch {
      return reply.code(404).send({ error: "not found" });
    }
    const formatPath = (relativePath: string) => registry.formatVirtualPath(resolution.root.id, relativePath);
    if (!searchMode) {
      for (const dirent of dirents) {
        if (dirent.name.startsWith(".") || dirent.isSymbolicLink()) continue;
        const full = path.join(target, dirent.name);
        const entry = toEntry(resolution.root.realPath, full, dirent.name, dirent.isDirectory(), 0);
        entry.path = formatPath(entry.path);
        entries.push(entry);
      }
    } else {
      const found = await searchEntries(
        resolution.root.realPath,
        target,
        dirents,
        searchTerms,
        DEFAULT_SEARCH_LIMITS,
        formatPath,
      );
      entries = found.entries;
      truncated = found.truncated;
      for (const [entryPath, fullPath] of found.fullPaths) fullPathByEntryPath.set(entryPath, fullPath);
    }
    sortEntries(entries);
    const page = entries.slice(offset, offset + limit);
    await fillEntrySizes(page, fullPathByEntryPath, target);
    return reply.send({
      entries: page,
      total: entries.length,
      offset,
      limit,
      hasMore: offset + page.length < entries.length,
      ...rootMeta(),
      ...(searchMode ? { truncated } : {}),
    });
  });

  app.route({
    method: ["GET", "HEAD"],
    url: "/api/subtitle",
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const query = request.query as { path?: string };
      const rel = typeof query.path === "string" ? query.path : "";
      if (!rel || !mediaAuthorized(request, rel, options)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      const resolution = await registry.resolveReal(rel);
      if (!resolution) return reply.code(404).send({ error: "not found" });
      const target = resolution.targetPath;
      let stat: fs.Stats;
      try {
        stat = await fsp.stat(target);
      } catch {
        return reply.code(404).send({ error: "not found" });
      }
      if (!stat.isFile()) return reply.code(404).send({ error: "not found" });
      const format = path.extname(target).slice(1).toLowerCase() as SubtitleFormat;
      if (!SUPPORTED_SUBTITLE_FORMATS.includes(format)) {
        return reply.code(415).send({ error: "unsupported subtitle format" });
      }
      if (stat.size > MAX_SUBTITLE_BYTES) return reply.code(413).send({ error: "subtitle too large" });
      let raw: Buffer;
      try {
        raw = await fsp.readFile(target);
      } catch {
        return reply.code(404).send({ error: "not found" });
      }
      const srt = subtitleToSrt(decodeSubtitleBuffer(raw), format);
      if (!srt.trim()) return reply.code(422).send({ error: "subtitle parse failed" });
      const utf8 = Buffer.from(srt, "utf8");
      reply
        .header("Content-Type", `${mimeTypeOf("subtitle.srt")}; charset=utf-8`)
        .header("Content-Length", utf8.length)
        .header("Cache-Control", "no-store")
        .code(200);
      if (request.method === "HEAD") return reply.send();
      return reply.send(utf8);
    },
  });

  app.route({
    method: ["GET", "HEAD"],
    url: "/api/embedded-subtitle",
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const query = request.query as { path?: string };
      const rel = typeof query.path === "string" ? query.path : "";
      if (!rel || !mediaAuthorized(request, rel, options)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      const target = await resolveWithinReal(embeddedRootReal, rel);
      if (!target || path.extname(target).toLowerCase() !== ".srt") {
        return reply.code(404).send({ error: "not found" });
      }
      let stat: fs.Stats;
      try {
        stat = await fsp.stat(target);
      } catch {
        return reply.code(404).send({ error: "not found" });
      }
      if (!stat.isFile()) return reply.code(404).send({ error: "not found" });
      markEmbeddedCacheAccessed(target);
      if (stat.size > MAX_SUBTITLE_BYTES) return reply.code(413).send({ error: "subtitle too large" });
      let raw: Buffer;
      try {
        raw = await fsp.readFile(target);
      } catch {
        return reply.code(404).send({ error: "not found" });
      }
      reply
        .header("Content-Type", `${mimeTypeOf("subtitle.srt")}; charset=utf-8`)
        .header("Content-Length", raw.length)
        .header("Cache-Control", "no-store")
        .code(200);
      if (request.method === "HEAD") return reply.send();
      return reply.send(raw);
    },
  });

  app.route({
    method: ["GET", "HEAD"],
    url: "/api/embedded-media",
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const query = request.query as { path?: string; subtitles?: string; subtitle?: string };
      const rel = typeof query.path === "string" ? query.path : "";
      if (!rel || !mediaAuthorized(request, rel, options)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      const target = await resolveWithinReal(embeddedRootReal, rel);
      if (!target) return reply.code(404).send({ error: "not found" });
      if (!mimeTypeOf(target).startsWith("video/")) {
        return reply.code(415).send({ error: "unsupported embedded media format" });
      }
      // 先打开再 stat，避免检查与读取之间被替换（与 /media 相同）。
      let handle: fsp.FileHandle;
      let stat: fs.Stats;
      try {
        handle = await fsp.open(target, "r");
        stat = await handle.stat();
      } catch {
        return reply.code(404).send({ error: "not found" });
      }
      if (!stat.isFile()) {
        await handle.close();
        return reply.code(404).send({ error: "not found" });
      }
      markEmbeddedCacheAccessed(target);

      let captionInfoUrl: string | undefined;
      const subtitleDisabled = query.subtitles === "0";
      const wantsCaptionInfo = Object.keys(request.headers).some((key) => key.toLowerCase() === "getcaptioninfo.sec");
      if (!subtitleDisabled && wantsCaptionInfo) {
        let srtPath: string | null = null;
        if (typeof query.subtitle === "string" && query.subtitle) {
          srtPath = await resolveWithinReal(embeddedRootReal, query.subtitle);
        } else {
          // 兼容旧缓存：去字幕副本与同名 SRT 放在一起时仍可回退推断。
          const mediaName = path.basename(target);
          const srtName = mediaName.replace(/\.nosubs\.[^.]+$/i, ".srt");
          if (srtName !== mediaName) srtPath = path.join(path.dirname(target), srtName);
        }
        const srtStat = srtPath ? await fsp.stat(srtPath).catch(() => null) : null;
        if (srtPath && srtStat?.isFile()) {
          captionInfoUrl = buildEmbeddedSubtitleUrl(
            options.publicBaseUrl,
            embeddedRootReal,
            srtPath,
            options.mediaSigningKey,
          );
        }
      }
      await sendFileWithRange(request, reply, handle, stat, mimeTypeOf(target), captionInfoUrl);
    },
  });

  app.route({
    method: ["GET", "HEAD"],
    url: "/media/*",
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      let rel: string;
      try {
        rel = decodeURIComponent((request.params as Record<string, string>)["*"] ?? "");
      } catch {
        return reply.code(400).send({ error: "bad path" });
      }
      if (!mediaAuthorized(request, rel, options)) {
        return reply.code(401).send({ error: "unauthorized" });
      }

      // 先打开文件再 stat，避免检查与读取之间被替换（TOCTOU）。
      let handle: fsp.FileHandle;
      let stat: fs.Stats;
      let target: string;
      try {
        const resolved = await registry.resolveReal(rel);
        if (!resolved) return reply.code(404).send({ error: "not found" });
        target = resolved.targetPath;
        handle = await fsp.open(target, "r");
        stat = await handle.stat();
      } catch {
        return reply.code(404).send({ error: "not found" });
      }
      if (!stat.isFile()) {
        await handle.close();
        return reply.code(404).send({ error: "not found" });
      }

      try {
        const size = stat.size;
        const rawRange = typeof request.headers.range === "string" ? request.headers.range.trim() : "";
        // 多段 Range 或非 bytes 单位按 RFC 允许忽略，回退整文件 200；单段 Range 走 206。
        const rangeHeader = !rawRange.startsWith("bytes=") || rawRange.includes(",") ? "" : rawRange;
        let start = 0;
        let end = size > 0 ? size - 1 : 0;
        let statusCode = 200;

        if (rangeHeader) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
          if (!match) {
            await handle.close();
            return reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
          }
          const [, startRaw, endRaw] = match;
          if (startRaw === "" && endRaw === "") {
            await handle.close();
            return reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
          }
          if (startRaw === "") {
            if (!/^\d+$/.test(endRaw)) {
              await handle.close();
              return reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
            }
            const suffixLength = Number(endRaw);
            if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
              await handle.close();
              return reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
            }
            start = Math.max(0, size - suffixLength);
          } else {
            if (!/^\d+$/.test(startRaw) || (endRaw !== "" && !/^\d+$/.test(endRaw))) {
              await handle.close();
              return reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "invalid range" });
            }
            start = Number(startRaw);
            end = endRaw === "" ? size - 1 : Number(endRaw);
          }
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start > end ||
            start >= size ||
            size === 0
          ) {
            await handle.close();
            return reply.code(416).header("Content-Range", `bytes */${size}`).send({ error: "range not satisfiable" });
          }
          if (end >= size) end = size - 1;
          statusCode = 206;
        }

        reply.header("Accept-Ranges", "bytes");
        reply.header("Content-Type", mimeTypeOf(rel));
        // 只有 Samsung 式探测（带 getCaptionInfo.sec 请求头）才返回字幕发现头；
        // cast(subtitles=false) 生成的媒体 URL 带 subtitles=0，此时完全禁用。
        const subtitleDisabled = (request.query as { subtitles?: string }).subtitles === "0";
        const wantsCaptionInfo = Object.keys(request.headers).some((key) => key.toLowerCase() === "getcaptioninfo.sec");
        if (!subtitleDisabled && wantsCaptionInfo) {
          const candidates = await findSubtitleCandidates(target);
          const selected = selectSubtitle(candidates);
          if (selected) {
            reply.header(
              "CaptionInfo.sec",
              buildSubtitleUrl(options.publicBaseUrl, registry, selected.path, options.mediaSigningKey),
            );
          }
        }
        if (statusCode === 206) {
          reply.header("Content-Range", `bytes ${start}-${end}/${size}`);
        }
        reply.header("Content-Length", statusCode === 206 ? end - start + 1 : size);
        reply.code(statusCode);
        if (request.method === "HEAD" || size === 0) {
          await handle.close();
          return reply.send();
        }
        return reply.send(handle.createReadStream({ start, end, autoClose: true }));
      } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
      }
    },
  });
}
