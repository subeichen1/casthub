# CastHub WS 协议规范

本文件是实现的唯一依据。两条 WS 通道相互独立，不合并。

## 通道 A：中枢 ↔ 电视（电视端为 WS 服务端，端口 9417，中枢为客户端）

连接建立后，电视端先发送 `challenge`（`{type: "challenge", nonce}`；`nonce` 为 16 字节 `SecureRandom` 的 Base64 URL 安全编码、无填充）；中枢在 `hello` 中回传 `challenge` 与 `proof`（`proof = base64url(PBKDF2-HMAC-SHA1(配对码, nonce + ":" + clientId + ":" + version, 100000 次, 256 bit))`）。旧版电视兼容：连接建立后 1000ms 内未收到 `challenge` 时，中枢发送明文 `{token, clientId, version}` hello。proof/token 错误时电视端以 close code 4001 断开。协议版本为 `1`，中枢 `hello` 携带 `version: 1`，电视端 `helloAck` 必须回传 `version`；中枢或电视端发现版本不兼容时以 close code 4004 断开。单条消息超过 64 KiB 时电视端以 close code 4002 断开；同一 IP 在 60 秒内认证失败 10 次后以 close code 4003 断开。

| 方向 | type | 载荷 |
|---|---|---|
| 电视→中枢 | challenge | {nonce}（电视端建连后立即发送；16 字节 SecureRandom，Base64 URL 安全编码且无填充） |
| 中枢→电视 | hello | {version: 1, clientId, challenge, proof}（challenge 握手；proof = base64url(PBKDF2-HMAC-SHA1(配对码, nonce + ":" + clientId + ":" + version, 100000 次, 256 bit))；旧版兼容 {token, clientId, version: 1}，仅在连接后 1000ms 未收到 challenge 时使用；proof/token 错误则电视以 close code 4001 断开） |
| 电视→中枢 | helloAck | {ok, deviceName, version: 1, appVersion?, capabilities?}（`appVersion` 为电视端版本号字符串，最长 64 字符，可省略；`capabilities` 为能力标识字符串数组，如 `["playSeq", "endReason"]`，单串 ≤32 字符、最多 16 项，可省略；中枢据此判断是否启用精准连播，缺省按旧版设备降级处理） |
| 中枢→电视 | play | {url, title, mimeType, subtitle?, audio?, playSeq?}（subtitle 为 {source: "off"\|"external"\|"embedded", url?, mimeType?, language?, title?, codec?, streamIndex?}；source=external 时 url 必须为 http/https 且 mimeType 必填；source=embedded 时 streamIndex 为 ffprobe 流索引，电视端优先按标题/语言/编码匹配媒体轨道。audio 为 {source: "embedded", streamIndex, audioIndex, language?, title?, codec?}，streamIndex 为 ffprobe 流索引，audioIndex 为音频流顺序（0 开始），电视端用 ExoPlayer 音轨 TrackSelectionOverride 选中该轨；`playSeq` 为中枢侧按设备单调递增的播放序号，从 1 开始，可选下发，旧版电视忽略该字段） |
| 中枢→电视 | pause / resume / stop | {} |
| 中枢→电视 | seek | {positionMs} |
| 中枢→电视 | getStatus | {} |
| 电视→中枢 | status | {state: idle\|buffering\|playing\|paused\|error, positionMs, durationMs, playSeq?, endReason?}（播放中每 1s 推送，状态变化立即推送；`playSeq` 回带当前播放序号，中枢丢弃序号不匹配的过期消息；`endReason` 仅在与 `play` 的 `playSeq` 对应的结束事件上出现，取值为 `natural`\|`manual`\|`error`，分别表示自然播完、用户手动停止/遥控返回、播放错误；缺省表示旧版电视，中枢回退到 95% 进度启发式判定） |
| 电视→中枢 | error | {code, message} |

## 通道 B：控制台 ↔ 中枢（9420，路径 /console）

连接必须携带控制台令牌（`?token=` 或 `x-casthub-token` 头）；浏览器发起时还必须满足同源 `Origin` 校验，跨源 `Origin` 以 close code 1008 断开；不带 `Origin` 的非浏览器客户端可连接，但仍必须通过令牌校验。单条消息上限 64 KiB，每连接 10 秒最多 120 条消息，全局最多 32 个控制台连接。

