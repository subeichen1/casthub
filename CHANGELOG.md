# 更新日志

本项目的主要变更记录在此文件中。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.5.1] - 2026-12-07

### 安全与修复

- 修复多根目录顶层跨根搜索在 Windows 8.3 短路径临时目录下失效的问题：`searchEntries` 的根路径与目标路径统一使用 `root.realPath`，避免 `path.relative` 在长短路径混用时算出 `../../RUNNER~1/...` 逃逸导致搜索结果被丢弃（该问题曾使 v0.5.0 的 Release 流水线在 Windows runner 上失败）。

## [0.5.0] - 2026-12-07

### 新增与改进

- 支持多 `MEDIA_DIR` 根目录：新增 `server/src/media-roots.ts`（`MediaRootRegistry`）与 `~<rootId>/<relPath>` 统一虚拟路径模型；支持通过 `config.json` 的 `mediaDirs` 数组（纯路径字符串或 `{ id, name, path }` 对象）与 `MEDIA_DIRS` 环境变量（JSON 数组或平台原生 `path.delimiter` 分隔）配置最多 32 个媒体目录，确定性 `rootId` 与数组顺序解耦。
- 明确五级媒体目录配置优先级：`MEDIA_DIRS` > `MEDIA_DIR` > `config.json` `mediaDirs` > `config.json` `mediaDir` > 默认目录，单根模式保持 100% 向后兼容。
- 多根离线盘容错：配置多个根目录时，缺失或未挂载目录自动记为离线并跳过（不自动 `mkdir` 建空目录），只要至少 1 个根目录在线即可正常启动且保持虚拟路径形态稳定。
- 新增只读接口 `GET /api/media-roots` 与 Web 控制台设置页「媒体目录（只读）」面板；升级多根顶层目录浏览、面包屑友好根名映射与顶层跨根有界公平配额搜索；播放队列、字幕轨与历史记录续播全面支持跨根目录无缝联动。

### 安全与修复

- 强化多根目录路径与签名隔离：HMAC 签名自动覆盖 `~<rootId>/` 虚拟路径防止跨根篡改（返回 `401`）；外挂字幕 `trackId` 纳入虚拟路径隔离避免跨根同名 `.srt` 串轨；`resolveReal` 严格按目标单根做 `realpath` 双侧比对，拦截跨根软链 / Windows Junction 逃逸。
- 加固 `GET /api/files` 路径检查顺序为 `resolveLexical(403) → lstat(404) → resolveReal(403) → stat.isDirectory(400)`，不跟随软链探测目标，避免向外部暴露指向根外文件的软链类型。

### 文档与仓库

- 新增 25 项多根目录单元测试（`test-media-roots.mjs` 19 项 + `test-track-planner.mjs` 3 项 + `test-cast-coordinator.mjs` 3 项，`npm run test:unit` 增至 78 项）与 `npm run e2e-multi-roots` 8 场景全链路端到端测试（`e2e:all` 增至 18 套）。
- 同步更新 `README.md` 与 `PROTOCOL.md` 中的多根目录配置说明、虚拟路径协议与测试基线文档。

## [0.4.2] - 2026-12-06

### 新增与改进

- 电视助手目录支持外部自定义目录扩展（向后兼容保持 `schemaVersion: 1`）：在保留全部 4 个内置应用（`CastHub TV` / `Aerial` / `红果` / `TVBox`）的同时，外部目录源可通过 `apps.<id>.meta` 动态注册第三方应用并支持一键 ADB 安装与卸载。
- 新增 `server/src/tv-catalog-schema.ts` 纯函数校验与合并引擎，强化外部目录信任边界：禁止覆盖内置应用定义、禁止外部应用申请 `launcher`（接管桌面）权限、强制清洗非法 ID / 包名 / 危险 `homepage` 链接、限制最多 64 个外部应用与单应用 16 个变体，非 GitHub 单 APK 资产仅在唯一匹配时生效不盲猜，无 SHA-256 仍须显式确认方允许安装。
- 电视助手面板新增目录来源只读标识（默认内置目录 / 自定义目录主机与外部应用计数 / 告警数）及第三方应用标签。

### 安全与修复

