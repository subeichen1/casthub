// TCL / 雷鸟电视「多屏互动」APK 推送。
// TCL 固件会拒绝 adb install，但系统应用 com.tcl.MultiScreenInteraction_TV 会接收手机协议并静默安装。
// 本模块只用 Node 内置模块：本地 HTTP 服务 + adb reverse 让电视通过 127.0.0.1 下载 APK，再走 TCP 6553 控制协议。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";

const DEFAULT_CONTROL_PORT = 6553;
const DEFAULT_TIMEOUT_MS = 180_000;
const HEARTBEAT_INTERVAL_MS = 5_000;

export type TclMultiscreenStage = "connecting" | "waiting_confirm" | "downloading" | "installing" | "installed";

export interface TclMultiscreenProgress {
  percent: number;
  stage: TclMultiscreenStage;
  message: string;
}

export interface TclMultiscreenOptions {
  adbPath: string;
  serial: string;
  tvIp: string;
  apkPath: string;
  packageName: string;
  appName: string;
  /** 只用于电视界面显示的版本号；真正安装的版本由 APK 自身决定。 */
  versionCode?: number;
  controlPort?: number;
  timeoutMs?: number;
  onProgress?: (progress: TclMultiscreenProgress) => void;
}

export interface TclMultiscreenResult {
  ok: boolean;
  message: string;
  details: string[];
}

interface AdbResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function resolveInvocation(toolPath: string, args: string[]): { command: string; args: string[] } {
  if (/\.(?:cjs|mjs|js)$/i.test(toolPath)) {
    return { command: process.execPath, args: [toolPath, ...args] };
  }
  return { command: toolPath, args };
}

function runAdb(adbPath: string, args: string[], timeoutMs = 20_000): Promise<AdbResult> {
  return new Promise<AdbResult>((resolve, reject) => {
    const invocation = resolveInvocation(adbPath, args);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.command, invocation.args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      reject(error);
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("adb 命令超时: " + args.join(" ")));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    });
  });
}

function staticFileServer(apkPath: string): http.Server {
  const stat = fs.statSync(apkPath);
  const fileName = path.basename(apkPath);
  return http.createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Method Not Allowed");
      return;
    }
    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    const range = request.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        if (match[1]) start = Number(match[1]);
        if (match[2]) end = Number(match[2]);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end >= stat.size || start > end) {
          response.writeHead(416, { "Content-Range": "bytes */" + stat.size });
          response.end();
          return;
        }
        status = 206;
      }
    }
    const headers: http.OutgoingHttpHeaders = {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Length": end - start + 1,
      "Content-Disposition": 'attachment; filename="' + fileName.replace(/"/g, "") + '"',
      "Accept-Ranges": "bytes",
    };
    if (status === 206) headers["Content-Range"] = "bytes " + start + "-" + end + "/" + stat.size;
    response.writeHead(status, headers);
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    const stream = fs.createReadStream(apkPath, { start, end });
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  });
}

function listenLocal(server: http.Server): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("无法获取本地 HTTP 服务端口"));
        return;
      }
      resolve(address.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

function encodeMessage(text: string): Buffer {
  const body = Buffer.from(text, "utf8");
  const header = Buffer.alloc(4);
  header.writeInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

class MessageStream {
  private buffer = Buffer.alloc(0);
  private queue: string[] = [];
  private waiters: Array<{ resolve: (value: string | null) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }> = [];
  private ended = false;
  private error: Error | null = null;

  constructor(socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => this.push(chunk));
    socket.on("error", (error) => this.finish(error));
    socket.on("close", () => this.finish(null));
  }

  private push(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readInt32BE(0);
      if (length < 0 || length > 16 * 1024 * 1024) {
        this.finish(new Error("电视返回了非法的多屏互动消息长度"));
        return;
      }
      if (this.buffer.length < 4 + length) break;
      this.queue.push(this.buffer.subarray(4, 4 + length).toString("utf8"));
      this.buffer = this.buffer.subarray(4 + length);
    }
    this.flush();
  }

  private finish(error: Error | null): void {
    if (this.ended) return;
    this.ended = true;
    this.error = error;
    this.flush();
  }

  private flush(): void {
    while (this.waiters.length > 0 && (this.queue.length > 0 || this.ended)) {
      const waiter = this.waiters.shift();
      if (!waiter) return;
      clearTimeout(waiter.timer);
      if (this.queue.length > 0) waiter.resolve(this.queue.shift() ?? null);
      else if (this.error) waiter.reject(this.error);
      else waiter.resolve(null);
    }
  }

  next(timeoutMs: number): Promise<string | null> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift() ?? null);
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve(null);
    return new Promise<string | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((item) => item.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }
}

function openSocket(host: string, port: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("连接电视多屏互动服务超时（" + host + ":" + port + "）"));
    }, 8_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.off("error", onError);
      resolve(socket);
    });
    const onError = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    socket.once("error", onError);
  });
}

function controlPortOf(options: TclMultiscreenOptions): number {
  if (options.controlPort && Number.isInteger(options.controlPort) && options.controlPort > 0) return options.controlPort;
  const envPort = Number(process.env.TCL_MULTISCREEN_PORT);
  if (Number.isInteger(envPort) && envPort > 0) return envPort;
  return DEFAULT_CONTROL_PORT;
}