| 方向 | type | 载荷 |
|---|---|---|
| 控制台→中枢 | addDevice | {address, token} |
| 控制台→中枢 | updateDeviceToken | {id, token}（只更新已配对设备的配对码并用新码重连；设备 id、播放历史和队列保留） |
| 控制台→中枢 | removeDevice | {id} |
| 控制台→中枢 | cast | {deviceId, path, resume?, subtitles?, subtitleMode?, subtitleTrack?, audioTrack?}（resume 默认 true；subtitleMode 为 auto\|server\|off，缺省 auto；subtitleTrack 为字幕轨 ID：embedded:<内嵌流索引> 或 external:<base64url(相对路径)>，auto/省略表示自动，旧数字值按 embedded:<值> 兼容；audioTrack 为音轨 ID：embedded:<内嵌音轨流索引>，auto/省略表示自动；APP 与 DLNA 均支持音轨与字幕选择） |
| 控制台→中枢 | getSubtitles | {path}（探测该视频的内嵌与外挂字幕轨，返回 subtitles 消息；路径必须位于媒体库内且为视频） |
| 控制台→中枢 | getAudioTracks | {path}（探测该视频的内嵌音轨，返回 audioTracks 消息；路径必须位于媒体库内且为视频） |
| 控制台→中枢 | control | {deviceId, action: pause\|resume\|stop\|seek\|volume, positionMs?, value?}（volume 时 value 为 0-100 整数） |
| 控制台→中枢 | refreshDevices | {}（立即重扫 DLNA 设备并广播最新 devices） |
| 控制台→中枢 | reconnectDevice | {id}（对已配对但离线的 casthub 设备立即重连；不存在或已在线返回 error，成功后广播 devices） |
| 控制台→中枢 | getHistory | {} |
| 控制台→中枢 | deleteHistory | {path} |
| 控制台→中枢 | clearHistory | {} |
| 控制台→中枢 | getNetworkSettings | {}（读取网络设置，响应 networkSettings） |
| 控制台→中枢 | saveNetworkSettings | {proxy?, githubMirror?, githubToken?, catalogUrl?, clearGithubToken?}（保存后响应 networkSettings；githubToken 只写不读，clearGithubToken=true 清除已保存 Token） |
| 控制台→中枢 | queueAdd | {deviceId, path, subtitleMode?, subtitleTrack?, audioTrack?}（DLNA 与 CastHub TV App 通用；队列为空时首项立即开始播放，否则追加到队尾；subtitleMode 为 auto\|server\|off，subtitleTrack/audioTrack 与 cast 相同，自动连播沿用） |
| 控制台→中枢 | queuePlay | {deviceId}（开始或继续该设备队列；空队列返回 error） |
| 控制台→中枢 | queueRemove | {deviceId, index}（当前播放项返回 error，需先停止） |
| 控制台→中枢 | queueClear | {deviceId}（正在播放时先停止，再清空队列） |
| 控制台→中枢 | getDesktopInfo | {deviceId?, force?, appId?, variantId?}（电视助手：adb 状态、应用目录、所选应用最新版本、可选电视列表；deviceId 指定时额外读取该电视已装版本，force=true 绕过 10 分钟发布缓存；appId 缺省 aerial，variantId 缺省为该应用的默认变体） |
| 控制台→中枢 | installDesktop | {deviceId, apkUrl?, appId?, variantId?, allowUnverified?, installMethod?: "adb"\|"multiscreen"}（在目标电视上安装所选应用：aerial 会接管 Home 并执行官方可选步骤，其他应用只做普通应用安装；apkUrl 仅 https，缺省用该应用发布目录/GitHub 最新正式版；allowUnverified=true 允许无 SHA-256 的安装包继续，installMethod=multiscreen 使用 TCL 多屏互动推送，缺省 adb） |
| 控制台→中枢 | uninstallDesktop | {deviceId, appId?, variantId?}（卸载所选应用：aerial 执行通用还原步骤，普通应用只 force-stop + uninstall） |
| 中枢→控制台 | devices | {list: [{id, address, online, type: "casthub"\|"dlna", deviceName, pairingInvalid?, volume?, playback?}]}（DLNA 音量 0-100；null/缺省表示不支持；playback 非 null 表示该设备正在投屏，结构 {title, state}，与 online 独立，可组合为“投屏中设备离线”；pairingInvalid=true 表示该电视当前配对码无效（如 close 4001 或 helloAck 拒绝），需通过 `updateDeviceToken` 更新配对码（会自动用新码重连）） |
| 中枢→控制台 | devicesRefreshed | {reconnecting}（refreshDevices 的响应；reconnecting 为本次触发重连的离线 casthub 设备数量） |
| 中枢→控制台 | networkSettings | {settings: {proxy, githubMirror, catalogUrl, hasGithubToken, overrides: {proxy, githubMirror, githubToken, catalogUrl}}, saved?}（getNetworkSettings 响应含 settings；saveNetworkSettings 响应额外带 saved: true） |
| 中枢→控制台 | subtitles | {path, list: {tracks: [{id, source, kind, streamIndex?, label, language, title, codec, isDefault, isForced, supports: {app, dlna}, reason?}], autoTrackId, tools: {ffprobe, ffmpeg}, warning?}}（getSubtitles 的响应；id 形如 embedded:<streamIndex> / external:<base64url>） |
| 中枢→控制台 | audioTracks | {path, list: {tracks: [{id, source, streamIndex, audioIndex, label, language, title, codec, channels, channelLayout, sampleRate, bitrate, isDefault, supports: {app, dlna}, reason?, appReason?, dlnaReason?}], autoTrackId, tools: {ffprobe, ffmpeg}, warning?}}（getAudioTracks 的响应；id 形如 embedded:<streamIndex>；APP 恒支持，DLNA 需 ffmpeg/ffprobe） |
| 中枢→控制台 | tvStatus | {deviceId, state, positionMs, durationMs, volume?}（历史由中枢内部消费） |
| 中枢→控制台 | history | {list: [{path, name, relPath, positionMs, durationMs, updatedAt, playCount, lastDeviceId}]}（updatedAt 倒序，最多 200 条；relPath 为相对媒体库路径（/ 分隔），文件不在当前媒体库下时为 null，path 仍为绝对路径主键） |
| 中枢→控制台 | queue | {deviceId, queue: {items: [{path, name, subtitleMode?, subtitleTrack?, audioTrack?}], currentIndex, state: "idle"\|"playing"\|"switching"\|"paused"\|"completed", playing, error?}}（连接建立时下发已有队列，变化时广播；currentIndex 未开始为 -1；subtitleMode/subtitleTrack/audioTrack 为入队时选择的音轨和字幕，自动连播沿用） |
| 中枢→控制台 | desktopInfo | {adb: {available, path, version, source: "env"\|"local"\|"path"\|"missing", hint}, release: {appId, variantId, packageName, tag, version, apkName, apkUrl, sizeBytes, sha256, publishedAt, channel: "github"\|"mirror"\|"custom"} \| null, releaseError, targets: [{deviceId, name, address, ip, kind}], apps: [{id, name, vendor, description, homepage, installKind: "launcher"\|"app", defaultVariant, notice, sharedPackage, variants: [{id, name, description, packageName, minSdk, maxSdk?, abis, autoPriority}]}], activeAppId, appName, variantId, variantName, installKind, cacheDir, busy, packageName, platformToolsUrl, deviceProfile: {brand, manufacturer, model, device, sdkInt, abis} \| null, variantSource: "manual"\|"auto"\|"fallback", variantReason, installGuide: {brandId, brand, method: "usb"\|"settings"\|"unsupported", title, summary, steps, notes, fallback?: {method: "multiscreen", label, description}} \| null, brandTip: string \| null, installed?: {deviceId, appId, variantId, packageName, installed, version, updateAvailable, error}}（packageName 为当前所选变体的包名，兼容旧字段；installGuide/brandTip 为品牌安装指引） |
| 中枢→控制台 | desktopProgress | {action: "install"\|"uninstall", percent}（安装阶段下载 APK 时上报 0-100） |
| 中枢→控制台 | desktopResult | {action: "install"\|"uninstall", ok, message, steps: [{key, title, command, ok, required, output}], verification: {homeLauncher, accessibility, focus, detail} \| null, release, appId, variantId, packageName, variantSource: "manual"\|"auto"\|"fallback", variantReason, deviceProfile: {brand, manufacturer, model, device, sdkInt, abis} \| null, installGuide?: {brandId, brand, method: "usb"\|"settings"\|"unsupported", title, summary, steps, notes, fallback?} \| null, brandTip?: string \| null} |
| 中枢→控制台 | error | {message} |

