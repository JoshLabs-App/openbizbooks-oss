// 用途：Android 离线工作台包托管与静默热更（本地 0ms 秒开 + SHA-256 增量复用 + pending→active 5 秒防变砖看门狗与自动拉黑回退）。
package com.openbizbooks.app

import android.content.Context
import android.os.Handler
import android.util.Log
import android.os.Looper
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors

class PackStore(private val context: Context) : WebViewAssetLoader.PathHandler {
    companion object {
        const val SUPPORTED_HOST_PROTOCOL = 1
        const val PROD_BASE = "https://openbizbooks.com/"
        private const val CHECK_EVERY_MS = 15 * 60 * 1000L
        private const val MAX_QUARANTINE_ENTRIES = 32
        private const val MAX_PENDING_BOOT_ATTEMPTS = 2
        private const val TAG = "ObbPackStore"

        private val MIME = mapOf(
            "html" to "text/html",
            "js" to "text/javascript",
            "mjs" to "text/javascript",
            "css" to "text/css",
            "json" to "application/json",
            "webmanifest" to "application/manifest+json",
            "wasm" to "application/wasm",
            "svg" to "image/svg+xml",
            "png" to "image/png",
            "webp" to "image/webp",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "ico" to "image/x-icon",
        )
        private val TEXT_EXTS = setOf("html", "js", "mjs", "css", "json", "webmanifest", "svg")
    }

    private data class BundleRecord(
        val bundleId: String,
        val builtAt: Long,
        val installedOnBuiltinId: String,
        val bootAttempts: Int = 0,
    )

    private val lock = Any()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val storeRoot = File(context.filesDir, "pack_store").apply { mkdirs() }
    private val bundlesRoot = File(storeRoot, "bundles").apply { mkdirs() }
    private val activeFile = File(storeRoot, "active.json")
    private val pendingFile = File(storeRoot, "pending.json")
    private val quarantineFile = File(storeRoot, "quarantine_bundles.json")

    private var builtinId = "builtin"
    private var builtinBuiltAt = 0L

    @Volatile private var activeDir: File? = null
    @Volatile private var activeBundleId: String? = null
    @Volatile private var activeBuiltAt: Long = 0L

    @Volatile private var pendingDir: File? = null
    @Volatile private var pendingRecord: BundleRecord? = null
    private val quarantinedIds = mutableListOf<String>()
    private var pendingRollbackNotice: Pair<String, String>? = null

    @Volatile var currentBundleId: String = "builtin"
        private set
    @Volatile private var lastCheckMs: Long = 0L

    val hasPendingTrial: Boolean
        get() = synchronized(lock) { pendingDir != null && pendingRecord != null }

    init {
        bootstrap()
    }

    private fun bootstrap() {
        runCatching {
            val raw = context.assets.open("web/pack-manifest.json").use { it.readBytes().decodeToString() }
            val bm = JSONObject(raw)
            builtinId = bm.optString("bundleId", "builtin")
            builtinBuiltAt = bm.optLong("builtAt", 0L)
        }
        currentBundleId = builtinId
        loadQuarantineLocked()

        readRecord(activeFile)?.let { rec ->
            if (rec.bundleId == builtinId || (rec.installedOnBuiltinId != builtinId && builtinBuiltAt >= rec.builtAt)) {
                activeFile.delete()
                pendingFile.delete()
                pruneBundles(emptySet())
                return
            }
            val dir = validBundleDir(rec.bundleId)
            if (dir != null && rec.bundleId !in quarantinedIds) {
                activeDir = dir
                activeBundleId = rec.bundleId
                activeBuiltAt = rec.builtAt
                currentBundleId = rec.bundleId
            } else {
                activeFile.delete()
            }
        }

        readRecord(pendingFile)?.let { rec ->
            if (rec.bundleId == builtinId || (rec.installedOnBuiltinId != builtinId && builtinBuiltAt >= rec.builtAt)) {
                pendingFile.delete()
            } else if (rec.bundleId in quarantinedIds || rec.bootAttempts >= MAX_PENDING_BOOT_ATTEMPTS) {
                addQuarantineLocked(rec.bundleId)
                pendingFile.delete()
                File(bundlesRoot, rec.bundleId).deleteRecursively()
                pendingRollbackNotice = rec.bundleId to currentBundleId
                Log.w(TAG, "auto-quarantined failing pending bundle on bootstrap: ${rec.bundleId}")
            } else {
                val dir = validBundleDir(rec.bundleId)
                if (dir != null) {
                    val bumped = rec.copy(bootAttempts = rec.bootAttempts + 1)
                    writeRecord(bumped, pendingFile)
                    pendingDir = dir
                    pendingRecord = bumped
                    currentBundleId = rec.bundleId
                } else {
                    pendingFile.delete()
                }
            }
        }

        pruneBundles(listOfNotNull(activeBundleId, pendingRecord?.bundleId).toSet())
    }

