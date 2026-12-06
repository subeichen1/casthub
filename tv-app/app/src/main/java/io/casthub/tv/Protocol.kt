package io.casthub.tv

import org.json.JSONArray
import org.json.JSONObject

/** 协议常量与消息构造/解析（与 PROTOCOL.md 一一对应）。 */
object Protocol {
    const val PROTOCOL_VERSION = 1
    const val TYPE_HELLO = "hello"
    const val TYPE_HELLO_ACK = "helloAck"
    const val TYPE_CHALLENGE = "challenge"
    const val TYPE_PLAY = "play"
    const val TYPE_PAUSE = "pause"
    const val TYPE_RESUME = "resume"
    const val TYPE_STOP = "stop"
    const val TYPE_SEEK = "seek"
    const val TYPE_GET_STATUS = "getStatus"
    const val TYPE_STATUS = "status"
    const val TYPE_ERROR = "error"

    /** 播放序号：中枢下发 play 时携带，status 原样回带，用于丢弃过期的结束事件。 */
    const val KEY_PLAY_SEQ = "playSeq"
    const val KEY_END_REASON = "endReason"
    const val KEY_APP_VERSION = "appVersion"
    const val KEY_CAPABILITIES = "capabilities"

    /** 结束原因：natural 自然播完、manual 用户主动停止、error 播放失败。 */
    const val END_REASON_NATURAL = "natural"
    const val END_REASON_MANUAL = "manual"
    const val END_REASON_ERROR = "error"

    /** 能力标识：随 helloAck 上报，供中枢判断是否支持精确结束事件。 */
    const val CAPABILITY_PLAY_SEQ = "playSeq"
    const val CAPABILITY_END_REASON = "endReason"

    fun challenge(nonce: String): String = JSONObject().apply {
        put("type", TYPE_CHALLENGE)
        put("nonce", nonce)
    }.toString()

    fun helloAck(
        deviceName: String,
        appVersion: String? = null,
        capabilities: List<String>? = null
    ): String = JSONObject().apply {
        put("type", TYPE_HELLO_ACK)
        put("version", PROTOCOL_VERSION)
        put("ok", true)
        put("deviceName", deviceName)
        if (!appVersion.isNullOrBlank()) put(KEY_APP_VERSION, appVersion)
        if (!capabilities.isNullOrEmpty()) put(KEY_CAPABILITIES, JSONArray(capabilities))
    }.toString()

    fun status(
        state: String,
        positionMs: Long,
        durationMs: Long,
        playSeq: Long? = null,
        endReason: String? = null
    ): String = JSONObject().apply {
        put("type", TYPE_STATUS)
        put("state", state)
        put("positionMs", positionMs)
        put("durationMs", durationMs)
        // 旧版中枢不带 playSeq，此时必须完全省略该字段，保持协议逐字节兼容。
        if (playSeq != null && playSeq > 0L) put(KEY_PLAY_SEQ, playSeq)
        if (endReason != null) put(KEY_END_REASON, endReason)
    }.toString()

    fun error(code: String, message: String): String = JSONObject().apply {
        put("type", TYPE_ERROR)
        put("code", code)
        put("message", message)
    }.toString()

    fun parse(raw: String): JSONObject? = try {
        JSONObject(raw)
    } catch (_: Exception) {
        null
    }
}

/** 字幕选择：由中枢在投屏前确定，随播放指令一起下发。 */
data class PlaySubtitle(
    val source: String,
    val url: String = "",
    val mimeType: String = "",
    val language: String = "",
    val title: String = "",
    val codec: String = "",
    val streamIndex: Int = -1
)

/** 音轨选择：由中枢在投屏前确定，随播放指令一起下发。 */
data class PlayAudio(
    val source: String,
    val streamIndex: Int = -1,
    val audioIndex: Int = -1,
    val language: String = "",
    val title: String = "",
    val codec: String = ""
)

/** 中枢下发的一条播放指令。 */
data class PlayCommand(
    val url: String,
    val title: String,
    val mimeType: String,
    val subtitle: PlaySubtitle? = null,
    val audio: PlayAudio? = null
)
