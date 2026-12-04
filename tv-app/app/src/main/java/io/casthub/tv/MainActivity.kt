package io.casthub.tv

import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Button
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import java.net.Inet4Address
import java.net.NetworkInterface
import java.security.SecureRandom
import java.util.Collections

/** 配对屏：显示本机局域网 WS 地址与 8 位安全随机配对码。 */
class MainActivity : AppCompatActivity() {
    private lateinit var addressText: TextView
    private lateinit var codeText: TextView
    private lateinit var statusText: TextView
    private var pairingCode: String = ""
    private var wsServer: TvWsServer? = null
    private val secureRandom = SecureRandom()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        addressText = findViewById(R.id.addressText)
        codeText = findViewById(R.id.codeText)
        statusText = findViewById(R.id.statusText)

        // 配对码以电视本地持久化记录为准；savedInstanceState 可能来自旧版本或旧配对码。
        pairingCode = loadOrCreatePairingCode()
        startServer()

        findViewById<Button>(R.id.regenerateButton).setOnClickListener {
            wsServer?.stop()
            pairingCode = generatePairingCode()
            savePairingCode()
            // Java-WebSocket 的 stop(1000) 异步释放端口，立即重启可能撞上 EADDRINUSE。
            Handler(Looper.getMainLooper()).postDelayed({ startServer() }, 300L)
        }
    }

    private fun startServer() {
        codeText.text = pairingCode
        // MainActivity 可能被系统回收（投屏时 PlayerActivity 覆盖后），但 WS 服务必须继续运行，
        // 否则电视会在投屏后立刻从控制台“离线”。优先复用进程内已有实例。
        val existing = TvWsServer.instance
        if (existing != null && existing.usesToken(pairingCode)) {
            wsServer = existing
            existing.updateServerStateListener(::applyServerState)
            statusText.text = "等待控制台连接（端口 9417）"
            refreshAddress()
            return
        }
        // 极少数情况下进程内服务仍按旧配对码监听，必须换用当前配对码重新启动。
        if (existing != null) existing.stop()
        statusText.text = "正在启动服务…"
        wsServer = TvWsServer(applicationContext, pairingCode, ::applyServerState)
        wsServer?.start()
        refreshAddress()
    }

    private fun applyServerState(ready: Boolean, message: String) {
        runOnUiThread {
            statusText.text = if (ready) "等待控制台连接（端口 9417）" else "服务启动失败：$message"
        }
    }

    private fun refreshAddress() {
        val ip = findLanIpv4()
        addressText.text = if (ip == null) {
            "未找到局域网地址，请检查网络连接"
        } else {
            "ws://$ip:9417"
        }
    }

    override fun onResume() {
        super.onResume()
        refreshAddress()
    }

    override fun onDestroy() {
        // 只有用户主动退出界面（isFinishing）才停止服务。投屏时系统会回收处于后台的
        // MainActivity，此时若 stop() 会让 9417 端口消失，造成“投屏后离线”；配置变更/系统回收
        // 必须保留 TvWsServer.instance 供新 Activity 复用。配对码已持久化，重启后不会变化。
        if (isFinishing) {
            wsServer?.stop()
            wsServer = null
        } else {
            // 服务要保留，但回调不能继续引用即将销毁的 Activity。
            wsServer?.updateServerStateListener { _, _ -> }
        }
        super.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(KEY_CODE, pairingCode)
    }

    /** 优先读取电视本地保存的配对码，没有或损坏时生成并保存，重启后保持不变。 */
    private fun loadOrCreatePairingCode(): String {
        val saved = pairingPreferences.getString(KEY_CODE, null)
        if (saved != null && Regex("^\\d{8}$").matches(saved)) return saved
        val code = generatePairingCode()
        pairingPreferences.edit().putString(KEY_CODE, code).commit()
        return code
    }

    private fun savePairingCode(): Unit {
        pairingPreferences.edit().putString(KEY_CODE, pairingCode).commit()
    }

    /** 8 位数字配对码，使用 SecureRandom，禁止可预测的伪随机序列。 */
    private fun generatePairingCode(): String = (secureRandom.nextInt(90_000_000) + 10_000_000).toString()

    private val pairingPreferences by lazy {
        getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    /** 枚举本机局域网 IPv4（过滤回环、IPv6、虚拟网卡），优先常见私网网段。 */
    private fun findLanIpv4(): String? {
        val candidates = mutableListOf<Pair<Int, String>>()
        try {
            for (networkInterface in Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!networkInterface.isUp || networkInterface.isLoopback || networkInterface.isVirtual) continue
                val lowerName = networkInterface.name.lowercase()
                if (Regex("^(p2p|dummy|rmnet|tun|tap|veth|docker|bridge)").containsMatchIn(lowerName)) continue
                for (address in Collections.list(networkInterface.inetAddresses)) {
                    if (address is Inet4Address && !address.isLoopbackAddress && !address.isLinkLocalAddress && address.isSiteLocalAddress) {
                        val host = address.hostAddress ?: continue
                        val score = when {
                            host.startsWith("192.168.") -> 0
                            host.startsWith("10.") -> 1
                            Regex("^172\\.(1[6-9]|2\\d|3[01])\\.").containsMatchIn(host) -> 2
                            else -> 10
                        }
                        val nameBonus = if (lowerName.startsWith("wlan") || lowerName.startsWith("eth")) -1 else 0
                        candidates.add((score + nameBonus) to host)
                    }
                }
            }
        } catch (_: Exception) {
            // 忽略，使用默认值
        }
        return candidates.minByOrNull { it.first }?.second
    }

    companion object {
        private const val PREFS_NAME = "casthub_pairing"
        private const val KEY_CODE = "pairing_code"
    }
}