## 播放历史与断点续播（协议增量）

- 历史按文件绝对路径（`path.resolve` 后）为主键，字段为 `path`、`name`、`relPath`（相对媒体库路径，不在媒体库下时为 `null`）、`positionMs`、`durationMs`、`updatedAt`、`playCount`、`lastDeviceId`。
- 中枢在 `tvStatus` 统一出口记录播放位置：播放中距上次落盘不少于 5s 才写；状态变为 `paused`/`idle`/`error` 时立即落盘；位置达到时长 95% 视为看完（位置清零、`playCount + 1`、保留历史行）；位置小于 5s 不记录；`durationMs = 0` 不判看完。
- 续播规则：`cast` 的 `resume` 缺省为 true；若存在有效历史位置（`5s ≤ positionMs < 95% × durationMs`），播放开始后定位到该位置。`resume=false` 从头播放。casthub 设备在收到 `playing` 后发送既有 `seek`；DLNA 设备在 `Play` 后等待 1s（500ms × 2）再发 `Seek`。收到该文件的 `error` 消息时清除其历史位置。
- `getHistory` 返回最新列表；`deleteHistory`/`clearHistory` 执行后广播最新 `history`。

## DLNA 兼容模式（降级，协议增量）

- 设备类型：`devices.list[].type` 为 `"casthub"`（电视 App）或 `"dlna"`（自动发现的 UPnP MediaRenderer）；`deviceName` 分别取 `helloAck.deviceName` 与 `device.xml` 的 `friendlyName`。
- 发现：中枢作为 UPnP 控制点，用 SSDP M-SEARCH（ST=`urn:schemas-upnp-org:device:MediaRenderer:1` 与 `ssdp:all`）发现设备，每 60s 重扫；控制台发送 `refreshDevices` 立即重扫。
- 设备身份：`device.xml` 的 `UDN` 即设备 id。`addDevice` / `removeDevice` 仅适用于 `casthub` 类型；对 `dlna` 设备返回 `error {message: "DLNA 设备为自动发现，不支持手动增删"}`。
- 投屏：`cast` 到 `dlna` 设备时，中枢调用 `SetAVTransportURI` → 500ms → `Play`；正在播放时先 `Stop`。若 `resume=true` 且存在有效历史位置，在 `Play` 后再等待 1s（500ms × 2）并发送 `Seek`。`control` 的 pause/resume/stop/seek 分别映射为 `Pause`/`Play`/`Stop`/`Seek`（Seek 的 Target 为 `H:MM:SS` 字符串）。
- 状态：中枢每 1s 轮询 `GetTransportInfo` + `GetPositionInfo`，翻译成既有 `tvStatus` 消息。映射：`STOPPED`/`NO_MEDIA_PRESENT`→`idle`、`TRANSITIONING`→`buffering`、`PLAYING`→`playing`、`PAUSED_PLAYBACK`→`paused`。
- 音量：从 `device.xml` 的 `RenderingControl:1` 服务解析独立 `controlURL`，发现设备后立即 `GetVolume` 一次，之后每 2s 轮询一次；`control` 的 `volume` 映射为 `SetVolume`（`Channel=Master`，`DesiredVolume` 为 0-100 整数）。`devices.list[].volume` 与 `tvStatus.volume` 为 `number | null`；`null` 表示该电视不支持 RenderingControl 或音量语义特殊。SetVolume 单次失败只回 `error`，不判设备离线。
- 字幕：`cast` 的 `subtitleMode` 缺省为 `auto`（旧 `subtitles` 布尔值兼容：false→off、true/缺省→auto）。`auto` 优先让电视读取内嵌字幕：探测到可自动使用的文本内嵌轨时媒体 URL 带 `subtitles=0` 且不发送外挂 URL；只有图片轨（PGS/VobSub 等）时回退外挂文本字幕；无内嵌轨时扫描外挂字幕。外挂回退时媒体 URL 保持原样（不附加 `subtitles=0`），因为 Samsung 等电视要靠 `/media` HEAD 的 `CaptionInfo.sec` 响应头发现外挂字幕；`subtitles=0` 会同时禁用 DIDL 与响应头。`server` 由中枢用 ffprobe 选择一条文本内嵌轨，ffmpeg 抽取 UTF-8 SRT 并生成去字幕副本，媒体 URL 指向副本、字幕 URL 指向 SRT；无文本轨而只有图片轨时明确报错不投屏；无内嵌轨时回退外挂（媒体 URL 保持原样）。`off` 不发送任何字幕且媒体 URL 带 `subtitles=0`。任何模式单次播放最多选择一条字幕路径；外挂回退是否同时显示内嵌图片轨由电视决定。外挂字幕扫描视频同目录及 `Subs/`、`subtitles/`、`sub/` 一级子目录中的 `.srt`/`.vtt`/`.ass`/`.ssa`/`.smi`/`.sub`，按精确同名 > 同名子目录 > 语言偏好 > 格式顺序 > 路径字典序选出一条。DIDL-Lite 按设备的 `subtitleProfile` 输出：Samsung 仅一个 `sec:CaptionInfoEx`（`sec:type="srt"`）；Panasonic 仅在视频 `<res>` 上加 `pv:subtitleFileUri` 与 `pv:subtitleFileType="SRT"`；LG/Generic 仅一个 `protocolInfo="http-get:*:text/srt:*"` 的额外 `<res>`；Sony 不输出任何字幕标记。`/media` 的 GET/HEAD 仅在请求带 `getCaptionInfo.sec` 头（不限大小写）时返回 `CaptionInfo.sec: <完整URL>`，`subtitles=0` 时 DIDL 与响应头均不出现字幕。外挂字幕 URL 指向 `/api/subtitle`，服务端解码并统一转 UTF-8 srt 后以 `application/x-subrip; charset=utf-8` 下发。
- 字幕扫描与 profile 判定：语言后缀 allowlist 包括 `zh`、`zh-CN`、`zh-Hans`、`zh-Hant`、`chs`、`cht`、`chi`、`en`、`eng`、`ja`、`jpn`、`ko`、`kor` 等，支持 `forced`/`sdh` 等修饰词；`subtitleProfile` 在 manufacturer 非空时按 manufacturer 匹配 `samsung` / `panasonic|matsushita` / `lg|webos` / `sony`，否则为 `generic`，manufacturer 为空时才依次回退 modelName、modelNumber、friendlyName（均 trim + 小写）。
- 投屏前指定字幕轨（新增）：控制台通过 `getSubtitles` 获取视频的内嵌/外挂字幕轨列表（`tracks[]` 含来源、语言、标题、编码、默认/强制标记及 `supports.app`/`supports.dlna`），用户选择后 `cast` 传 `subtitleTrack`。APP 的内嵌轨由电视端 ExoPlayer 原生渲染，只支持文本字幕（ASS/SSA/SRT/WebVTT/TTML/mov_text）；PGS/DVB/VobSub 等图片字幕在 Media3 1.3.1 无解码器，服务端标记为 APP 不可选，显式选择会报错。外挂轨由中枢通过签名 `/api/subtitle` 提供并统一为 `application/x-subrip`；`subtitleMode=off` 时下发 `subtitle.source=off` 禁用文本轨。DLNA 的内嵌文本轨由中枢 ffprobe/ffmpeg 抽取 SRT 并生成去字幕副本播放，内嵌图片轨（PGS/VobSub 等）不可选；外挂轨走签名 `/api/subtitle`。字幕选择只在投屏开始时生效，播放中不切换。
- 投屏前指定音轨（新增）：控制台通过 `getAudioTracks` 获取视频的内嵌音轨列表（`tracks[]` 含语言、标题、编码、声道及 `supports.app`/`supports.dlna`），用户选择后 `cast`/`queueAdd` 传 `audioTrack`（`embedded:<streamIndex>`，auto/省略为自动）。APP 端中枢在 `play` 消息中下发 `audio`，电视端 ExoPlayer 用 `C.TRACK_TYPE_AUDIO` 的 `TrackSelectionOverride` 原生切换（同时下发 `audioIndex` 作为音频流顺序，避免容器 track id 与 ffprobe 序号不一致时选错）；DLNA 端中枢用 `ffmpeg -map 0:v:0 -map 0:<streamIndex> -c copy` 生成锁定音轨缓存副本（有字幕选择时同时生成去字幕副本并抽 SRT，字幕处理失败时回退为保留内嵌字幕的锁定音轨副本）。音轨选择只在投屏开始时生效，播放中不切换；DLNA 需要 ffmpeg/ffprobe，缺失时该选项不可用。
- 测试降级：环境变量 `DLNA_SEED`（逗号分隔的 `device.xml` URL）可跳过 SSDP 直接注入设备，用于 AP 隔离网络或沙箱多播不可达场景。