- 加固目录与发布拉取的重定向防线：`tv-release-resolver.ts` 改为受控 `redirect: "manual"`（最多 5 跳），在每跳发出前校验 HTTPS 与私网/回环 SSRF 规则、跨域名自动剥离 `Authorization` 令牌并释放重定向响应体。
- 修复 `tv-desktop.ts` 传入未知非空 `appId` 时静默回落至 Aerial 的隐患，改为显式报错 `未知应用: <id>`（空 `appId` 保持默认兼容）。

### 文档与仓库

- 新增 17 项目录 Schema 单元测试（`npm run test:unit` 增至 53 项）与 `npm run e2e-tv-custom-catalog` 端到端测试（`e2e:all` 增至 17 套）。
- 同步更新 `README.md` 与 `PROTOCOL.md` 中的自定义目录 Schema、安全约束、模块结构与测试说明。

## [0.4.1] - 2026-12-06

### 修复

- 修复 `server/scripts/test-cast-coordinator.mjs` 在 Windows CI 上 `pendingSeeks` 用例失败导致 `v0.4.0` 发布中断的问题：测试播种历史记录改用 `fs.realpathSync.native`，与生产侧 `resolveWithinReal` 的 `fs.promises.realpath`（Win32 语义，会规范化盘符与目录名大小写）保持一致，避免 `C:\WINDOWS\Temp`、`RUNNER~1` 一类路径下历史记录 key 不一致而查不到续播点。

## [0.4.0] - 2026-12-06

### 新增与改进

- 播放队列与自动连播扩展至 `CastHub TV` App，不再仅限 DLNA：放开服务端队列路由与 Web 控制台队列交互，旧版电视端自动回退到 95% 进度判定并提示建议升级。
- 扩展电视端通信协议并保持 `PROTOCOL_VERSION = 1` 向后兼容：`helloAck` 新增可选 `appVersion` 与 `capabilities`，`play` 与 `status` 新增可选 `playSeq`，`status` 新增可选 `endReason`（`natural` / `manual` / `error`），精准区分自然播完与手动停止/遥控返回，避免过期事件与片尾返回误跳集。
- `CastHub TV` 的 `PlayerActivity` 新增 `singleTop` 复用、按引用安全卸载 controller 与自然播完后 3.5 秒保活过渡窗口，实现队列无缝切集不闪退回配对屏。
- 服务端新增 `QUEUE_AUTO_NEXT_DELAY_MS` 环境变量控制队列自动连播延迟（默认 1500ms，未设置时继续兼容回退读取 `DLNA_AUTO_NEXT_DELAY_MS`）。
- `scripts/install.sh` 在编译构建完成后执行 `npm prune --omit=dev`，裁剪运行期不必要的开发依赖。
- 将 `server/src/console-ws.ts`（1594 行 → 611 行）拆分为单向无环的 `console-errors.ts`、`track-planner.ts`、`cast-coordinator.ts` 与薄路由层，导出接口与行为保持不变。

### 文档与仓库

- 新增 `npm run test:unit`（36 项核心模块单测）与 `npm run e2e-app-queue`（TV App 队列与竞态端到端测试），`e2e:all` 扩展至 16 套并同步补齐 CI / Release 门禁。
- 同步更新 `README.md` 与 `PROTOCOL.md` 中的队列说明、模块结构与测试文档，补充 `v0.4.0` 新增的可选协议字段说明。

## [0.3.7] - 2026-12-06

### 新增与改进

