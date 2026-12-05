// 内嵌字幕探测、轨道选择、文本字幕抽取与去字幕副本缓存。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { decodeSubtitleBuffer, DEFAULT_PREFERRED_LANGUAGES, subtitleToSrt, type SubtitleFormat } from "./subtitles";

export type EmbeddedSubtitleKind = "text" | "bitmap" | "unknown";

export interface EmbeddedSubtitleTrack {
  streamIndex: number;
  codecName: string;
  kind: EmbeddedSubtitleKind;
  language: string | null;
  title: string | null;
  isDefault: boolean;
  isForced: boolean;
}

export interface EmbeddedSubtitleProbe {
  available: boolean;
  tracks: EmbeddedSubtitleTrack[];
  error?: string;
}

export interface ExtractEmbeddedSubtitleOptions {
  cacheDir: string;
  ffmpegPath?: string;
}

export interface CreateSubtitleStrippedVideoOptions {
  cacheDir: string;
  ffmpegPath?: string;
  /** 与 SRT 对应的稳定文件名前缀；不传时按视频元数据计算。 */
  cacheKey?: string;
  /** 只保留指定 ffprobe 音轨序号；不传时保留全部音轨。 */
  audioStreamIndex?: number;
}

export interface CreateAudioSelectedVideoOptions {
  cacheDir: string;
  ffmpegPath?: string;
  /** 与视频对应的稳定文件名前缀；不传时按视频元数据计算。 */
  cacheKey?: string;
  /** 要保留的 ffprobe 音轨序号。 */
  audioStreamIndex: number;
}

export interface ExtractedSubtitle {
  srtPath: string;
  relativePath: string;
}

export interface StrippedVideo {
  videoPath: string;
  relativePath: string;
}

export interface MaterializedSubtitle {
  srtPath: string;
  relativePath: string;
}

export interface EmbeddedToolStatus {
  ffprobe: boolean;
  ffmpeg: boolean;
}

export interface CleanupEmbeddedCacheOptions {
  maxAgeMs?: number;
  maxTotalBytes?: number;
  protectRecentMs?: number;
}

const FFPROBE_TIMEOUT_MS = 15_000;
const FFMPEG_EXTRACT_TIMEOUT_MS = 120_000;
const FFMPEG_STRIP_TIMEOUT_MS = 120_000;
const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;
const MAX_TOOL_OUTPUT_BYTES = 16 * 1024 * 1024;
const PROBE_CACHE_MAX = 200;
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_CACHE_MAX_BYTES = 10 * 1024 * 1024 * 1024;
const DEFAULT_PROTECT_RECENT_MS = 2 * 60 * 60 * 1000;
const DEFAULT_CACHE_MIN_FREE_BYTES = 1024 * 1024 * 1024;
const RECENT_ACCESS_MAX = 2000;

const TEXT_CODECS = new Set([
  "ass",
  "jacosub",
  "lrc",
  "microdvd",
  "mov_text",
  "mpl2",
  "pjs",
  "realtext",
  "sami",
  "scc",
  "srt",
  "ssa",
  "stl",
  "subrip",
  "subviewer",
  "text",
  "vtt",
  "webvtt",
]);

const BITMAP_CODECS = new Set([
  "dvb_subtitle",
  "dvb_teletext",
  "dvbsub",
  "dvd_subtitle",
  "dvdsub",
  "hdmv_pgs_subtitle",
  "pgssub",
  "vobsub",
  "xsub",
]);

const probeCache = new Map<string, { key: string; probe: EmbeddedSubtitleProbe }>();
const extractionCache = new Map<string, Promise<ExtractedSubtitle>>();
const strippedCache = new Map<string, Promise<StrippedVideo>>();
const materializedCache = new Map<string, Promise<MaterializedSubtitle>>();
const cleanupTimes = new Map<string, number>();
const activeOutputs = new Set<string>();
const recentAccessTimes = new Map<string, number>();