## 播放队列（DLNA 与 CastHub TV 通用，协议增量）

- 队列按设备保存在中枢进程内存中，不持久化；控制台连接建立时，中枢会为每个已有队列发送一条 `queue` 快照。队列项保存媒体库相对路径 `path`、显示名 `name` 以及入队时选择的 `audioTrack`/`subtitleMode`/`subtitleTrack`（可选，自动连播沿用同一音轨与字幕设置），每次真正播放该项时才生成签名媒体 URL。
- 队列为空时第一次 `queueAdd` 会把该项作为第 1 项并立即开始播放；队列已有内容时只追加到队尾，不打断当前项。普通 `cast`（单文件投屏/从头）会先清空该设备的队列，再按原投屏流程播放。
- `queue.state` 为 `idle`（空队列）、`playing`、`switching`（正在投下一项）、`paused`（手动停止或播放失败，保留队列）或 `completed`（最后一项自然结束，不循环）。`currentIndex` 未开始时为 -1。
- 自动连播由服务器执行，不依赖控制台页面。自然结束的判定分两条路径：CastHub TV App 通过 `status.endReason = "natural"` 精确上报（配合 `playSeq` 丢弃过期事件）；DLNA 与未上报 `endReason` 的旧版 App 仍回退到「播放器由 `playing` 转为 `idle`，且位置达到时长的 95%」的启发式判定。判定为自然结束后等待 `QUEUE_AUTO_NEXT_DELAY_MS`（默认 1500ms，须为正整数，非法值按默认处理；未设置时回退读取旧变量 `DLNA_AUTO_NEXT_DELAY_MS`）自动播放下一项；最后一项结束后停在最后一项并置为 `completed`，不重复投最后一项。切集期间通过 `switching` 锁和播放令牌忽略旧视频的 STOPPED 轮询，避免连跳；自动下一项失败会置为 `paused` 并广播错误，连续失败 2 次停止自动尝试。
- 手动停止（控制台 `control` 的 `stop`，或电视端上报 `status.endReason = "manual"`，例如遥控返回键）只停止当前播放并保留队列为 `paused`，不会触发自动下一项；即使在片尾 95% 之后或切集倒计时期间发生，也一律按手动处理。之后的 `queuePlay` 从当前项从头播放。`queueRemove` 不允许移除当前播放项；`queueClear` 会先停止当前播放再清空。
- 队列内的每一项仍独立走现有音轨/字幕准备流程（DLNA 为 ffmpeg 副本，APP 为 ExoPlayer 轨道覆盖），任何时刻最多只输出一条字幕。
- 兼容性：`PROTOCOL_VERSION` 保持 `1`。新增字段全部可选——旧版电视忽略 `play.playSeq`、不回传 `playSeq`/`endReason`，中枢自动回退 95% 启发式；旧版中枢不认识 `helloAck.capabilities` 时忽略该字段，控制台在设备缺少 `endReason` 能力时会提示「电视端版本较旧，建议更新以获得无缝连播」，但不禁用队列按钮。

