package io.casthub.tv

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

    fun challenge(nonce: String): String = JSONObject().apply {
        put("type", TYPE_CHALLENGE)
        put("nonce", nonce)
    }.toString()

    fun helloAck(deviceName: String): String = JSONObject().apply {
        put("type", TYPE_HELLO_ACK)
        put("version", PROTOCOL_VERSION)
        put("ok", true)
        put("deviceName", deviceName)
    }.toString()

    fun status(state: String, positionMs: Long, durationMs: Long): String = JSONObject().apply {
        put("type", TYPE_STATUS)
        put("state", state)
        put("positionMs", positionMs)
        put("durationMs", durationMs)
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