- 媒体缓存（去字幕/音轨重封装副本）新增默认 10 GiB LRU 总容量上限、2 小时活跃访问保护与 `ffmpeg` 写入前磁盘剩余空间预检（支持 `CASTHUB_EMBEDDED_CACHE_MAX_BYTES` / `CASTHUB_EMBEDDED_CACHE_MIN_FREE_BYTES`）。
- 按设备引入投屏代际锁（`castEpoch`）与 DLNA 内部 `playSeq`，消除快速连续切换投屏、准备中途停止与续播延迟窗口的并发竞态。
- 控制台顶部重构为「投屏播放 / 电视助手 / 设置」三标签导航，电视助手改为按需懒加载，桌面更新在设置标签显示提示圆点。
- 增强 Windows 自动更新与安装脚本的自签名 Authenticode 证书指纹校验（支持 `desktop.updateSignerThumbprints` 多指纹轮换白名单与便携版当前证书指纹自钉）。
- 电视端 challenge 认证改用异步 `crypto.pbkdf2`，消除多设备重连对媒体流事件循环的阻塞。
- 桌面自动更新优先读取本地缓存目录 `catalog-cache.json` 中的动态镜像并回退内置镜像；Windows 安装脚本 `scripts/install.ps1` 新增可选 `-Mirror` 参数（仅加速 `.exe` 下载，`checksums.txt` 始终只从 GitHub 官方获取）。
- 媒体库 `/api/files` 新增有界递归关键字搜索（`?q=`）与控制台实时搜索框（支持防抖、多关键词、子目录路径展示与上限截断提示）。
- 新增官方 `Dockerfile`、`docker-compose.yml` 与 `.dockerignore`（多阶段构建、内置 `ffmpeg`、`host` 网络支持 SSDP 自动发现，面向 Linux / NAS 部署）。
- 新增音轨选择功能：`getAudioTracks` 媒体探测接口、投屏与队列的 `audioTrack` 参数，支持 APP 与 DLNA 在投屏前指定音轨。

### 修复

- 修复 `server/src/dlna.ts` 中 `ssdpSearch` 的 UDP 定时器在 socket 关闭后仍可能触发导致的崩溃隐患：保存并清理发送定时器，在绑定回调、发送函数与地址循环中增加已结束检查，并隔离 `socket.send` 的同步异常。
- 修复 DLNA 设备被清理后轮询与音量刷新仍可能访问陈旧 runtime 的问题：清理定时器后显式置空，异步 SOAP 返回后重新校验设备身份，避免写入脏状态或多余广播。
- 修复文件列表排序：使用 `zh-CN` 与 `numeric: true` 的自然排序，使「第2集」排在「第10集」前，同时保持文件夹始终排在文件前。
- 修复播放历史 `relPath` 的精确匹配与旧数据兼容（exact/string/null/undefined 三态），避免不同目录下同名文件串用播放进度。
- 修复播放标题优先使用 `selected.playback.title`，并在 idle/stop 时正确清理播放状态。
- 修复电视助手手动安装区按 `installKind === "launcher"` 显示品牌还原说明与复制命令。
- 修复投屏准备阶段缺少提示与超时清理的问题：新增 `preparingCasts` / `castPreparingHint`，超过 60 秒自动清理。
- 修复便携版更新缓存清理：启动 15 秒后清理 `.old` 备份，以及 `update-cache` 中当前版本或超过 24 小时的旧安装包与元数据，单文件异常不影响主进程。
- 修复 `scripts/install.sh` 的兜底配置写入：改用 Node `JSON.stringify` 生成配置并通过临时文件原子替换，避免路径包含引号或反斜杠时产生非法 JSON。

### 文档与仓库

- 同步 `SECURITY.md` 与 `PROTOCOL.md` 到实际实现，包括 challenge + PBKDF2 proof 电视配对、无 `Origin` 客户端的令牌校验、`5 MiB × 3` 日志轮转、桌面更新线路与缓存清理，以及完整的控制台消息与电视助手协议。
- 新增本 `CHANGELOG.md`，并在 `README.md` 的文档索引中补充 `SECURITY.md` 与 `CHANGELOG.md` 链接。
- 删除阶段性内部验收文档，清理 `docs/` 下的旧测试日志，并对保留文档中的开发机路径、主机名等隐私信息进行匿名化处理。

## [0.3.6] - 2026-12-04

### 新增与改进

- 改进投屏状态、字幕选择与设备配对恢复。
- 便携版打包复用本地 Electron 分发，CI 在需要时下载 Electron。
- CI 安装 better-sqlite3 以运行测试任务。

### 修复

- 修复 Windows 下外挂字幕路径规范化问题。
- 更新依赖以处理 npm audit 告警（tar override）。

## [0.3.5] - 2026-12-01

### 新增与改进

- 改进设备配对、DLNA 字幕处理与电视应用安装体验。

### 修复

- 更新 cross-spawn，修复 npm audit 告警。

## [0.3.4] - 2026-12-01

### 新增