    override fun handle(path: String): WebResourceResponse? {
        var rel = path
        if (rel.isEmpty() || rel == "/") rel = "app.html"
        while (rel.startsWith("/")) rel = rel.substring(1)
        if (!isSafeRelPath(rel)) return null

        val stream: InputStream = openFromDir(pendingDir, rel)
            ?: openFromDir(activeDir, rel)
            ?: openFromBuiltin(rel)
            ?: return null
        val ext = rel.substringAfterLast('.', "").lowercase()
        val mime = MIME[ext] ?: "application/octet-stream"
        val encoding = if (ext in TEXT_EXTS) "utf-8" else null
        return WebResourceResponse(
            mime,
            encoding,
            200,
            "OK",
            mapOf("Cache-Control" to "no-store, no-cache"),
            stream
        )
    }

    fun markPendingBootStarted(): Boolean = synchronized(lock) {
        val rec = pendingRecord ?: return false
        if (pendingDir == null) return false
        if (rec.bootAttempts == 0) {
            val bumped = rec.copy(bootAttempts = 1)
            pendingRecord = bumped
            writeRecord(bumped, pendingFile)
        }
        true
    }

    fun confirmBootHealthy(reportedId: String): JSONObject? {
        val promotedId: String?
        val notice: Pair<String, String>?
        synchronized(lock) {
            notice = pendingRollbackNotice
            pendingRollbackNotice = null
            val rec = pendingRecord
            val pDir = pendingDir
            if (rec == null || pDir == null) {
                return notice?.let { (badId, fallbackId) ->
                    JSONObject().put("type", "packRollback")
                        .put("quarantinedBundleId", badId)
                        .put("bundleId", fallbackId)
                }
            }
            if (reportedId.isNotEmpty() && reportedId != rec.bundleId) {
                return null
            }
            writeRecord(rec.copy(bootAttempts = 0), activeFile)
            pendingFile.delete()
            activeDir = pDir
            activeBundleId = rec.bundleId
            activeBuiltAt = rec.builtAt
            pendingDir = null
            pendingRecord = null
            currentBundleId = rec.bundleId
            promotedId = rec.bundleId
        }
        if (promotedId != null) {
            pruneBundles(setOf(promotedId))
            Log.i(TAG, "promoted pending -> active: $promotedId")
        }
        return notice?.let { (badId, fallbackId) ->
            JSONObject().put("type", "packRollback")
                .put("quarantinedBundleId", badId)
                .put("bundleId", promotedId ?: fallbackId)
        }
    }

    fun quarantinePendingAndRollback(reason: String): Pair<String, String>? {
        val result: Pair<String, String>
        val keepId: String?
        synchronized(lock) {
            val rec = pendingRecord ?: return null
            val badId = rec.bundleId
            addQuarantineLocked(badId)
            pendingFile.delete()
            File(bundlesRoot, badId).deleteRecursively()
            pendingDir = null
            pendingRecord = null
            val fallbackId = activeBundleId ?: builtinId
            currentBundleId = fallbackId
            pendingRollbackNotice = badId to fallbackId
            keepId = activeBundleId
            result = badId to fallbackId
        }
        pruneBundles(listOfNotNull(keepId).toSet())
        Log.e(TAG, "quarantined & rolled back ${result.first} -> ${result.second} ($reason)")
        return result
    }