function resolveNonNegativeEnvBytes(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function resolvePositiveEnvBytes(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function resolveMaxTotalBytes(): number {
  return resolvePositiveEnvBytes("CASTHUB_EMBEDDED_CACHE_MAX_BYTES", DEFAULT_CACHE_MAX_BYTES);
}

function resolveMinFreeBytes(): number {
  return resolveNonNegativeEnvBytes("CASTHUB_EMBEDDED_CACHE_MIN_FREE_BYTES", DEFAULT_CACHE_MIN_FREE_BYTES);
}

function normalizeNonNegativeOption(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 记录缓存文件的最近访问时间；仅供进程内 LRU 判定使用。 */
export function markEmbeddedCacheAccessed(filePath: string): void {
  const resolved = path.resolve(filePath);
  recentAccessTimes.delete(resolved);
  recentAccessTimes.set(resolved, Date.now());
  while (recentAccessTimes.size > RECENT_ACCESS_MAX) {
    const oldest = recentAccessTimes.keys().next().value;
    if (oldest === undefined) break;
    recentAccessTimes.delete(oldest);
  }
}

export interface ToolResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function resolveToolInvocation(toolPath: string, args: string[]): { command: string; args: string[] } {
  if (/\.(?:cjs|mjs|js)$/i.test(toolPath)) {
    return { command: process.execPath, args: [toolPath, ...args] };
  }
  return { command: toolPath, args };
}

export function runTool(toolPath: string, args: string[], timeoutMs: number): Promise<ToolResult> {
  return new Promise<ToolResult>((resolve, reject) => {
    const invocation = resolveToolInvocation(toolPath, args);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.command, invocation.args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const finish = (result: ToolResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= MAX_TOOL_OUTPUT_BYTES) stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_TOOL_OUTPUT_BYTES) stderrChunks.push(chunk);
    });
    child.on("error", (error) => fail(error));
    child.on("close", (code, signal) => {
      finish({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });
  });
}

export function toolPathFromEnv(name: string, fallback: string): string {
  const value = (process.env[name] ?? "").trim();
  return value || fallback;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeTagValue(tags: unknown, key: string): string | null {
  if (!tags || typeof tags !== "object" || Array.isArray(tags)) return null;
  const record = tags as Record<string, unknown>;
  let raw: unknown = record[key];
  if (raw === undefined) {
    const wanted = key.toLowerCase();
    for (const [name, value] of Object.entries(record)) {
      if (name.toLowerCase() === wanted) {
        raw = value;
        break;
      }
    }
  }
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  return value ? value : null;
}

function dispositionFlag(disposition: unknown, key: "default" | "forced"): boolean {
  if (!disposition || typeof disposition !== "object" || Array.isArray(disposition)) return false;
  const value = (disposition as Record<string, unknown>)[key];
  return value === 1 || value === true || value === "1";
}

/** 将 ffprobe codec_name 归类为文本、图片或未知字幕。 */
export function classifyEmbeddedSubtitleCodec(codecName: string): EmbeddedSubtitleKind {
  const codec = String(codecName ?? "")
    .trim()
    .toLowerCase();
  if (TEXT_CODECS.has(codec)) return "text";
  if (BITMAP_CODECS.has(codec)) return "bitmap";
  return "unknown";
}

/** 解析 ffprobe -show_streams JSON；独立导出便于单元测试错误分支。 */
export function parseEmbeddedSubtitleProbe(raw: string): EmbeddedSubtitleProbe {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (error) {
    return { available: false, tracks: [], error: "ffprobe 输出不是有效 JSON: " + errorMessage(error) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { available: false, tracks: [], error: "ffprobe 输出格式无效" };
  }
  const streams = (parsed as Record<string, unknown>).streams;
  if (streams === undefined) return { available: true, tracks: [] };
  if (!Array.isArray(streams)) {
    return { available: false, tracks: [], error: "ffprobe 输出缺少 streams 数组" };
  }
  const tracks: EmbeddedSubtitleTrack[] = [];
  for (const rawStream of streams) {
    if (!rawStream || typeof rawStream !== "object" || Array.isArray(rawStream)) continue;
    const stream = rawStream as Record<string, unknown>;
    const codecType = String(stream.codec_type ?? "")
      .trim()
      .toLowerCase();
    if (codecType !== "subtitle") continue;
    const streamIndex = Number(stream.index);
    if (!Number.isInteger(streamIndex) || streamIndex < 0) continue;
    const codecName = String(stream.codec_name ?? "")
      .trim()
      .toLowerCase();
    tracks.push({
      streamIndex,
      codecName,
      kind: classifyEmbeddedSubtitleCodec(codecName),
      language: normalizeTagValue(stream.tags, "language"),
      title: normalizeTagValue(stream.tags, "title"),
      isDefault: dispositionFlag(stream.disposition, "default"),
      isForced: dispositionFlag(stream.disposition, "forced"),
    });
  }
  tracks.sort((a, b) => a.streamIndex - b.streamIndex);
  return { available: true, tracks };
}

function cloneProbe(probe: EmbeddedSubtitleProbe): EmbeddedSubtitleProbe {
  return { ...probe, tracks: probe.tracks.map((track) => ({ ...track })) };
}

export function clearEmbeddedProbeCache(): void {
  probeCache.clear();
}

async function probeKey(videoPath: string): Promise<{ key: string; realPath: string }> {
  const realPath = await fsp.realpath(path.resolve(videoPath));
  const stat = await fsp.stat(realPath);
  if (!stat.isFile()) throw new Error("不是文件");
  return {
    key: realPath + "|" + stat.size + "|" + Math.trunc(stat.mtimeMs),
    realPath,
  };
}

/** 使用 ffprobe 探测视频内嵌字幕轨，结果按 realpath+size+mtime 缓存。 */
export async function probeEmbeddedSubtitles(videoPath: string): Promise<EmbeddedSubtitleProbe> {
  let identity: { key: string; realPath: string };
  try {
    identity = await probeKey(videoPath);
  } catch (error) {
    return { available: false, tracks: [], error: "无法读取视频文件: " + errorMessage(error) };
  }
  const cached = probeCache.get(identity.key);
  if (cached) return cloneProbe(cached.probe);

  const ffprobePath = toolPathFromEnv("FFPROBE_PATH", "ffprobe");
  let result: ToolResult;
  try {
    result = await runTool(
      ffprobePath,
      ["-v", "error", "-print_format", "json", "-show_streams", identity.realPath],
      FFPROBE_TIMEOUT_MS,
    );
  } catch (error) {
    return { available: false, tracks: [], error: "ffprobe 不可用: " + errorMessage(error) };
  }
  if (result.timedOut) {
    return { available: false, tracks: [], error: "ffprobe 超时（" + FFPROBE_TIMEOUT_MS + "ms）" };
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim() || "退出码 " + String(result.code);
    return { available: false, tracks: [], error: "ffprobe 失败: " + detail };
  }
  const probe = parseEmbeddedSubtitleProbe(result.stdout);
  if (probeCache.size >= PROBE_CACHE_MAX) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) probeCache.delete(oldest);
  }
  probeCache.set(identity.key, { key: identity.key, probe });
  return cloneProbe(probe);
}

function languagePreferenceRank(language: string | null, preferred: readonly string[]): number {
  if (!language) return preferred.length + 1;
  const normalized = language.trim().toLowerCase();
  const exact = preferred.indexOf(normalized);
  if (exact >= 0) return exact;
  for (let index = 0; index < preferred.length; index += 1) {
    const tag = preferred[index];
    if (normalized.startsWith(tag + "-") || tag.startsWith(normalized + "-")) return index + 0.5;
  }
  return preferred.length + 1;
}

/** 按显式索引、default、语言偏好、其他非 forced、forced 的顺序选择一条文本字幕。 */
export async function selectEmbeddedSubtitleTrack(
  tracks: readonly EmbeddedSubtitleTrack[],
  options: { requestedStreamIndex?: number; preferredLanguages?: readonly string[] } = {},
): Promise<EmbeddedSubtitleTrack | null> {
  const textTracks = tracks
    .filter((track) => track.kind === "text")
    .slice()
    .sort((a, b) => a.streamIndex - b.streamIndex);
  if (textTracks.length === 0) return null;
  if (options.requestedStreamIndex !== undefined) {
    return textTracks.find((track) => track.streamIndex === options.requestedStreamIndex) ?? null;
  }
  const nonForced = textTracks.filter((track) => !track.isForced);
  const defaultTrack = nonForced.find((track) => track.isDefault);
  if (defaultTrack) return defaultTrack;

  const preferred = options.preferredLanguages ?? DEFAULT_PREFERRED_LANGUAGES;
  let preferredTrack: EmbeddedSubtitleTrack | null = null;
  let preferredRank = Number.POSITIVE_INFINITY;
  for (const track of nonForced) {
    const rank = languagePreferenceRank(track.language, preferred);
    if (
      rank < preferred.length &&
      (rank < preferredRank ||
        (rank === preferredRank && (!preferredTrack || track.streamIndex < preferredTrack.streamIndex)))
    ) {
      preferredTrack = track;
      preferredRank = rank;
    }
  }
  if (preferredTrack) return preferredTrack;
  if (nonForced.length > 0) return nonForced[0];
  return textTracks.find((track) => track.isForced) ?? null;
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeCacheStem(cacheKey: string | undefined): string | null {
  if (!cacheKey) return null;
  const stem = path.basename(cacheKey).replace(/\.[^.]+$/, "");
  if (!/^[a-f0-9]{32,64}$/i.test(stem)) return null;
  return stem.toLowerCase();
}

async function ensureCacheDir(cacheDir: string): Promise<string> {
  const resolved = path.resolve(cacheDir);
  await fsp.mkdir(resolved, { recursive: true });
  scheduleCleanup(resolved);
  return resolved;
}

function scheduleCleanup(cacheDir: string): void {
  const last = cleanupTimes.get(cacheDir) ?? 0;
  const now = Date.now();
  if (now - last < CLEANUP_INTERVAL_MS) return;
  cleanupTimes.set(cacheDir, now);
  // 清理失败不能影响探测/投屏主流程。
  void cleanupEmbeddedCache(cacheDir).catch((error) => {
    console.warn("[embedded-subtitles] 缓存清理失败: " + errorMessage(error));
  });
}

/**
 * 清理缓存：先按过期时间删除，再按 LRU 总容量上限淘汰。
 * 仅处理 cacheDir 顶层的普通文件，不递归、不跟随符号链接。
 */
export async function cleanupEmbeddedCache(
  cacheDir: string,
  maxAgeMsOrOptions: number | CleanupEmbeddedCacheOptions = CACHE_MAX_AGE_MS,
): Promise<number> {
  const options = typeof maxAgeMsOrOptions === "number" ? { maxAgeMs: maxAgeMsOrOptions } : (maxAgeMsOrOptions ?? {});
  const maxAgeMs = normalizeNonNegativeOption(options.maxAgeMs, CACHE_MAX_AGE_MS);
  const maxTotalBytes = normalizeNonNegativeOption(options.maxTotalBytes, resolveMaxTotalBytes());
  const protectRecentMs = normalizeNonNegativeOption(options.protectRecentMs, DEFAULT_PROTECT_RECENT_MS);
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(cacheDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const now = Date.now();
  const cutoff = now - maxAgeMs;
  let removed = 0;
  const files: Array<{
    fullPath: string;
    resolvedPath: string;
    size: number;
    mtimeMs: number;
    accessedAt: number | undefined;
    protectedByAccess: boolean;
    deleted: boolean;
  }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(cacheDir, entry.name);
    const resolvedPath = path.resolve(fullPath);
    if (entry.name.includes(".part") || activeOutputs.has(resolvedPath)) continue;
    let stat: Stats;
    try {
      stat = await fsp.stat(fullPath);
    } catch {
      // 文件可能被其他进程删除或仍被占用，跳过。
      continue;
    }
    if (!stat.isFile()) continue;
    const accessedAt = recentAccessTimes.get(resolvedPath);
    const protectedByAccess = accessedAt !== undefined && now - accessedAt < protectRecentMs;
    const file = {
      fullPath,
      resolvedPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      accessedAt,
      protectedByAccess,
      deleted: false,
    };
    files.push(file);
    if (!protectedByAccess && stat.mtimeMs < cutoff) {
      try {
        await fsp.unlink(fullPath);
        file.deleted = true;
        removed += 1;
        recentAccessTimes.delete(resolvedPath);
      } catch {
        // 单文件删除失败时保留，后续容量阶段仍可再次尝试。
      }
    }
  }

  const remaining = files.filter((file) => !file.deleted);
  let totalBytes = remaining.reduce((sum, file) => sum + file.size, 0);
  if (totalBytes > maxTotalBytes) {
    const evictable = remaining
      .filter((file) => !file.protectedByAccess)
      .sort((a, b) => Math.max(a.accessedAt ?? 0, a.mtimeMs) - Math.max(b.accessedAt ?? 0, b.mtimeMs));
    for (const file of evictable) {
      if (totalBytes <= maxTotalBytes) break;
      try {
        await fsp.unlink(file.fullPath);
        file.deleted = true;
        totalBytes -= file.size;
        removed += 1;
        recentAccessTimes.delete(file.resolvedPath);
      } catch {
        // 删除失败的文件继续保留在总占用中，尝试下一个。
      }
    }
  }
  return removed;
}

/** 读取缓存目录所在文件系统的可用字节；不支持 statfs 时返回 null 并降级放行。 */
async function availableDiskBytes(cacheDir: string): Promise<bigint | null> {
  try {
    const stats = await fsp.statfs(cacheDir);
    return BigInt(stats.bavail) * BigInt(stats.bsize);
  } catch (error) {
    console.warn("[embedded-subtitles] 无法读取缓存目录磁盘空间，跳过预检: " + errorMessage(error));
    return null;
  }
}

/** 写入视频副本前预检磁盘空间；空间不足时先清缓存，仍不足则阻止 ffmpeg 启动。 */
async function assertEnoughDiskSpace(cacheDir: string, requiredVideoBytes: number): Promise<void> {
  const required = Number.isFinite(requiredVideoBytes) ? Math.max(0, Math.trunc(requiredVideoBytes)) : 0;
  const needed = BigInt(required) + BigInt(resolveMinFreeBytes());
  let available = await availableDiskBytes(cacheDir);
  if (available === null) return;
  if (available < needed) {
    await cleanupEmbeddedCache(cacheDir);
    available = await availableDiskBytes(cacheDir);
    if (available === null) return;
  }
  if (available < needed) {
    const mib = BigInt(1024 * 1024);
    const needMb = Number((needed + mib - 1n) / mib);
    const availMb = Number(available / mib);
    throw new Error(
      "缓存目录剩余磁盘空间不足（至少需要约 " + needMb + " MB，当前可用 " + availMb + " MB），请清理磁盘空间后重试",
    );
  }
}

async function existingOutput(filePath: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size <= 0) return false;
    markEmbeddedCacheAccessed(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveVideoIdentity(
  videoPath: string,
  marker: string,
  track?: EmbeddedSubtitleTrack,
): Promise<{ realPath: string; key: string; size: number }> {
  const realPath = await fsp.realpath(path.resolve(videoPath));
  const stat = await fsp.stat(realPath);
  if (!stat.isFile()) throw new Error("不是文件");
  const trackPart = track ? "|" + track.streamIndex + "|" + track.codecName : "";
  return {
    realPath,
    key: realPath + "|" + stat.size + "|" + Math.trunc(stat.mtimeMs) + "|" + marker + trackPart,
    size: stat.size,
  };
}

function cacheRelative(cacheDir: string, filePath: string): string {
  return path.relative(cacheDir, filePath).replace(/\\/g, "/");
}

function cleanupPart(partPath: string): void {
  void fsp.unlink(partPath).catch(() => undefined);
}

/** ffmpeg 把 ASS 转成 SRT 时会保留 <font> 与 {\an8} 等样式标记，电视字幕渲染器通常不认，清洗成纯文本。 */
function sanitizeExtractedSrt(input: string): string {
  const plain = input
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'");
  // 再解析一次：清掉标签后变成空白的字幕块会被丢弃，时间轴保持原样。
  return subtitleToSrt(plain, "srt");
}

/** 抽取单条文本字幕为 UTF-8 SRT，使用临时文件 + 原子重命名。 */
export async function extractEmbeddedSubtitleToSrt(
  videoPath: string,
  track: EmbeddedSubtitleTrack,
  options: ExtractEmbeddedSubtitleOptions,
): Promise<ExtractedSubtitle> {
  if (track.kind !== "text") {
    throw new Error("字幕流 " + track.streamIndex + " 不是文本字幕，无法抽取");
  }
  const cacheDir = await ensureCacheDir(options.cacheDir);
  const identity = await resolveVideoIdentity(videoPath, "subtitle-v2", track);
  const outputName = hashText(identity.key) + ".srt";
  const outputPath = path.join(cacheDir, outputName);
  if (await existingOutput(outputPath)) {
    return { srtPath: outputPath, relativePath: cacheRelative(cacheDir, outputPath) };
  }
  const inflight = extractionCache.get(outputPath);
  if (inflight) return inflight;

  const task = (async (): Promise<ExtractedSubtitle> => {
    const partPath =
      outputPath + "." + process.pid + "." + Date.now() + "." + Math.random().toString(16).slice(2) + ".part";
    activeOutputs.add(outputPath);
    try {
      const ffmpegPath = options.ffmpegPath ?? toolPathFromEnv("FFMPEG_PATH", "ffmpeg");
      const result = await runTool(
        ffmpegPath,
        [
          "-v",
          "error",
          "-y",
          "-i",
          identity.realPath,
          "-map",
          "0:" + track.streamIndex,
          "-c:s",
          "srt",
          "-f",
          "srt",
          partPath,
        ],
        FFMPEG_EXTRACT_TIMEOUT_MS,
      );
      if (result.timedOut) throw new Error("ffmpeg 抽取字幕超时（" + FFMPEG_EXTRACT_TIMEOUT_MS + "ms）");
      if (result.code !== 0) {
        throw new Error("ffmpeg 抽取字幕失败: " + (result.stderr.trim() || "退出码 " + String(result.code)));
      }
      const partStat = await fsp.stat(partPath).catch(() => null);
      if (!partStat || !partStat.isFile() || partStat.size === 0) {
        throw new Error("ffmpeg 未生成字幕文件");
      }
      if (partStat.size > MAX_SUBTITLE_BYTES) {
        throw new Error("字幕文件超过 " + MAX_SUBTITLE_BYTES + " 字节限制");
      }
      const raw = await fsp.readFile(partPath);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      } catch {
        throw new Error("ffmpeg 生成的字幕不是有效 UTF-8");
      }
      const cleaned = sanitizeExtractedSrt(text.replace(/^\uFEFF/, ""));
      if (!cleaned.trim()) throw new Error("ffmpeg 生成的字幕为空");
      await fsp.writeFile(partPath, cleaned, "utf8");
      await fsp.rename(partPath, outputPath).catch(async (error) => {
        if (await existingOutput(outputPath)) return;
        throw error;
      });
      markEmbeddedCacheAccessed(outputPath);
      return { srtPath: outputPath, relativePath: cacheRelative(cacheDir, outputPath) };
    } finally {
      activeOutputs.delete(outputPath);
      cleanupPart(partPath);
    }
  })();
  extractionCache.set(outputPath, task);
  try {
    return await task;
  } finally {
    extractionCache.delete(outputPath);
  }
}

/** 生成同扩展名、仅视频+音频、不重编码的去字幕副本；可同时锁定一条音轨。 */
export async function createSubtitleStrippedVideo(
  videoPath: string,
  options: CreateSubtitleStrippedVideoOptions,
): Promise<StrippedVideo> {
  if (
    options.audioStreamIndex !== undefined &&
    (!Number.isInteger(options.audioStreamIndex) || options.audioStreamIndex < 0)
  ) {
    throw new Error("音轨序号无效");
  }
  const cacheDir = await ensureCacheDir(options.cacheDir);
  const marker = options.audioStreamIndex === undefined ? "stripped" : "stripped-audio-" + options.audioStreamIndex;
  const identity = await resolveVideoIdentity(videoPath, marker);
  const extension = path.extname(identity.realPath).toLowerCase() || ".mp4";
  const stem = safeCacheStem(options.cacheKey) ?? hashText(identity.key);
  const suffix = options.audioStreamIndex === undefined ? ".nosubs" : ".a" + options.audioStreamIndex + ".nosubs";
  const outputPath = path.join(cacheDir, stem + suffix + extension);
  if (await existingOutput(outputPath)) {
    return { videoPath: outputPath, relativePath: cacheRelative(cacheDir, outputPath) };
  }
  const inflight = strippedCache.get(outputPath);
  if (inflight) return inflight;

  const task = (async (): Promise<StrippedVideo> => {
    const partPath =
      outputPath +
      "." +
      process.pid +
      "." +
      Date.now() +
      "." +
      Math.random().toString(16).slice(2) +
      ".part" +
      extension;
    try {
      await assertEnoughDiskSpace(cacheDir, identity.size);
      activeOutputs.add(outputPath);
      const ffmpegPath = options.ffmpegPath ?? toolPathFromEnv("FFMPEG_PATH", "ffmpeg");
      const audioMap = options.audioStreamIndex === undefined ? "0:a?" : "0:" + options.audioStreamIndex;
      const result = await runTool(
        ffmpegPath,
        [
          "-v",
          "error",
          "-y",
          "-i",
          identity.realPath,
          "-map",
          "0:v:0",
          "-map",
          audioMap,
          "-c",
          "copy",
          "-sn",
          partPath,
        ],
        FFMPEG_STRIP_TIMEOUT_MS,
      );
      if (result.timedOut) throw new Error("ffmpeg 生成投屏副本超时（" + FFMPEG_STRIP_TIMEOUT_MS + "ms）");
      if (result.code !== 0) {
        throw new Error("ffmpeg 生成投屏副本失败: " + (result.stderr.trim() || "退出码 " + String(result.code)));
      }
      const partStat = await fsp.stat(partPath).catch(() => null);
      if (!partStat || !partStat.isFile() || partStat.size === 0) {
        throw new Error("ffmpeg 未生成投屏副本");
      }
      await fsp.rename(partPath, outputPath).catch(async (error) => {
        if (await existingOutput(outputPath)) return;
        throw error;
      });
      markEmbeddedCacheAccessed(outputPath);
      void cleanupEmbeddedCache(cacheDir).catch((error) => {
        console.warn("[embedded-subtitles] 缓存清理失败: " + errorMessage(error));
      });
      return { videoPath: outputPath, relativePath: cacheRelative(cacheDir, outputPath) };
    } finally {
      activeOutputs.delete(outputPath);
      cleanupPart(partPath);
    }
  })();
  strippedCache.set(outputPath, task);
  try {
    return await task;
  } finally {
    strippedCache.delete(outputPath);
  }
}

/** 生成同扩展名的音轨锁定副本：保留视频与全部内嵌字幕，仅保留指定音轨。 */
export async function createAudioSelectedVideo(
  videoPath: string,
  options: CreateAudioSelectedVideoOptions,
): Promise<StrippedVideo> {
  if (!Number.isInteger(options.audioStreamIndex) || options.audioStreamIndex < 0) {
    throw new Error("音轨序号无效");
  }
  const cacheDir = await ensureCacheDir(options.cacheDir);
  const identity = await resolveVideoIdentity(videoPath, "audio-" + options.audioStreamIndex);
  const extension = path.extname(identity.realPath).toLowerCase() || ".mp4";
  const stem = safeCacheStem(options.cacheKey) ?? hashText(identity.key);
  const suffix = ".a" + options.audioStreamIndex + ".mux";
  const outputPath = path.join(cacheDir, stem + suffix + extension);
  if (await existingOutput(outputPath)) {
    return { videoPath: outputPath, relativePath: cacheRelative(cacheDir, outputPath) };
  }
  const inflight = strippedCache.get(outputPath);
  if (inflight) return inflight;

  const task = (async (): Promise<StrippedVideo> => {
    const partPath =
      outputPath +
      "." +
      process.pid +
      "." +
      Date.now() +
      "." +
      Math.random().toString(16).slice(2) +
      ".part" +
      extension;
    try {
      await assertEnoughDiskSpace(cacheDir, identity.size);
      activeOutputs.add(outputPath);
      const ffmpegPath = options.ffmpegPath ?? toolPathFromEnv("FFMPEG_PATH", "ffmpeg");
      const result = await runTool(
        ffmpegPath,
        [
          "-v",
          "error",
          "-y",
          "-i",
          identity.realPath,
          "-map",
          "0:v:0",
          "-map",
          "0:" + options.audioStreamIndex,
          "-map",
          "0:s?",
          "-c",
          "copy",
          partPath,
        ],
        FFMPEG_STRIP_TIMEOUT_MS,
      );
      if (result.timedOut) throw new Error("ffmpeg 生成音轨副本超时（" + FFMPEG_STRIP_TIMEOUT_MS + "ms）");
      if (result.code !== 0) {
        throw new Error("ffmpeg 生成音轨副本失败: " + (result.stderr.trim() || "退出码 " + String(result.code)));
      }
      const partStat = await fsp.stat(partPath).catch(() => null);
      if (!partStat || !partStat.isFile() || partStat.size === 0) {
        throw new Error("ffmpeg 未生成音轨副本");
      }
      await fsp.rename(partPath, outputPath).catch(async (error) => {
        if (await existingOutput(outputPath)) return;
        throw error;
      });
      markEmbeddedCacheAccessed(outputPath);
      void cleanupEmbeddedCache(cacheDir).catch((error) => {
        console.warn("[embedded-subtitles] 缓存清理失败: " + errorMessage(error));
      });
      return { videoPath: outputPath, relativePath: cacheRelative(cacheDir, outputPath) };
    } finally {
      activeOutputs.delete(outputPath);
      cleanupPart(partPath);
    }
  })();
  strippedCache.set(outputPath, task);
  try {
    return await task;
  } finally {
    strippedCache.delete(outputPath);
  }
}

/**
 * 把外挂字幕统一转成缓存目录内的 UTF-8 SRT。
 * 用于 DLNA 外挂字幕场景：需要同时提供一份“去内嵌字幕”的视频副本，
 * 而 /api/embedded-subtitle 只接受缓存目录内的相对路径。
 */
export async function materializeExternalSubtitleToSrt(
  subtitlePath: string,
  format: SubtitleFormat,
  options: { cacheDir: string; cacheKey?: string },
): Promise<MaterializedSubtitle> {
  const cacheDir = await ensureCacheDir(options.cacheDir);
  const realPath = await fsp.realpath(path.resolve(subtitlePath));
  const stat = await fsp.stat(realPath);
  if (!stat.isFile()) throw new Error("外挂字幕不是文件");
  if (stat.size > MAX_SUBTITLE_BYTES) throw new Error("外挂字幕文件过大");
  const stem =
    safeCacheStem(options.cacheKey) ??
    hashText(realPath + "|" + stat.size + "|" + Math.trunc(stat.mtimeMs) + "|external-srt|" + format);
  const outputPath = path.join(cacheDir, stem + ".external.srt");
  if (await existingOutput(outputPath)) {
    return { srtPath: outputPath, relativePath: cacheRelative(cacheDir, outputPath) };
  }
  const inflight = materializedCache.get(outputPath);
  if (inflight) return inflight;

  const task = (async (): Promise<MaterializedSubtitle> => {
    const partPath =
      outputPath + "." + process.pid + "." + Date.now() + "." + Math.random().toString(16).slice(2) + ".part";
    activeOutputs.add(outputPath);
    try {
      const buffer = await fsp.readFile(realPath);
      const text = decodeSubtitleBuffer(buffer);
      const srt = sanitizeExtractedSrt(subtitleToSrt(text, format));
      if (!srt.trim()) throw new Error("外挂字幕内容为空");
      await fsp.writeFile(partPath, srt, "utf8");
      await fsp.rename(partPath, outputPath).catch(async (error) => {
        if (await existingOutput(outputPath)) return;
        throw error;
      });
      markEmbeddedCacheAccessed(outputPath);
      return { srtPath: outputPath, relativePath: cacheRelative(cacheDir, outputPath) };
    } finally {
      activeOutputs.delete(outputPath);
      cleanupPart(partPath);
    }
  })();
  materializedCache.set(outputPath, task);
  try {
    return await task;
  } finally {
    materializedCache.delete(outputPath);
  }
}

/** 探测 ffprobe/ffmpeg 是否可执行；启动时记录日志，具体模式错误由投屏流程给出。 */
export async function detectEmbeddedSubtitleTools(): Promise<EmbeddedToolStatus> {
  const check = async (toolPath: string): Promise<boolean> => {
    try {
      const result = await runTool(toolPath, ["-version"], 3_000);
      return !result.timedOut && result.code === 0;
    } catch {
      return false;
    }
  };
  const [ffprobe, ffmpeg] = await Promise.all([
    check(toolPathFromEnv("FFPROBE_PATH", "ffprobe")),
    check(toolPathFromEnv("FFMPEG_PATH", "ffmpeg")),
  ]);
  return { ffprobe, ffmpeg };
}