## 电视助手（应用目录，协议增量）

- 应用目录至少包含四项内置应用，由服务端常量维护（`source: "builtin"`，不来自网络）：`casthub`（CastHub TV，`installKind: "app"`，单变体 `standard` → `io.casthub.tv`，minSdk 23）、`aerial`（Aerial 极简桌面，`installKind: "launcher"`，单变体 `standard` → `app.orchard.tv`）、`hongguo`（红果短剧 TV，`installKind: "app"`，三变体 `standard` → `rocks.aston.hongguotv`、`mpv` → `rocks.aston.hongguotv.mpv`、`android5` → `rocks.aston.hongguotv.android5test`）与 `tvbox`（TVBox，`installKind: "app"`，六变体 `java`/`java32`/`java64`/`python`/`python32`/`python64`，包名**全部**为 `com.github.tvbox.osc.jun`）。`apps[]` 每项带 `sharedPackage`：多变体共用同一包名时为 true（仅 TVBox），控制台据此提示「只能装一个，换版本需先卸载」。请求里的 `appId` 缺省（或为空串）为 `aerial`，`variantId` 缺省为该应用的 `defaultVariant`；显式传入不存在的非空 `appId` 会直接返回错误 `未知应用: <id>`（不再静默回落 Aerial），未知 `variantId` 仍回退默认变体。`installKind` 决定安装/卸载走哪套 adb 步骤与验收。
- 目标电视只能来自现有设备列表（`devices`），中枢从设备地址解析 IP（casthub 为 `ws://ip:9417`，DLNA 为 LOCATION URL），串口统一为 `<ip>:5555`；不新增手工 IP 输入。
- `getDesktopInfo` 每次实时探测 adb（顺序：`CASTHUB_ADB_PATH`/`ADB_PATH` → `%LOCALAPPDATA%\CastHub\platform-tools` → `PATH`）并查询所选应用所选变体的最新正式版：优先读取静态目录（`network.catalogUrl` 或内置默认 `tv-catalog.json`，目录缓存 30 分钟；发布信息另缓存 10 分钟，按 `appId:variantId` 分槽），静态目录失败时回退 GitHub Releases API（最近 15 条 Release 按 `releaseTagPattern` 过滤）；Aerial 最后回退官网镜像直链（`sha256` 为 null、`channel` 为 "mirror"），红果、TVBox 与 casthub 无官网镜像，失败只写 `releaseError`。请求受 `network.proxy` / `network.githubMirror` / GitHub Token 配置影响；`busy` 为 true 时拒绝新的安装/卸载请求。
- 变体自动匹配（协议增量）：`getDesktopInfo` / `installDesktop` 的 `variantId` 可传 `"auto"`（控制台多变体应用的默认值），此时中枢先 `adb connect` 再 `adb -s <serial> shell getprop` 读 `ro.build.version.sdk`、`ro.product.cpu.abilist`（退回 `ro.product.cpu.abi`）、`ro.product.model`、`ro.product.manufacturer`，按变体的 `minSdk`/`maxSdk`/`abis` 过滤后选一个：排序为 `autoPriority` 降序 → 主 ABI 贴合度（无 ABI 限定最宽松，其次 indexOf 位置）→ 默认变体优先 → 目录顺序。响应新增 `deviceProfile: {brand, manufacturer, model, device, sdkInt, abis} | null`、`variantSource: "manual" | "auto" | "fallback"`、`variantReason`（中文说明，如 `Android API 22 · armeabi-v7a · Old TV 1080P → Android 5 兼容版`）；`apps[].variants[]` 每项带 `minSdk`、`maxSdk`、`abis`、`autoPriority`。显式传具体 `variantId` 时记为 `manual` 且不探测（`deviceProfile` 为 null）；探测不到属性（无输出/异常）时记为 `fallback` 并用默认变体，安装流程不因探测失败中断。`installDesktop` 的 `variantId: "auto"` 会在下载前重新探测一次，保证按电视真实属性取资产。
- 品牌安装指引：`getDesktopInfo` / `desktopResult` 的 `installGuide` 与 `brandTip` 由 `tv-install-policy.ts` 生成；TCL / 雷鸟固件拒绝 `adb install` 时返回 U 盘安装步骤（`method: "usb"`），控制台可改用 `installMethod: "multiscreen"` 兜底；创维、小米、海信、OPPO、三星、LG、华为等返回品牌注意事项（`brandTip`），不阻断 ADB。
- 资产名按变体模板解析：casthub 固定 `CastHub-TV.apk`；Aerial 固定 `aerial-standard.apk`；红果为 `hongguo-tv-<version>.apk`、`hongguo-tv-mpv-<version>.apk`、`hongguo-tv-android5-<version>.apk`；TVBox 为 `TVBox_q215613905_<version>-java.apk` 及 `-java32`/`-java64`/`-python`/`-python32`/`-python64`（`version` 为构建时间戳，如 `20261111-1518`）。`version` 取 tag 去掉前缀 `v`。只接受精确资产名（无版本号时退化为 `前缀 + .apk`），`digest` 形如 `sha256:<64 hex>` 时作为 `sha256`，下载地址必须是 https。
- 发布信息可用环境变量注入以跳过网络目录/GitHub：每个应用支持 `<APPID>_RELEASE_JSON`（`CASTHUB_RELEASE_JSON` / `AERIAL_RELEASE_JSON` / `HONGGUO_RELEASE_JSON` / `TVBOX_RELEASE_JSON`）指向本地 JSON 文件（允许 UTF-8 BOM），字段 `{apkUrl, tag?, apkName?, sizeBytes?, sha256?, publishedAt?, variant?}`；红果与 TVBox 的 `variant` 存在时只对该变体生效，不匹配则报错，不会串用别的变体的安装包。
- `installDesktop` 公共流程：解析版本 → 下载 APK 到 `data/cache/tv-desktop`（仅 https 或本机 `file://`，默认上限 200 MiB，应用可用 `maxApkBytes` 覆盖；发布页提供 `sha256` 时强校验，未提供时必须显式 `allowUnverified=true`；写 `.part` 后原子重命名，缓存名 `aerial-<tag>-<urlHash16>.apk` 或 `<appId>-<variantId>-<tag>-<urlHash16>.apk`）→ `adb connect <ip>:5555` → `get-state` → `install -r`（三条必需）。任何必需步骤失败立即中止并返回已执行步骤明细。
- TCL 多屏互动推送（`tcl-multiscreen.ts`）：`installMethod: "multiscreen"` 仅适用于 TCL / 雷鸟；默认连接电视 TCP 6553（环境变量 `TCL_MULTISCREEN_PORT` 可覆盖），先启动本地静态文件服务并通过 `adb reverse tcp:<port> tcp:<port>` 让电视访问 `http://127.0.0.1:<port>/<文件名>`；握手发送 `159>>1>>0`，约 1.2s 后发送 `223>>INSTALL>>packageName>>appName>>url>>2>>versionCode>>sizeMB>>>>>>md5(url)`，安装期间每 5s 发送 `150>>` 心跳，电视以 `223>>...` 回报 connecting / waiting_confirm / downloading / installing / installed 阶段，整体超时 180s。
- `installKind: "launcher"`（Aerial）在三条必需步骤后追加官方可选步骤（`pm grant`、`appops`、`cmd notification allow_listener`、`am start`、`cmd package compile`），验收三条：默认 HOME（`cmd package resolve-activity -a android.intent.action.MAIN -c android.intent.category.HOME`）、无障碍服务包含 `app.orchard.tv/.guard.HomeGuardService`、`dumpsys window` 的 `mCurrentFocus` 属于 Aerial。未接管默认桌面时 `ok` 仍为 true，但 `message` 提示手动设置默认桌面。
- `installKind: "app"`（casthub、红果、TVBox）只有两条可选步骤：`am start -n <activity>` 与 `cmd package compile -m speed -f <packageName>`；不申请桌面角色、不写无障碍、不设置 appops。验收两条：`pm list packages <packageName>` 里出现该包（按行精确匹配，避免 `rocks.aston.hongguotv` 误匹配 `.mpv` 变体），`dumpsys window` 的 `mCurrentFocus` 属于该包；`verification.accessibility` 恒为 false（该应用不涉及无障碍）。共用包名的应用（`sharedPackage: true`，即 TVBox）会在 `connect`/`get-state` 之后多插一条可选步骤 `uninstall-old`（`adb -s <serial> uninstall <packageName>`），失败不中断，避免旧包签名冲突导致 `install -r` 失败。
- `uninstallDesktop`：`launcher` 执行最小还原（`am broadcast` 关闭 keep_adb、`cmd notification disallow_listener`、`pm revoke`、6 条 `appops set … default`、`am force-stop`、从 `enabled_accessibility_services` 剔除 Aerial、`cmd role remove-role-holder --user 0 android.app.role.HOME app.orchard.tv`，最后 `uninstall`）；`app` 只做 `am force-stop` + `uninstall`。海信/TCL/小米等品牌定制项不在通用还原范围内，控制台给出官方 `restore.sh` 命令供手动执行。
- 已装版本：`getDesktopInfo` 带 `deviceId` 时，中枢会 `adb connect` 后执行 `adb -s <ip>:5555 shell dumpsys package <packageName>`，解析 `versionName`，在响应里附 `installed: {deviceId, appId, variantId, packageName, installed, version, updateAvailable, error}`。`updateAvailable` 仅在「发布页为 GitHub 渠道（有版本号）且逐段数字比较高于已装版本」时为 true；版本号按 `[.-]` 切分后逐段比较，因此 `0.2.182` 与 TVBox 的 `20261111-1518` 都可比；镜像渠道或版本号不可解析时不提示更新。查询失败只写入 `error`，不影响面板其余信息，也不影响安装。不带 `deviceId` 时不做这次 adb 查询。红果三个变体包名独立，分别查询，互不影响。
- 刷新与缓存：`force: true` 跳过 10 分钟发布信息缓存并重新请求 GitHub Releases API（控制台「刷新」按钮使用）。面板本身不会自动升级已装应用，重新点安装按钮即为升级（`install -r`）。
- Aerial 为第三方开源项目（MIT，`pengchujin/aerial-tv`），红果短剧 TV（发布仓库 `aston314/hongguo-tv-releases`）与 TVBox（发布仓库 `j4Uq/TVBoxOSC`，上游 `q215613905/TVBoxOS`）为第三方应用，安装包均不随 CastHub 分发；CastHub 只提供下载地址与 adb 命令模板。电视助手功能不涉及电视端 App 改动。
- 外部自定义目录（协议增量，向后兼容）：`network.catalogUrl` 指向的 `tv-catalog.json` 在保持 `schemaVersion: 1` 的前提下，可为 `apps.<id>.meta` 动态注册第三方应用。`meta` 支持 `id`、`name`、`vendor`、`description`、`homepage`、`repo`、`releaseTagPattern`、`installKind`、`packageName`、`assetName`、`defaultVariant`、`variants[]`（每项含 `id`/`name`/`packageName`/`activity`/`minSdk`/`maxSdk`/`abis`/`autoPriority`/`assetName`）、`notice`、`sharedPackage`。服务端按 `tv-catalog-schema.ts` 校验后与内置定义合并：内置 `casthub`/`aerial`/`hongguo`/`tvbox` 不可被覆盖（整条忽略并记告警）；外部应用只能 `installKind: "app"`，申请 `launcher` 一律拒绝；应用 ID 需匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，包名、`homepage`（仅 `https://` 且无凭据）与资产名逐项清洗；最多 64 个外部应用、单应用最多 16 个变体，ABI 仅允许 `armeabi-v7a`/`arm64-v8a`/`x86`/`x86_64`。外部应用未声明 `assetName` 时，只有目录里恰好存在一个 `.apk` 资产才会被采用，不做模糊匹配；无合法 SHA-256 时仍需显式 `allowUnverified: true` 才允许安装。
- `desktopInfo` 响应结构增量：`apps[]` 每项新增 `source: "builtin" | "catalog"`（控制台据此在应用下拉标注「（自定义目录）」）；顶层新增只读字段 `catalog: { mode: "default" | "custom", host: string, addedCount: number, warnings: string[] }`——`mode` 为 `default` 表示使用内置默认目录（此时 `host` 为空串），`custom` 表示使用设置页 / 环境变量指定的外部目录，`host` 为该目录的主机名，`addedCount` 为本次合并成功的外部应用数，`warnings` 为被忽略 / 被拒绝条目的中文说明。目录拉取失败时只降级为「仅内置应用 + 告警」，绝不阻断内置应用，也不影响 `releaseError` 之外的既有字段。
- 目录与发布拉取的重定向规则：所有目录 / Release 请求使用受控 `redirect: "manual"`（最多 5 跳）。每一跳在**发出请求之前**校验目标地址：必须为 `https://`（测试环境仅允许显式开启的回环 `http://`），且不得指向私网、回环、链路本地或云元数据地址；`Authorization: Bearer <githubToken>` 仅在目标主机为 `api.github.com` 时附加，跳转到其他域名会自动剥离；重定向响应体在跟随前主动释放。非法跳转立即失败且不产生任何出站连接。

