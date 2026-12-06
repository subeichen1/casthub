package io.casthub.tv

import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.util.Log
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import androidx.appcompat.app.AppCompatActivity
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView

/** 全屏播放页：ExoPlayer 拉流，status 每 1s 推送 + 状态变化立即推送。 */
class PlayerActivity : AppCompatActivity(), TvWsServer.PlayerController {
    companion object {
        private const val TAG = "PlayerActivity"
        private const val EXTRA_URL = "extra_url"
        private const val EXTRA_TITLE = "extra_title"
        private const val EXTRA_MIME = "extra_mime"
        private const val EXTRA_PLAY_SEQ = "extra_play_seq"
        private const val EXTRA_SUBTITLE_SOURCE = "extra_subtitle_source"
        private const val EXTRA_SUBTITLE_URL = "extra_subtitle_url"
        private const val EXTRA_SUBTITLE_MIME = "extra_subtitle_mime"
        private const val EXTRA_SUBTITLE_LANGUAGE = "extra_subtitle_language"
        private const val EXTRA_SUBTITLE_TITLE = "extra_subtitle_title"
        private const val EXTRA_SUBTITLE_CODEC = "extra_subtitle_codec"
        private const val EXTRA_SUBTITLE_STREAM_INDEX = "extra_subtitle_stream_index"
        private const val EXTRA_AUDIO_SOURCE = "extra_audio_source"
        private const val EXTRA_AUDIO_STREAM_INDEX = "extra_audio_stream_index"
        private const val EXTRA_AUDIO_INDEX = "extra_audio_index"
        private const val EXTRA_AUDIO_LANGUAGE = "extra_audio_language"
        private const val EXTRA_AUDIO_TITLE = "extra_audio_title"
        private const val EXTRA_AUDIO_CODEC = "extra_audio_codec"
        private const val EXTERNAL_SUBTITLE_ID = "casthub-external-subtitle"

        /** 自然播完后保留画面 3.5s：既避免黑屏闪退，也给中枢留出下发下一集的时间窗。 */
        private const val ENDED_FINISH_DELAY_MS = 3500L

        fun launch(
            context: Context,
            url: String,
            title: String,
            mimeType: String,
            subtitle: PlaySubtitle? = null,
            audio: PlayAudio? = null,
            playSeq: Long = 0L
        ) {
            val intent = Intent(context, PlayerActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                putExtra(EXTRA_URL, url)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_MIME, mimeType)
                if (playSeq > 0L) putExtra(EXTRA_PLAY_SEQ, playSeq)
                if (subtitle != null) {
                    putExtra(EXTRA_SUBTITLE_SOURCE, subtitle.source)
                    putExtra(EXTRA_SUBTITLE_URL, subtitle.url)
                    putExtra(EXTRA_SUBTITLE_MIME, subtitle.mimeType)
                    putExtra(EXTRA_SUBTITLE_LANGUAGE, subtitle.language)
                    putExtra(EXTRA_SUBTITLE_TITLE, subtitle.title)
                    putExtra(EXTRA_SUBTITLE_CODEC, subtitle.codec)
                    putExtra(EXTRA_SUBTITLE_STREAM_INDEX, subtitle.streamIndex)
                }
                if (audio != null) {
                    putExtra(EXTRA_AUDIO_SOURCE, audio.source)
                    putExtra(EXTRA_AUDIO_STREAM_INDEX, audio.streamIndex)
                    putExtra(EXTRA_AUDIO_INDEX, audio.audioIndex)
                    putExtra(EXTRA_AUDIO_LANGUAGE, audio.language)
                    putExtra(EXTRA_AUDIO_TITLE, audio.title)
                    putExtra(EXTRA_AUDIO_CODEC, audio.codec)
                }
            }
            context.startActivity(intent)
        }
    }

    private lateinit var playerView: PlayerView
    private lateinit var player: ExoPlayer
    private var pendingSubtitle: PlaySubtitle? = null
    private var pendingAudio: PlayAudio? = null
    private var embeddedSubtitleApplied = false
    private var externalSubtitleApplied = false
    private var audioTrackApplied = false

    /** 当前播放序号：来自 play 指令，0 表示旧版中枢未下发，此时 status 省略该字段。 */
    private var currentPlaySeq: Long = 0L

    /** 用户/服务端主动停止：stop() 已上报 manual，后续回调不得再补发状态。 */
    private var isStoppingManually: Boolean = false

    /** 正在换片：STATE_IDLE/ENDED 是上一集被替换的副产物，不是真正的结束。 */
    private var isReplacingMedia: Boolean = false

    /** 终止态（natural/manual/error）已上报，用于杜绝重复 idle。 */
    private var terminalStateReported: Boolean = false

    /** 自然播完后的延迟退出任务，收到下一集 play 时会被取消。 */
    private val endedFinishRunnable = Runnable { finish() }

    private val uiHandler = Handler(Looper.getMainLooper())
    private val statusTicker = object : Runnable {
        override fun run() {
            if (player.isPlaying) pushStatus("playing")
            uiHandler.postDelayed(this, 1000L)
        }
    }

    private var audioManager: AudioManager? = null
    private var audioFocusRequest: AudioFocusRequest? = null
    private var pausedForFocus = false
    private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                pausedForFocus = player.isPlaying
                player.pause()
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                if (pausedForFocus && !isFinishing) player.play()
                pausedForFocus = false
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_player)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        hideSystemUi()

        playerView = findViewById(R.id.playerView)
        player = ExoPlayer.Builder(this).build()
        playerView.player = player
        playerView.useController = false

        player.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                when (playbackState) {
                    Player.STATE_BUFFERING -> {
                        if (isStoppingManually) return
                        isReplacingMedia = false
                        terminalStateReported = false
                        uiHandler.removeCallbacks(endedFinishRunnable)
                        pushStatus("buffering")
                    }
                    Player.STATE_READY -> {
                        if (isStoppingManually) return
                        isReplacingMedia = false
                        if (player.isPlaying) {
                            terminalStateReported = false
                            uiHandler.removeCallbacks(endedFinishRunnable)
                        }
                        pushStatus(if (player.isPlaying) "playing" else "paused")
                    }
                    Player.STATE_ENDED -> {
                        // 换片导致的 IDLE/ENDED、以及已经上报过终止态的情况，都不能再发第二条 idle。
                        if (isStoppingManually || isReplacingMedia || terminalStateReported) return
                        terminalStateReported = true
                        pushStatus("idle", Protocol.END_REASON_NATURAL)
                        // 不立刻 finish()：留在画面上等中枢下发下一集，超时才退出。
                        uiHandler.removeCallbacks(endedFinishRunnable)
                        uiHandler.postDelayed(endedFinishRunnable, ENDED_FINISH_DELAY_MS)
                    }
                    Player.STATE_IDLE -> Unit
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                // stop() 或 STATE_ENDED 之后播放器还会回调一次 isPlaying=false，
                // 这里直接返回，避免覆盖掉刚发出的带 endReason 的 idle。
                if (isStoppingManually || isReplacingMedia || terminalStateReported) return
                pushStatus(
                    when {
                        isPlaying -> "playing"
                        player.playbackState == Player.STATE_READY -> "paused"
                        player.playbackState == Player.STATE_BUFFERING -> "buffering"
                        else -> "idle"
                    }
                )
            }

            override fun onPlayerError(error: PlaybackException) {
                Log.e(TAG, "播放失败: ${error.errorCodeName} ${error.message}", error)
                uiHandler.removeCallbacks(endedFinishRunnable)
                if (!isStoppingManually && !terminalStateReported) {
                    isReplacingMedia = false
                    terminalStateReported = true
                    pushStatus("error", Protocol.END_REASON_ERROR)
                }
                finish()
            }

            override fun onTracksChanged(tracks: Tracks) {
                applyPendingSubtitle(tracks)
                applyPendingAudio(tracks)
            }
        })

        loadMedia(intent)
        if (!requestAudioFocus()) {
            Log.w(TAG, "无法获取音频焦点")
            pushStatus("error")
            finish()
            return
        }
        TvWsServer.instance?.attachController(this)
        uiHandler.postDelayed(statusTicker, 1000L)
    }

    override fun onPause() {
        if (::player.isInitialized && player.isPlaying) {
            player.pause()
            pushStatus("paused")
        }
        super.onPause()
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        if (intent != null) {
            setIntent(intent)
            loadMedia(intent)
        }
    }

    private fun loadMedia(intent: Intent) {
        val url = intent.getStringExtra(EXTRA_URL) ?: return
        // 上一集播完后的自动退出倒计时必须先取消，否则新片刚起播就被 finish() 打断。
        uiHandler.removeCallbacks(endedFinishRunnable)
        isReplacingMedia = true
        isStoppingManually = false
        terminalStateReported = false
        currentPlaySeq = intent.getLongExtra(EXTRA_PLAY_SEQ, 0L).coerceAtLeast(0L)
        val mimeType = intent.getStringExtra(EXTRA_MIME) ?: ""
        val subtitle = readSubtitle(intent)
        val audio = readAudio(intent)
        pendingSubtitle = subtitle
        pendingAudio = audio
        embeddedSubtitleApplied = false
        externalSubtitleApplied = false
        audioTrackApplied = false
        resetSubtitleSelection()
        resetAudioSelection()

        val builder = MediaItem.Builder().setUri(Uri.parse(url))
        if (mimeType.isNotEmpty()) builder.setMimeType(mimeType)
        if (subtitle != null && subtitle.source == "external" &&
            subtitle.url.isNotEmpty() && subtitle.mimeType.isNotEmpty()
        ) {
            val configuration = MediaItem.SubtitleConfiguration.Builder(Uri.parse(subtitle.url))
                .setId(EXTERNAL_SUBTITLE_ID)
                .setMimeType(subtitle.mimeType)
                .setLanguage(subtitle.language.takeIf { it.isNotEmpty() })
                .setLabel(subtitle.title.takeIf { it.isNotEmpty() })
                .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
                .build()
            builder.setSubtitleConfigurations(listOf(configuration))
        }
        player.setMediaItem(builder.build())
        if (subtitle != null && subtitle.source == "off") {
            player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                .build()
        }
        player.playWhenReady = true
        player.prepare()
    }

    private fun readSubtitle(intent: Intent): PlaySubtitle? {
        val source = intent.getStringExtra(EXTRA_SUBTITLE_SOURCE) ?: return null
        return PlaySubtitle(
            source = source,
            url = intent.getStringExtra(EXTRA_SUBTITLE_URL) ?: "",
            mimeType = intent.getStringExtra(EXTRA_SUBTITLE_MIME) ?: "",
            language = intent.getStringExtra(EXTRA_SUBTITLE_LANGUAGE) ?: "",
            title = intent.getStringExtra(EXTRA_SUBTITLE_TITLE) ?: "",
            codec = intent.getStringExtra(EXTRA_SUBTITLE_CODEC) ?: "",
            streamIndex = intent.getIntExtra(EXTRA_SUBTITLE_STREAM_INDEX, -1)
        )
    }

    private fun readAudio(intent: Intent): PlayAudio? {
        val source = intent.getStringExtra(EXTRA_AUDIO_SOURCE) ?: return null
        return PlayAudio(
            source = source,
            streamIndex = intent.getIntExtra(EXTRA_AUDIO_STREAM_INDEX, -1),
            audioIndex = intent.getIntExtra(EXTRA_AUDIO_INDEX, -1),
            language = intent.getStringExtra(EXTRA_AUDIO_LANGUAGE) ?: "",
            title = intent.getStringExtra(EXTRA_AUDIO_TITLE) ?: "",
            codec = intent.getStringExtra(EXTRA_AUDIO_CODEC) ?: ""
        )
    }

    private fun resetSubtitleSelection() {
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .build()
    }

    private fun resetAudioSelection() {
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
            .build()
    }

    private fun applyPendingSubtitle(tracks: Tracks) {
        when (pendingSubtitle?.source) {
            "embedded" -> applyPendingEmbeddedSubtitle(tracks)
            "external" -> applyPendingExternalSubtitle(tracks)
        }
    }

    private fun applyPendingAudio(tracks: Tracks) {
        val audio = pendingAudio ?: return
        if (audioTrackApplied) return
        // 保留容器中的完整音频顺序：audioIndex 来自 ffprobe 音频流顺序，
        // 比 Media3 的 Format.id 更可靠（不同容器的 track id 与 ffprobe index 并不等价）。
        val allCandidates = mutableListOf<Pair<Tracks.Group, Int>>()
        for (group in tracks.groups) {
            if (group.type != C.TRACK_TYPE_AUDIO) continue
            for (index in 0 until group.length) {
                allCandidates.add(group to index)
            }
        }
        if (allCandidates.isEmpty()) return
        val supported = allCandidates.filter { (group, index) -> group.isTrackSupported(index) }
        if (supported.isEmpty()) return
        val exact = allCandidates.getOrNull(audio.audioIndex)?.takeIf { (group, index) ->
            group.isTrackSupported(index)
        }
        val byTitle = if (audio.title.isNotEmpty()) {
            supported.firstOrNull { (group, index) ->
                titleMatches(group.getTrackFormat(index), audio.title)
            }
        } else {
            null
        }
        val byLanguage = if (audio.language.isNotEmpty()) {
            supported.firstOrNull { (group, index) ->
                languageMatches(group.getTrackFormat(index), audio.language)
            }
        } else {
            null
        }
        val byCodec = if (audio.codec.isNotEmpty()) {
            supported.firstOrNull { (group, index) ->
                codecMatches(group.getTrackFormat(index), audio.codec)
            }
        } else {
            null
        }
        val byStreamIndex = if (audio.streamIndex >= 0) {
            supported.firstOrNull { (group, index) ->
                group.getTrackFormat(index).id?.toIntOrNull() == audio.streamIndex
            }
        } else {
            null
        }
        val chosen = exact ?: byTitle ?: byLanguage ?: byCodec ?: byStreamIndex
            ?: supported.singleOrNull()
            ?: return
        val (group, index) = chosen
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
            .addOverride(TrackSelectionOverride(group.mediaTrackGroup, index))
            .build()
        audioTrackApplied = true
        Log.i(TAG, "已选择内嵌音轨: ${group.getTrackFormat(index).label ?: audio.streamIndex}")
    }

    private fun textCandidates(tracks: Tracks): List<Pair<Tracks.Group, Int>> {
        val candidates = mutableListOf<Pair<Tracks.Group, Int>>()
        for (group in tracks.groups) {
            if (group.type != C.TRACK_TYPE_TEXT) continue
            for (index in 0 until group.length) {
                if (group.isTrackSupported(index)) candidates.add(group to index)
            }
        }
        return candidates
    }

    private fun applyPendingEmbeddedSubtitle(tracks: Tracks) {
        val subtitle = pendingSubtitle ?: return
        if (embeddedSubtitleApplied) return

        val candidates = textCandidates(tracks)
        if (candidates.isEmpty()) return

        // Media3 的 Format.id 不是 ffprobe 的 streamIndex（MP4 是容器 trackId，TS 文本轨甚至没有 id），
        // 因此优先按标题/语言/编码匹配，streamIndex 只作为最后的快速匹配兜底。
        val byTitle = if (subtitle.title.isNotEmpty()) {
            candidates.firstOrNull { (group, index) ->
                titleMatches(group.getTrackFormat(index), subtitle.title)
            }
        } else {
            null
        }
        val byLanguage = if (subtitle.language.isNotEmpty()) {
            candidates.firstOrNull { (group, index) ->
                languageMatches(group.getTrackFormat(index), subtitle.language)
            }
        } else {
            null
        }
        val byCodec = if (subtitle.codec.isNotEmpty()) {
            candidates.firstOrNull { (group, index) ->
                codecMatches(group.getTrackFormat(index), subtitle.codec)
            }
        } else {
            null
        }
        val byStreamIndex = if (subtitle.streamIndex >= 0) {
            candidates.firstOrNull { (group, index) ->
                group.getTrackFormat(index).id?.toIntOrNull() == subtitle.streamIndex
            }
        } else {
            null
        }
        val chosen = byTitle ?: byLanguage ?: byCodec ?: byStreamIndex
            ?: candidates.singleOrNull()
            ?: return

        val (group, index) = chosen
        applyTextOverride(group, index)
        embeddedSubtitleApplied = true
        Log.i(TAG, "已选择内嵌字幕轨: ${group.getTrackFormat(index).label ?: subtitle.streamIndex}")
    }

    private fun applyPendingExternalSubtitle(tracks: Tracks) {
        val subtitle = pendingSubtitle ?: return
        if (externalSubtitleApplied) return
        val candidates = textCandidates(tracks)
        val chosen = candidates.firstOrNull { (group, index) ->
            group.getTrackFormat(index).id == EXTERNAL_SUBTITLE_ID
        } ?: if (subtitle.title.isNotEmpty()) {
            candidates.firstOrNull { (group, index) ->
                titleMatches(group.getTrackFormat(index), subtitle.title)
            }
        } else {
            null
        }
        if (chosen == null) return
        val (group, index) = chosen
        applyTextOverride(group, index)
        externalSubtitleApplied = true
        Log.i(TAG, "已选择外挂字幕轨: ${group.getTrackFormat(index).label ?: subtitle.title}")
    }

    private fun applyTextOverride(group: Tracks.Group, index: Int) {
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .addOverride(TrackSelectionOverride(group.mediaTrackGroup, index))
            .build()
    }

    private fun titleMatches(format: androidx.media3.common.Format, wanted: String): Boolean {
        val label = format.label ?: return false
        return label.equals(wanted, ignoreCase = true) ||
            label.contains(wanted, ignoreCase = true) ||
            wanted.contains(label, ignoreCase = true)
    }

    private fun languageMatches(format: androidx.media3.common.Format, wanted: String): Boolean {
        val actual = canonicalLanguage(format.language ?: return false)
        val target = canonicalLanguage(wanted)
        if (actual == target) return true
        // 媒体只标了笼统的 zh 时，简体/繁体选择都视为匹配；具体 zh-Hans/zh-Hant 必须严格区分。
        if (actual == "zh") return target == "zh-hans" || target == "zh-hant"
        return false
    }

    private fun canonicalLanguage(code: String): String {
        val normalized = code.lowercase().replace('_', '-')
        return when {
            normalized.startsWith("zh-hans") || normalized in setOf("zh-cn", "zh-sg", "chs") -> "zh-hans"
            normalized.startsWith("zh-hant") || normalized in setOf("zh-tw", "zh-hk", "cht") -> "zh-hant"
            normalized == "zh" || normalized in setOf("chi", "zho") -> "zh"
            normalized.startsWith("en") || normalized == "eng" -> "en"
            normalized.startsWith("ja") || normalized == "jpn" -> "ja"
            normalized.startsWith("ko") || normalized == "kor" -> "ko"
            normalized.startsWith("fr") || normalized in setOf("fre", "fra") -> "fr"
            normalized.startsWith("de") || normalized in setOf("ger", "deu") -> "de"
            normalized.startsWith("es") || normalized in setOf("spa") -> "es"
            else -> normalized.substringBefore('-')
        }
    }

    private fun codecMatches(format: androidx.media3.common.Format, codec: String): Boolean {
        val mimeType = format.sampleMimeType ?: return false
        return mimeType in mimeTypesForCodec(codec)
    }

    private fun mimeTypesForCodec(codec: String): Set<String> = when (codec.lowercase()) {
        "subrip", "srt" -> setOf(MimeTypes.APPLICATION_SUBRIP)
        "ass", "ssa" -> setOf(MimeTypes.TEXT_SSA)
        "webvtt", "vtt" -> setOf(MimeTypes.TEXT_VTT, MimeTypes.APPLICATION_MP4VTT)
        "hdmv_pgs_subtitle", "pgssub", "pgs" -> setOf(MimeTypes.APPLICATION_PGS)
        "dvd_subtitle", "dvdsub", "vobsub", "dvb_subtitle", "dvbsub" ->
            setOf(MimeTypes.APPLICATION_DVBSUBS)
        "mov_text" -> setOf(MimeTypes.APPLICATION_TX3G)
        "ttml" -> setOf(MimeTypes.APPLICATION_TTML)
        else -> emptySet()
    }

    private fun pushStatus(state: String, endReason: String? = null) {
        val duration = if (player.duration > 0) player.duration else 0L
        val position = player.currentPosition.coerceAtLeast(0L)
        TvWsServer.instance?.sendStatus(
            Protocol.status(
                state,
                position,
                duration,
                playSeq = currentPlaySeq.takeIf { it > 0L },
                endReason = endReason
            )
        )
    }

    override fun pause() {
        player.pause()
    }

    override fun resume() {
        player.play()
    }

    override fun stop() {
        // 服务端 control:stop 与遥控器返回键共用此入口，重复触发不能重复上报。
        if (isStoppingManually) return
        isStoppingManually = true
        isReplacingMedia = false
        terminalStateReported = true
        uiHandler.removeCallbacks(endedFinishRunnable)
        // 即使处于自然播完后的 3.5s 过渡窗内，也要立刻发出 manual 让中枢取消切集。
        pushStatus("idle", Protocol.END_REASON_MANUAL)
        player.stop()
        finish()
    }

    override fun seekTo(positionMs: Long) {
        player.seekTo(positionMs.coerceAtLeast(0L))
    }

    override fun statusJson(): String {
        val state = when {
            player.isPlaying -> "playing"
            player.playbackState == Player.STATE_BUFFERING -> "buffering"
            player.playbackState == Player.STATE_READY -> "paused"
            else -> "idle"
        }
        val duration = if (player.duration > 0) player.duration else 0L
        return Protocol.status(
            state,
            player.currentPosition.coerceAtLeast(0L),
            duration,
            playSeq = currentPlaySeq.takeIf { it > 0L }
        )
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        when (keyCode) {
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                if (player.isPlaying) player.pause() else player.play()
                return true
            }
            KeyEvent.KEYCODE_DPAD_LEFT -> {
                player.seekTo((player.currentPosition - 10_000L).coerceAtLeast(0L))
                return true
            }
            KeyEvent.KEYCODE_DPAD_RIGHT -> {
                player.seekTo(player.currentPosition + 10_000L)
                return true
            }
            KeyEvent.KEYCODE_BACK -> {
                stop()
                return true
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    @Suppress("DEPRECATION")
    private fun hideSystemUi() {
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_FULLSCREEN
                or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
            )
    }

    private fun requestAudioFocus(): Boolean {
        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
                        .build()
                )
                .setOnAudioFocusChangeListener(audioFocusListener)
                .build()
            audioFocusRequest = request
            audioManager?.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        } else {
            @Suppress("DEPRECATION")
            audioManager?.requestAudioFocus(
                audioFocusListener,
                AudioManager.STREAM_MUSIC,
                AudioManager.AUDIOFOCUS_GAIN
            ) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        }
    }

    private fun abandonAudioFocus() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            audioFocusRequest?.let { audioManager?.abandonAudioFocusRequest(it) }
        } else {
            @Suppress("DEPRECATION")
            audioManager?.abandonAudioFocus(audioFocusListener)
        }
    }

    override fun onDestroy() {
        uiHandler.removeCallbacks(endedFinishRunnable)
        // 只解绑自己：单实例复用下新页面可能已经注册了新的 controller。
        TvWsServer.instance?.detachController(this)
        uiHandler.removeCallbacks(statusTicker)
        player.release()
        abandonAudioFocus()
        super.onDestroy()
    }
}