- 电视助手新增官方 CastHub TV 应用（`io.casthub.tv`），支持安装与卸载。

## [0.3.3] - 2026-11-26

### 修复

- 桌面更新检查与下载跟随系统代理设置。
- 优先使用 Release API 提供的 SHA-256 digest，减少对 `checksums.txt` 的依赖。

## [0.3.2] - 2026-11-26

### 修复

- GitHub API 限流时，桌面更新检查回退到 `releases.atom` 与 `releases/latest` 重定向。

## [0.3.1] - 2026-11-26

### 新增

- 桌面更新器支持配置代理、GitHub 镜像与安全 `Range` 续传。

### 修复

- 网络设置面板移动到播放队列下方。

> 注：同日存在候选构建 tag `v0.3.1-prev`，指向正式 v0.3.1 前一次提交，仅包含更新器代理、镜像与安全 Range 续传功能。

## [0.3.0] - 2026-11-26

### 新增

- 新增静态 TV 应用目录与持久 ETag 发布解析器，并加入 `tv-catalog` 工作流。
- 电视助手安装前读取电视系统属性，自动匹配 ABI/SDK 与应用变体，并提升 APK 体积上限。
- 电视助手支持红果短剧 TV 三变体与 TVBox 六变体（共享包名安装前先卸载旧包）。
- 新增网络设置（代理、GitHub 镜像、GitHub Token、目录地址）、undici 代理、镜像故障转移与安全 `Range` 续传。

### 文档

- 补充 TV 应用目录、网络设置与安全边界文档。

## [0.2.3] - 2026-11-21

### 修复

- 修复 v0.2.2 的依赖审计问题。
- 稳定 Windows CI 上的 e2e 测试。

## [0.2.2] - 2026-11-20

### 新增

- 新增电视助手：Aerial 一键安装与官方还原。
- 显示电视上已安装的 Aerial 版本并提示更新。

## [0.2.1] - 2026-11-16

### 新增

- 内嵌字幕、播放队列与桌面自动更新。
- 投屏时刷新字幕信息。

### 修复

- 强化 DLNA、日志与字幕处理。
- 文档澄清源码构建所需的 Node.js 版本。

## [0.2.0] - 2026-11-15

### 新增

- 多格式 DLNA 外挂字幕与稳定性改进。
- DLNA RenderingControl 音量控制、字幕推送、播放历史与断点续播。
- 桌面版图标、托盘、开机自启、通知与更新检查。

### 修复

- 便携版自启路径改用 `PORTABLE_EXECUTABLE_FILE`。
- 使用 better-sqlite3 的 N-API 构建以兼容 Electron 45。

## [0.1.1] - 2026-11-15

### 安全与可靠性

- 完成 CastHub 安全与可靠性修复（控制台令牌、来源校验、路径边界等）。

### 新增与改进

- 完善一键安装部署脚本与正式项目介绍。
- 增加 AI Agent 无人值守安装说明。
- CI 支持开发者自签名发布签名。

## [0.1.0] - 2026-11-14

### 新增

- 首个公开版本：项目骨架、文件服务与 `Range` 支持、设备管理与 fake-tv/e2e 测试。
- Android TV App、控制台 UI 与中文 README。
- DLNA 设备发现与控制、`config.json` 配置、Electron 便携版。
- 仓库清理与安全审查、MIT LICENSE、GitHub Actions CI 与发布流程。

[Unreleased]: https://github.com/subeichen1/casthub/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/subeichen1/casthub/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/subeichen1/casthub/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/subeichen1/casthub/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/subeichen1/casthub/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/subeichen1/casthub/compare/v0.3.7...v0.4.0
[0.3.7]: https://github.com/subeichen1/casthub/compare/v0.3.6...v0.3.7
[0.3.6]: https://github.com/subeichen1/casthub/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/subeichen1/casthub/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/subeichen1/casthub/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/subeichen1/casthub/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/subeichen1/casthub/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/subeichen1/casthub/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/subeichen1/casthub/compare/v0.2.3...v0.3.0
[0.2.3]: https://github.com/subeichen1/casthub/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/subeichen1/casthub/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/subeichen1/casthub/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/subeichen1/casthub/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/subeichen1/casthub/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/subeichen1/casthub/releases/tag/v0.1.0