## 多媒体根目录（协议增量）

- 配置：`MEDIA_DIRS`（JSON 数组，或按平台原生 `path.delimiter` 分隔；Linux/Docker 为 `:`、Windows 为 `;`）> `MEDIA_DIR` > `config.json` 的 `mediaDirs` > `config.json` 的 `mediaDir` > 默认目录。`mediaDirs` 元素可为纯路径字符串或 `{ id, name, path }` 对象，最多 32 个根目录。单根模式不产生任何协议变化。
- 虚拟路径：单根模式沿用 `<relPath>`；多根模式统一为 `~<rootId>/<relPath>`（如 `~movies/Action/a.mp4`），根目录自身为 `~<rootId>`。`rootId` 由目录绝对路径确定性推导（`<slug>_<8 位哈希>`），与 `mediaDirs` 数组顺序解耦，重启、换机路径不变时保持稳定。不带 `~` 前缀的旧路径在多根模式下按主根 `roots[0]` 兼容回退。
- 离线容错：多根模式启动时不会创建任何目录；缺失或不可访问的根目录进入 `offlineRoots` 并被跳过，只要至少 1 个根在线即可启动，其余根目录的虚拟路径保持稳定。
- 签名与隔离：`/media`、`/api/subtitle`、`/api/embedded-media` 的 HMAC 签名以虚拟路径（含 `~<rootId>/`）为规范化输入，因此根 A 的签名换到根 B 的同名路径会被拒（`401`）。外挂字幕 `trackId` 为 `external:` + 虚拟路径的 base64url，跨根同名 `.srt` 不会串轨；多根下字幕轨必须与视频同根。`resolveReal` 对目标路径按单根做 `realpath` 双侧比对，跨根软链 / Windows Junction 一律视为越界。
- 历史记录：仍以文件绝对路径为主键存储，`history.list[]` 的 `relPath` 由中枢按当前注册表反算为虚拟路径（多根带 `~<rootId>/` 前缀，根外为 `null`），续播位置查找逻辑不变。