/** 把 APK 通过 TCL 多屏互动推到电视安装。调用方负责在电视上确认「同意」。 */
export async function pushTclMultiscreenApk(options: TclMultiscreenOptions): Promise<TclMultiscreenResult> {
  const details: string[] = [];
  const controlPort = controlPortOf(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const report = (percent: number, stage: TclMultiscreenStage, message: string) => {
    options.onProgress?.({ percent, stage, message });
  };
  const apkStat = await fs.promises.stat(options.apkPath);
  if (!apkStat.isFile() || apkStat.size <= 0) throw new Error("APK 文件不存在或为空: " + options.apkPath);

  const server = staticFileServer(options.apkPath);
  let serverPort = 0;
  let socket: net.Socket | null = null;
  let reverseAdded = false;
  try {
    serverPort = await listenLocal(server);
    details.push("本地 APK 服务已启动: 127.0.0.1:" + serverPort);
    const reverse = await runAdb(options.adbPath, [
      "-s",
      options.serial,
      "reverse",
      "tcp:" + serverPort,
      "tcp:" + serverPort,
    ]);
    if (reverse.code !== 0) {
      throw new Error("无法建立 adb reverse，电视无法访问本机 APK: " + (reverse.stderr.trim() || reverse.stdout.trim()));
    }
    reverseAdded = true;
    details.push("已建立 adb reverse: tcp:" + serverPort + " → tcp:" + serverPort);

    const fileName = path.basename(options.apkPath);
    const url = "http://127.0.0.1:" + serverPort + "/" + encodeURIComponent(fileName);
    const pathMd5 = createHash("md5").update(url).digest("hex");
    report(5, "connecting", "正在连接电视多屏互动服务…");
    socket = await openSocket(options.tvIp, controlPort);
    socket.setNoDelay(true);
    const stream = new MessageStream(socket);
    socket.write(encodeMessage("159>>1>>0"));
    details.push("已连接多屏互动服务 " + options.tvIp + ":" + controlPort);

    // 握手回复不是必须等待；先给电视一点时间，再发安装指令。
    const handshake = await stream.next(1_200);
    if (handshake) details.push("握手: " + handshake.slice(0, 160));
    const versionCode = Number.isInteger(options.versionCode) && (options.versionCode ?? 0) > 0 ? options.versionCode : 1;
    const fields = [
      "223",
      "INSTALL",
      options.packageName,
      options.appName,
      url,
      "2",
      String(versionCode),
      String(Math.max(1, Math.round(apkStat.size / 1024 / 1024))),
      "",
      "",
      "",
      pathMd5,
    ];
    socket.write(encodeMessage(fields.join(">>")));
    details.push("已发送安装请求: " + options.packageName + "，APK " + apkStat.size + " 字节");
    report(8, "waiting_confirm", "等待电视确认安装…");

    const deadline = Date.now() + timeoutMs;
    let lastHeartbeat = Date.now();
    while (Date.now() < deadline) {
      const message = await stream.next(1_000);
      if (message === null) {
        if (Date.now() - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
          socket.write(encodeMessage("150>>"));
          lastHeartbeat = Date.now();
        }
        continue;
      }
      const parts = message.split(">>");
      if (parts[0] !== "223" || parts[2] !== options.packageName) {
        details.push("忽略消息: " + message.slice(0, 160));
        continue;
      }
      if (parts[1] === "INSTALL") {
        const status = parts[4] ?? "";
        if (status === "confirm_pending") {
          details.push("电视已弹出安装确认，等待遥控器选择「同意」");
          report(10, "waiting_confirm", "请在电视上选择「同意」");
        } else if (status === "denied") {
          return { ok: false, message: "电视上拒绝了多屏互动安装", details };
        } else if (status === "installing") {
          details.push("电视正在安装 APK（INSTALL 状态）");
          report(50, "installing", "电视正在安装…");
        } else if (status === "installed" || status === "success" || status === "complete") {
          details.push("电视报告安装完成（INSTALL 状态）");
          report(100, "installed", "安装完成");
          return { ok: true, message: options.appName + " 已通过多屏互动安装完成", details };
        } else if (/fail|reject|error/i.test(status)) {
          return { ok: false, message: "电视报告多屏互动安装失败" + (status ? "（" + status + "）" : ""), details };
        }
      } else if (parts[1] === "PROGRESS") {
        const stage = parts[4] ?? "";
        const percent = Number(parts[5] ?? 0);
        if (stage === "1") {
          const value = 10 + Math.max(0, Math.min(40, Math.round((Number.isFinite(percent) ? percent : 0) * 0.4)));
          report(value, "downloading", "电视正在下载 APK " + (Number.isFinite(percent) ? percent : 0) + "%");
          details.push("电视下载进度: " + (Number.isFinite(percent) ? percent : 0) + "%");
        } else if (stage === "3") {
          report(55, "installing", "电视正在安装…");
          details.push("电视正在安装 APK");
        } else if (stage === "5") {
          report(100, "installed", "安装完成");
          details.push("电视报告安装完成");
          return { ok: true, message: options.appName + " 已通过多屏互动安装完成", details };
        } else if (stage === "2") {
          return { ok: false, message: "电视下载或安装 APK 失败", details };
        } else if (stage === "4") {
          details.push("电视系统校验拒绝安装（PROGRESS 阶段 4）");
          return {
            ok: false,
            message: "电视系统校验拒绝安装，请在电视上允许「未知来源安装」或改用 U 盘安装",
            details
          };
        }
      }
    }
    return { ok: false, message: "等待电视安装结果超时（" + Math.round(timeoutMs / 1000) + " 秒）", details };
  } finally {
    if (socket) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    if (reverseAdded) {
      try {
        await runAdb(options.adbPath, ["-s", options.serial, "reverse", "--remove", "tcp:" + serverPort], 8_000);
      } catch {
        // ignore
      }
    }
    await closeServer(server);
  }
}
