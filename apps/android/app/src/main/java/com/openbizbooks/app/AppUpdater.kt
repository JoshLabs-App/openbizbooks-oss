// 用途：Android 端内静默检查云端新版本 APK、校验哈希并唤起系统安装。
package com.openbizbooks.app

import android.app.Activity
import android.app.AlertDialog
import android.app.ProgressDialog
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Sideload self-update (JOSHUA 2026-11-21「以后要能够版本检查自动更新」).
 * Checks cloud.openbizbooks.com/v1/app/android/latest (published by scripts/publish-android.sh),
 * asks the owner, downloads the APK, verifies sha256, then hands it to the system installer.
 * Android always shows its own install confirmation; the ledger (WebView storage) is kept
 * because the APK is signed with the same key.
 */
class AppUpdater(private val activity: Activity) {
    companion object {
        const val PROD_BASE = "https://cloud.openbizbooks.com/v1/app/android/"
        private const val PREFS = "obb.update"
        private const val CHECK_EVERY_MS = 6 * 60 * 60 * 1000L
    }

    private val prefs = activity.getSharedPreferences(PREFS, Activity.MODE_PRIVATE)

    /** Debug builds only: `cache/update-base.txt` points at a local test server (adb reverse). */
    private val BASE: String by lazy {
        val f = File(activity.cacheDir, "update-base.txt")
        if (BuildConfigDebug.enabled(activity) && f.exists()) f.readText().trim() else PROD_BASE
    }
    private var pendingInstall: File? = null
    @Volatile private var busy = false

    val currentCode: Long
        get() {
            val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
            return if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else @Suppress("DEPRECATION") info.versionCode.toLong()
        }

    /** Called from onResume: at most every 6 h, silent when up to date or offline. */
    fun maybeCheck() {
        pendingInstall?.let { if (canInstall()) { pendingInstall = null; install(it) }; return }
        val last = prefs.getLong("lastCheck", 0)
        if (System.currentTimeMillis() - last < CHECK_EVERY_MS) return
        check(manual = false, onResult = null)
    }

    /** manual = true: owner pressed "检查更新"; always reports a result. */
    fun check(manual: Boolean, onResult: ((JSONObject) -> Unit)?) {
        if (busy) return
        busy = true
        Thread {
            val result = JSONObject().put("type", "update").put("currentVersionCode", currentCode)
            try {
                val latest = JSONObject(httpGet(BASE + "latest").decodeToString())
                prefs.edit().putLong("lastCheck", System.currentTimeMillis()).apply()
                val code = latest.optLong("versionCode", 0)
                result.put("latestVersionCode", code).put("versionName", latest.optString("versionName"))
                if (code > currentCode) {
                    result.put("status", "available")
                    activity.runOnUiThread { offer(latest) }
                } else {
                    result.put("status", "latest")
                    if (manual) toast("已经是最新版本")
                }
            } catch (e: Exception) {
                result.put("status", "error").put("message", e.message ?: "network")
                if (manual) toast("检查更新失败：请确认联网后再试")
            } finally {
                busy = false
                onResult?.invoke(result)
            }
        }.start()
    }

    private fun offer(latest: JSONObject) {
        if (activity.isFinishing) return
        val skipped = prefs.getLong("skipped", 0)
        val code = latest.optLong("versionCode")
        val notes = latest.optString("notes").ifBlank { "修复与改进。" }
        AlertDialog.Builder(activity)
            .setTitle("有新版本 ${latest.optString("versionName")}")
            .setMessage("$notes\n\n更新不会动你的账本数据。")
            .setPositiveButton("现在更新") { _, _ -> download(latest) }
            .setNegativeButton(if (skipped == code) "以后再说" else "稍后") { _, _ -> prefs.edit().putLong("skipped", code).apply() }
            .show()
    }

    @Suppress("DEPRECATION")
    private fun download(latest: JSONObject) {
        val file = latest.getString("file")
        val expected = latest.optString("sha256").lowercase()
        val progress = ProgressDialog(activity).apply {
            setMessage("正在下载新版本…")
            setCancelable(false)
            show()
        }
        Thread {
            try {
                val bytes = httpGet(BASE + file)
                val actual = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
                if (expected.isNotEmpty() && actual != expected) throw IllegalStateException("安装包校验不一致")
                val dir = File(activity.cacheDir, "updates").apply { mkdirs(); listFiles()?.forEach { it.delete() } }
                val apk = File(dir, file).apply { writeBytes(bytes) }
                activity.runOnUiThread {
                    progress.dismiss()
                    if (canInstall()) install(apk) else askInstallPermission(apk)
                }
            } catch (e: Exception) {
                activity.runOnUiThread { progress.dismiss() }
                toast("下载失败：${e.message ?: "网络问题"}，稍后再试")
            }
        }.start()
    }

    private fun canInstall() = Build.VERSION.SDK_INT < 26 || activity.packageManager.canRequestPackageInstalls()

    private fun askInstallPermission(apk: File) {
        pendingInstall = apk
        AlertDialog.Builder(activity)
            .setTitle("允许安装更新")
            .setMessage("第一次更新需要在系统设置里允许 OpenBizBooks「安装未知应用」，打开后返回即可继续。")
            .setPositiveButton("去设置") { _, _ ->
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
            }
            .setNegativeButton("取消") { _, _ -> pendingInstall = null }
            .show()
    }

    private fun install(apk: File) {
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.files", apk)
        activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        })
    }

    private fun httpGet(url: String): ByteArray {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 10_000
        conn.readTimeout = 60_000
        conn.setRequestProperty("Cache-Control", "no-cache")
        try {
            if (conn.responseCode != 200) throw IllegalStateException("HTTP ${conn.responseCode}")
            return conn.inputStream.use { it.readBytes() }
        } finally {
            conn.disconnect()
        }
    }

    private fun toast(msg: String) = activity.runOnUiThread { Toast.makeText(activity, msg, Toast.LENGTH_LONG).show() }
}