## REST

`GET /api/files?path=&limit=&offset=&q=` 需要 `x-casthub-token` 或 `?token=`，返回 `{entries: [{name, path, isDir, size, mimeType}], total, offset, limit, hasMore, truncated?, isMultiRoot, roots?}`；`limit` 默认 200、最大 500。符号链接条目不会出现在列表中。`isMultiRoot` 表示当前是否为多根模式；为 true 时响应附 `roots: [{id, name, virtualPath}]`，且 `path=` 为空时顶层列出各根目录（`{name: 根名称, path: "~<rootId>", isDir: true}`）。多根顶层带 `q` 时执行跨根搜索，各根按配额均分结果上限。列表按“文件夹优先、同类自然数字排序”排列（`zh-CN`、`numeric: true`），不同子目录中的同名项再按相对路径稳定排序。

`path` 非法或越界时按四段式顺序返回状态码：`resolveLexical` 失败 `403` → `lstat` 不存在 `404` → `resolveReal` 为 null（指向根外的软链 / 悬空软链）`403` → 非目录 `400`。存在性判断用 `lstat` 不跟随软链，因此指向根外文件的软链返回 `403` 而非 `400`，也不会对根外目标做探测。

`q` 可选，最长 128 字符；非空时按空白切分最多 8 个词项做大小写不敏感 AND 匹配（匹配候选为条目相对当前目录的 `/` 路径，含文件名与父目录名）。`q` 为空时保持原有非递归单层列表；`q` 非空时在当前目录树内执行有界递归搜索：最大深度 8、最多遍历 500 个目录、最多扫描 20000 项、最多返回 2000 条结果，仍跳过隐藏文件与符号链接。搜索模式响应额外包含 `truncated`（布尔值），任一上限导致提前停止时为 true。