    fun maybeCheck(onResult: ((JSONObject) -> Unit)?) {
        if (System.currentTimeMillis() - lastCheckMs < CHECK_EVERY_MS) return
        check(manual = false, onResult = onResult)
    }

    fun check(manual: Boolean, onResult: ((JSONObject) -> Unit)?) {
        worker.execute {
            if (!manual && System.currentTimeMillis() - lastCheckMs < CHECK_EVERY_MS) return@execute
            val res = performUpdate(manual)
            if (onResult != null) {
                mainHandler.post { onResult(res) }
            }
        }
    }

    private fun baseURL(): String {
        val f = File(context.cacheDir, "pack-update-base.txt")
        if (BuildConfigDebug.enabled(context) && f.isFile) {
            val custom = f.readText().trim()
            if (custom.isNotEmpty()) return if (custom.endsWith("/")) custom else "$custom/"
        }
        return PROD_BASE
    }

    private fun performUpdate(manual: Boolean): JSONObject {
        val base = baseURL()
        val curId: String
        val lkgId: String?
        val oldHot: File?
        val blocked: Set<String>
        synchronized(lock) {
            curId = currentBundleId
            lkgId = activeBundleId
            oldHot = pendingDir ?: activeDir
            blocked = quarantinedIds.toSet()
        }

        return try {
            val manifestBytes = fetchBytes(base + "pack-manifest.json", 15_000)
            val remote = JSONObject(manifestBytes.decodeToString())
            Log.i(TAG, "manifest ${remote.optString("version")} ${remote.optString("bundleId")} current=$curId manual=$manual")
            lastCheckMs = System.currentTimeMillis()

            val schema = remote.optInt("schemaVersion", 0)
            val remoteId = remote.optString("bundleId", "")
            val files = remote.optJSONArray("files")
            if (schema != 1 || !isValidId(remoteId) || files == null || files.length() == 0) {
                throw IllegalStateException("热更清单格式无效")
            }
            if (remote.optInt("hostProtocol", 1) > SUPPORTED_HOST_PROTOCOL) {
                return JSONObject().put("type", "update").put("channel", "pack")
                    .put("status", "latest").put("bundleId", curId)
                    .put("hostUpgradeNeeded", true).put("manual", manual)
            }
            if (remoteId in blocked) {
                Log.w(TAG, "skipping quarantined bundle $remoteId")
                return if (manual) {
                    JSONObject().put("type", "update").put("channel", "pack")
                        .put("status", "error").put("bundleId", curId)
                        .put("message", "该热更包此前启动异常已隔离，等待新版本发布。").put("manual", true)
                } else {
                    JSONObject().put("type", "update").put("channel", "pack")
                        .put("status", "latest").put("bundleId", curId)
                        .put("quarantined", true).put("manual", false)
                }
            }
            val remoteBuiltAt = remote.optLong("builtAt", 0L)
            if (remoteId == curId || (!manual && oldHot == null && remoteBuiltAt in 1 until builtinBuiltAt)) {
                return JSONObject().put("type", "update").put("channel", "pack")
                    .put("status", "latest").put("bundleId", curId).put("manual", manual)
            }
            if (remoteId == builtinId) {
                synchronized(lock) {
                    pendingFile.delete()
                    activeFile.delete()
                    pendingDir = null
                    pendingRecord = null
                    activeDir = null
                    activeBundleId = null
                    activeBuiltAt = 0L
                    currentBundleId = builtinId
                }
                pruneBundles(emptySet())
                return JSONObject().put("type", "update").put("channel", "pack")
                    .put("status", "applied").put("bundleId", builtinId)
                    .put("downloadedFiles", 0).put("reusedFiles", files.length()).put("manual", manual)
            }

            val staging = File(storeRoot, "staging-${UUID.randomUUID()}")
            staging.mkdirs()
            try {
                var downloaded = 0
                var reused = 0
                for (i in 0 until files.length()) {
                    val item = files.getJSONObject(i)
                    val rel = item.getString("path")
                    val expectedSha = item.getString("sha256").lowercase()
                    val size = item.getInt("size")
                    if (!isSafeRelPath(rel) || size < 0) throw IllegalStateException("非法文件路径: $rel")

                    val dest = File(staging, rel)
                    dest.parentFile?.mkdirs()

                    val localBytes = reusableBytes(rel, size, expectedSha, oldHot)
                    if (localBytes != null) {
                        dest.writeBytes(localBytes)
                        reused++
                    } else {
                        val q = expectedSha.take(8)
                        val dl = fetchBytes("$base$rel?v=$q", 35_000)
                        if (dl.size != size || sha256Hex(dl) != expectedSha) {
                            throw IllegalStateException("文件校验不一致: $rel")
                        }
                        dest.writeBytes(dl)
                        downloaded++
                    }
                }

                if (!File(staging, "app.html").isFile || !File(staging, "kernel/obb_core.wasm").isFile) {
                    throw IllegalStateException("核心入口文件缺失")
                }
                File(staging, "pack-manifest.json").writeBytes(manifestBytes)

                val target = File(bundlesRoot, remoteId)
                if (target.exists()) target.deleteRecursively()
                if (!staging.renameTo(target)) {
                    staging.copyRecursively(target, overwrite = true)
                    staging.deleteRecursively()
                }

                // Two-phase promotion: write pending.json only; active.json (LKG) stays intact until bootHealthy arrives.
                val builtAt = remote.optLong("builtAt", System.currentTimeMillis())
                val rec = BundleRecord(remoteId, builtAt, builtinId, bootAttempts = 0)
                writeRecord(rec, pendingFile)

                synchronized(lock) {
                    pendingDir = target
                    pendingRecord = rec
                    currentBundleId = remoteId
                }
                pruneBundles(listOfNotNull(lkgId, remoteId).toSet())
                Log.i(TAG, "staged pending $remoteId (downloaded=$downloaded reused=$reused)")

                JSONObject().put("type", "update").put("channel", "pack")
                    .put("status", "applied").put("bundleId", remoteId).put("pending", true)
                    .put("downloadedFiles", downloaded).put("reusedFiles", reused)
                    .put("manual", manual)
            } finally {
                if (staging.exists()) staging.deleteRecursively()
            }
        } catch (e: Exception) {
            Log.w(TAG, "pack update failed: ${e.message}")
            JSONObject().put("type", "update").put("channel", "pack")
                .put("status", "error").put("bundleId", curId)
                .put("message", e.message ?: "network").put("manual", manual)
        }
    }