`GET /api/media-roots` 鉴权方式同 `/api/files`，只读返回 `{isMultiRoot, roots: [{id, name, path, virtualPath}], offlineRoots: [{id, name, path, reason}]}`；`path` 为主机侧绝对路径，`reason` 为离线原因（如 `无法访问（ENOENT）`）。Web 控制台仅只读展示该结果。

`GET /api/subtitle?path=&expires=&sig=`（也支持 HEAD）使用与 `/media` 相同的 HMAC 签名或控制台令牌；支持 `.srt`、`.vtt`、`.ass`、`.ssa`、`.smi`、`.sub`（扩展名大小写不敏感），服务端解码后统一转 UTF-8 srt，返回 `application/x-subrip; charset=utf-8`，`Content-Length` 为转换后字节数。不支持的扩展名返回 415，无法解析返回 422 `{error}`。

`GET/HEAD /api/embedded-subtitle?path=&expires=&sig=` 只读取 `data/cache/embedded-subtitles` 内的 `.srt`（5 MB 上限、UTF-8），使用与 `/media` 相同的 HMAC 签名或控制台令牌。

`GET/HEAD /api/embedded-media?path=&expires=&sig=&subtitles=0` 只读取 `data/cache/embedded-subtitles` 内的去字幕副本或锁定音轨副本（`.aN.nosubs` / `.aN.mux`，`.mp4`/`.m4v`/`.mkv`），支持 Range/206/Accept-Ranges；带 `getCaptionInfo.sec` 请求头且未带 `subtitles=0` 时，按 `<stem>.nosubs.<ext>` 对应 `<stem>.srt` 返回 `CaptionInfo.sec`。

## 流媒体

电视端播放器 HTTP 直拉 `http://<中枢IP>:9420/media/...`，中枢必须支持 Range 请求（拖进度依赖它）。

`/media` 只接受带 `expires` 与 `sig` 的 HMAC 签名 URL（默认 24 小时有效），或控制台令牌；签名 URL 由中枢在 `cast` 时基于 `PUBLIC_BASE_URL` 生成。`PUBLIC_BASE_URL` 未显式配置时，中枢自动探测非回环局域网 IPv4；`MEDIA_BASE` 日志行会打印实际使用的基址。