    private fun validBundleDir(id: String): File? {
        val dir = File(bundlesRoot, id)
        return if (File(dir, "app.html").isFile && File(dir, "kernel/obb_core.wasm").isFile) dir else null
    }

    private fun readRecord(file: File): BundleRecord? {
        if (!file.isFile) return null
        val rec = runCatching { JSONObject(file.readText()) }.getOrNull() ?: return null
        val id = rec.optString("bundleId", "")
        if (!isValidId(id)) return null
        return BundleRecord(
            bundleId = id,
            builtAt = rec.optLong("builtAt", 0L),
            installedOnBuiltinId = rec.optString("installedOnBuiltinId", ""),
            bootAttempts = rec.optInt("bootAttempts", 0),
        )
    }

    private fun writeRecord(rec: BundleRecord, file: File) {
        val obj = JSONObject()
            .put("bundleId", rec.bundleId)
            .put("builtAt", rec.builtAt)
            .put("installedOnBuiltinId", rec.installedOnBuiltinId)
            .put("bootAttempts", rec.bootAttempts)
        val tmp = File(storeRoot, "${file.name}.tmp")
        tmp.writeText(obj.toString())
        if (!tmp.renameTo(file)) {
            file.writeText(obj.toString())
            tmp.delete()
        }
    }

    private fun loadQuarantineLocked() {
        quarantinedIds.clear()
        if (!quarantineFile.isFile) return
        val arr = runCatching { JSONArray(quarantineFile.readText()) }.getOrNull() ?: return
        for (i in 0 until arr.length()) {
            val id = arr.optString(i, "")
            if (isValidId(id) && id != builtinId && id !in quarantinedIds) quarantinedIds.add(id)
        }
    }

    private fun addQuarantineLocked(id: String) {
        if (!isValidId(id) || id == builtinId) return
        quarantinedIds.remove(id)
        quarantinedIds.add(id)
        while (quarantinedIds.size > MAX_QUARANTINE_ENTRIES) quarantinedIds.removeAt(0)
        val arr = JSONArray()
        quarantinedIds.forEach { arr.put(it) }
        val tmp = File(storeRoot, "${quarantineFile.name}.tmp")
        tmp.writeText(arr.toString())
        if (!tmp.renameTo(quarantineFile)) {
            quarantineFile.writeText(arr.toString())
            tmp.delete()
        }
    }

    private fun openFromDir(root: File?, rel: String): InputStream? {
        if (root == null) return null
        val rootCanon = runCatching { root.canonicalPath }.getOrNull() ?: return null
        val f = File(root, rel)
        val fCanon = runCatching { f.canonicalPath }.getOrNull() ?: return null
        if (!fCanon.startsWith(rootCanon + File.separator) || !f.isFile) return null
        return runCatching { FileInputStream(f) }.getOrNull()
    }

    private fun openFromBuiltin(rel: String): InputStream? =
        runCatching { ByteArrayInputStream(context.assets.open("web/$rel").use { it.readBytes() }) }.getOrNull()

    private fun reusableBytes(rel: String, size: Int, sha256: String, hotRoot: File?): ByteArray? {
        for (root in listOfNotNull(hotRoot, activeDir).distinct()) {
            val f = File(root, rel)
            if (f.isFile && f.length() == size.toLong()) {
                val b = runCatching { f.readBytes() }.getOrNull()
                if (b != null && sha256Hex(b) == sha256) return b
            }
        }
        val assetBytes = runCatching { context.assets.open("web/$rel").use { it.readBytes() } }.getOrNull()
        if (assetBytes != null && assetBytes.size == size && sha256Hex(assetBytes) == sha256) {
            return assetBytes
        }
        return null
    }

    private fun pruneBundles(keepIds: Set<String>) {
        bundlesRoot.listFiles()?.forEach { dir ->
            if (dir.name !in keepIds) dir.deleteRecursively()
        }
    }

    private fun fetchBytes(url: String, readTimeoutMs: Int): ByteArray {
        var lastErr: Exception? = null
        for (attempt in 1..2) {
            var current = url
            try {
                var hops = 0
                while (true) {
                    val conn = URL(current).openConnection() as HttpURLConnection
                    conn.connectTimeout = 15_000
                    conn.readTimeout = readTimeoutMs
                    conn.useCaches = false
                    conn.instanceFollowRedirects = false
                    conn.setRequestProperty("Cache-Control", "no-cache")
                    val code = conn.responseCode
                    if (code in 300..399) {
                        // Workers 静态资产会把 /app.html 307 到 /app；Android 的 HttpURLConnection 不跟 307，
                        // 所以自己跟（最多 3 跳），否则整包热更会在第一个 html 上放弃。
                        val location = conn.getHeaderField("Location")
                        conn.disconnect()
                        if (location.isNullOrBlank() || hops >= 3) throw IllegalStateException("HTTP $code")
                        current = URL(URL(current), location).toString()
                        hops++
                        continue
                    }
                    if (code !in 200..299) throw IllegalStateException("HTTP $code")
                    val bytes = conn.inputStream.use { it.readBytes() }
                    conn.disconnect()
                    return bytes
                }
            } catch (e: Exception) {
                lastErr = e
                Log.w(TAG, "fetch failed ($url): ${e.message}")
            }
            if (attempt < 2) Thread.sleep(800)
        }
        throw lastErr ?: IllegalStateException("network")
    }

    private fun isValidId(s: String): Boolean =
        s.length in 4..64 && s.all { it.isLetterOrDigit() || it == '_' || it == '-' }

    private fun isSafeRelPath(p: String): Boolean {
        if (p.isEmpty() || p.startsWith("/") || p.contains('\\') || p.contains('\u0000')) return false
        return p.split('/').all { it.isNotEmpty() && it != "." && it != ".." }
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}
