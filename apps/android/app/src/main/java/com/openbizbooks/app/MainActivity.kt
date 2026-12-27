// 用途：Android 薄原生宿主（WebView 离线壳、端侧 STT、ML Kit 小票 OCR、指纹锁与 Google Drive 授权）。
package com.openbizbooks.app

import android.Manifest
import android.app.AlertDialog
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Base64
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.graphics.Bitmap
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.fragment.app.FragmentActivity
import androidx.webkit.WebViewAssetLoader
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * OpenBizBooks Android host: the shared web workbench + WASM kernel served from APK assets at
 * https://appassets.androidplatform.net/assets/web/ (WebViewAssetLoader gives correct MIME types,
 * so ES modules and WebAssembly load exactly as in a browser). The page talks to native through
 * `window.ObbAndroid.postMessage(json)`; native answers with `window.OBB.native.deliver(obj)`.
 */
class MainActivity : FragmentActivity() {
    companion object {
        private const val LOCAL_ASSET_HOST = "appassets.androidplatform.net"
        private const val APP_ENTRY_URL = "https://appassets.androidplatform.net/assets/web/app.html"
        private const val BOOT_WATCHDOG_START_MS = 10_000L
        private const val BOOT_WATCHDOG_FINISH_MS = 5_000L
        private val ALLOWED_EXTERNAL_SCHEMES = setOf("https", "http", "geo", "maps", "tel", "mailto")
    }

    private lateinit var web: WebView
    private var speech: SpeechRecognizer? = null
    private var photoUri: Uri? = null
    private var locked = false
    private var bootWatchdog: Runnable? = null

    private val packStore by lazy { PackStore(this) }

    private val periodicPackPoll = object : Runnable {
        override fun run() {
            packStore.maybeCheck { if (it.optString("status") == "applied") deliver(it) }
            if (::web.isInitialized) web.postDelayed(this, 30 * 60 * 1000L)
        }
    }

    private val loader by lazy {
        WebViewAssetLoader.Builder()
            .addPathHandler("/assets/web/", packStore)
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
    }

    private val prefs by lazy { getSharedPreferences("obb", MODE_PRIVATE) }
    private val updater by lazy { AppUpdater(this) }

    private val askMic = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        if (ok) startSpeech() else deliver(JSONObject().put("type", "sttError").put("message", "没有麦克风权限：请在系统设置里允许 OpenBizBooks 使用麦克风。"))
    }

    // 网页里的免提语音（getUserMedia）：WebView 默认直接拒绝，之前点「电话」图标永远报「没有麦克风权限」
    private var pendingWebMic: PermissionRequest? = null
    private val askWebMic = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        val req = pendingWebMic; pendingWebMic = null
        if (req != null) { if (ok) req.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else req.deny() }
    }

    private val takePhoto = registerForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = photoUri
        if (ok && uri != null) ocr(uri) else deliver(JSONObject().put("type", "ocr").put("cancelled", true))
    }

    private val pickPhoto = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        if (uris.isNullOrEmpty()) {
            deliver(JSONObject().put("type", "ocr").put("cancelled", true))
        } else {
            ocrBatch(uris, 0)
        }
    }

    // Google Drive (drive.file): Play services AuthorizationClient uses the Android OAuth client of
    // project `openbizbooks` (package + signing SHA-1); Google blocks OAuth inside WebViews.
    private val driveScope = Scope("https://www.googleapis.com/auth/drive.file")

    private val driveConsent = registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { res ->
        runCatching { Identity.getAuthorizationClient(this).getAuthorizationResultFromIntent(res.data) }
            .onSuccess { deliverDriveToken(it) }
            .onFailure { deliver(JSONObject().put("type", "googleTokenError").put("code", "AUTH_FAILED").put("message", it.message ?: "授权被取消")) }
    }

    private fun requestDriveToken(interactive: Boolean) {
        val req = AuthorizationRequest.builder().setRequestedScopes(listOf(driveScope)).build()
        Identity.getAuthorizationClient(this).authorize(req)
            .addOnSuccessListener { result ->
                if (result.hasResolution()) {
                    if (!interactive) {
                        deliver(JSONObject().put("type", "googleTokenError").put("code", "NOT_CONNECTED").put("message", "还没连接 Google Drive"))
                    } else {
                        driveConsent.launch(IntentSenderRequest.Builder(result.pendingIntent!!.intentSender).build())
                    }
                } else {
                    deliverDriveToken(result)
                }
            }
            .addOnFailureListener { deliver(JSONObject().put("type", "googleTokenError").put("code", "AUTH_FAILED").put("message", it.message ?: "Google 授权失败")) }
    }

    private fun deliverDriveToken(result: AuthorizationResult) {
        val token = result.accessToken
        if (token.isNullOrEmpty() || !result.grantedScopes.contains(driveScope.scopeUri)) {
            deliver(JSONObject().put("type", "googleTokenError").put("code", "SCOPE_DENIED").put("message", "没有勾选 Drive 文件权限"))
        } else {
            // AuthorizationClient tokens last about an hour; the page asks again (silently) when expired.
            deliver(JSONObject().put("type", "googleToken").put("accessToken", token).put("expiresIn", 3300))
        }
    }

    @Suppress("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = android.graphics.Color.parseColor("#FCFCFC")
        window.navigationBarColor = android.graphics.Color.parseColor("#FCFCFC")
        androidx.core.view.WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }
        web = WebView(this)
        web.setBackgroundColor(android.graphics.Color.parseColor("#FCFCFC"))
        setContentView(web)
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true // IndexedDB ledger persists in the app's private storage
            allowFileAccess = false
            allowContentAccess = false
        }
        web.addJavascriptInterface(Bridge(), "ObbAndroid")
        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    if (!request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) { request.deny(); return@runOnUiThread }
                    if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                    } else { pendingWebMic = request; askWebMic.launch(Manifest.permission.RECORD_AUDIO) }
                }
            }
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                if (url?.contains(LOCAL_ASSET_HOST) == true) {
                    armBootWatchdog(BOOT_WATCHDOG_START_MS)
                }
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                if (url?.contains(LOCAL_ASSET_HOST) == true && packStore.hasPendingTrial) {
                    armBootWatchdog(BOOT_WATCHDOG_FINISH_MS)
                }
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                super.onReceivedError(view, request, error)
                if (request.isForMainFrame && packStore.hasPendingTrial) {
                    triggerPendingRollback("main_frame_error")
                }
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                cancelBootWatchdog()
                if (packStore.hasPendingTrial) {
                    packStore.quarantinePendingAndRollback("render_process_gone")
                }
                if (!isFinishing && !isDestroyed) recreate()
                return true
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url ?: return false
                if (uri.scheme.equals("https", ignoreCase = true) &&
                    uri.host.equals(LOCAL_ASSET_HOST, ignoreCase = true)
                ) {
                    return false
                }
                if (uri.scheme.equals("about", ignoreCase = true) && !request.isForMainFrame) {
                    return false
                }
                openExternalUri(uri)
                return true
            }
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfigDebug.enabled(this))
        armBootWatchdog(BOOT_WATCHDOG_START_MS)
        web.loadUrl(APP_ENTRY_URL)
        web.postDelayed(periodicPackPoll, 1500)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // 先交给网页：关弹层 / 回上一页 / 首页提示「再按一次退出」；网页不接（或旧页面没有该入口）才走原来的返回
                web.evaluateJavascript("(window.OBB && window.OBB.onNativeBack) ? window.OBB.onNativeBack() : false") { r ->
                    if (r != "true") { if (web.canGoBack()) web.goBack() else finish() }
                }
            }
        })
        locked = appLockEnabled()
    }

    override fun onResume() {
        super.onResume()
        if (locked) unlock()
        packStore.maybeCheck { if (it.optString("status") == "applied") deliver(it) }
        if (BuildConfig.ENABLE_SELF_UPDATE) updater.maybeCheck()
    }

    override fun onStop() {
        super.onStop()
        if (appLockEnabled()) {
            locked = true
            web.visibility = View.INVISIBLE
        }
    }

    override fun onDestroy() {
        cancelBootWatchdog()
        if (::web.isInitialized) web.removeCallbacks(periodicPackPoll)
        speech?.destroy()
        super.onDestroy()
    }

    private fun armBootWatchdog(timeoutMs: Long) {
        cancelBootWatchdog()
        if (!packStore.hasPendingTrial || !::web.isInitialized) return
        packStore.markPendingBootStarted()
        val task = Runnable { triggerPendingRollback("boot_timeout_${timeoutMs}ms") }
        bootWatchdog = task
        web.postDelayed(task, timeoutMs)
    }

    private fun cancelBootWatchdog() {
        bootWatchdog?.let { if (::web.isInitialized) web.removeCallbacks(it) }
        bootWatchdog = null
    }

    private fun triggerPendingRollback(reason: String) {
        cancelBootWatchdog()
        val res = packStore.quarantinePendingAndRollback(reason) ?: return
        if (!isFinishing && !isDestroyed && ::web.isInitialized) {
            web.loadUrl(APP_ENTRY_URL)
        }
    }

    private fun deliver(msg: JSONObject) {
        runOnUiThread { web.evaluateJavascript("window.OBB && window.OBB.native && window.OBB.native.deliver($msg)", null) }
    }

    inner class Bridge {
        @JavascriptInterface
        fun postMessage(json: String) {
            val msg = runCatching { JSONObject(json) }.getOrNull() ?: return
            runOnUiThread {
                when (msg.optString("type")) {
                    "stt" -> {
                        pendingLang = msg.optString("lang", "zh-CN")
                        if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) startSpeech()
                        else askMic.launch(Manifest.permission.RECORD_AUDIO)
                    }
                    "sttStop" -> speech?.stopListening()
                    // 网页切深浅色时同步状态栏 / 导航栏图标明暗（深色下原先是深色图标压在深色底上，看不清时间和电量）
                    "theme" -> {
                        val dark = msg.optBoolean("dark")
                        androidx.core.view.WindowCompat.getInsetsController(window, window.decorView).apply {
                            isAppearanceLightStatusBars = !dark
                            isAppearanceLightNavigationBars = !dark
                        }
                        web.setBackgroundColor(android.graphics.Color.parseColor(if (dark) "#171412" else "#FCFCFC"))
                    }
                    "scanReceipt" -> scanReceipt(msg.optString("source"))
                    "openExternal" -> openExternal(msg.optString("url"))
                    "saveFile" -> saveFile(msg.optString("name", "openbizbooks.sqlite"), msg.optString("base64"))
                    "setAppLock" -> {
                        prefs.edit().putBoolean("appLock", msg.optBoolean("on") && biometricAvailable()).apply()
                        deliverAppLock()
                    }
                    "appLockStatus" -> deliverAppLock()
                    // 旧版 JoshMoney 留在手机里的账本：只读副本 → 网页层对账后带过来（LegacyLedger.kt）。
                    "legacyDb" -> Thread { deliver(LegacyLedger.read(applicationContext)) }.start()
                    "googleAuth" -> requestDriveToken(msg.optBoolean("interactive", true))
                    "checkUpdate" -> packStore.check(manual = true) { res ->
                        // 热更结果先如实回给页面：applied 会刷新，latest / error 由页面提示，
                        // 不再被安装包那句「已经是最新版本」盖掉（Joshu 2026-11-25 踩过）。
                        deliver(res)
                        if (BuildConfig.ENABLE_SELF_UPDATE && res.optString("status") != "applied") {
                            updater.check(manual = false) { apkRes ->
                                if (apkRes.optString("status") == "available") deliver(apkRes)
                            }
                        }
                    }
                    "bootHealthy" -> {
                        cancelBootWatchdog()
                        val notice = packStore.confirmBootHealthy(msg.optString("bundleId", ""))
                        if (notice != null) deliver(notice)
                    }
                    "googleSignOut" -> Unit // revoke from Google account settings; tokens are short-lived
                }
            }
        }
    }

    // ---------------------------------------------------------------- external links (maps / phone / mail / browser)

    private fun openExternal(rawUrl: String) {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return
        val uri = runCatching { Uri.parse(trimmed) }.getOrNull() ?: return
        openExternalUri(uri)
    }

    private fun openExternalUri(uri: Uri) {
        val scheme = uri.scheme?.lowercase() ?: return
        if (scheme !in ALLOWED_EXTERNAL_SCHEMES) return
        if ((scheme == "http" || scheme == "https") && uri.host.isNullOrBlank()) return
        if (scheme != "http" && scheme != "https" && uri.schemeSpecificPart.isNullOrBlank()) return
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
    }

    // ---------------------------------------------------------------- speech (on-device when available)

    private var pendingLang = "zh-CN"

    // forceStandard：本机离线识别没有该语言包（错误 12 / 13，中文常见）时，退回系统标准识别服务（需联网，但能听懂）
    private fun startSpeech(forceStandard: Boolean = false) {
        speech?.destroy()
        val onDevice = !forceStandard && Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(this)
        speech = if (onDevice) SpeechRecognizer.createOnDeviceSpeechRecognizer(this) else SpeechRecognizer.createSpeechRecognizer(this)
        if (!onDevice && !SpeechRecognizer.isRecognitionAvailable(this)) {
            deliver(JSONObject().put("type", "sttError").put("message", "这台设备没有可用的语音识别服务。"))
            return
        }
        speech?.setRecognitionListener(object : RecognitionListener {
            override fun onPartialResults(b: Bundle) = emit(b, false)
            override fun onResults(b: Bundle) = emit(b, true)
            override fun onError(error: Int) {
                if (onDevice && (error == 12 || error == 13)) { runOnUiThread { startSpeech(forceStandard = true) }; return }
                if (error != SpeechRecognizer.ERROR_CLIENT) deliver(JSONObject().put("type", "sttError").put("code", error).put("message", if (error == 6 || error == 7) "没听清，请再说一次。" else "语音识别出错（$error），请再说一次。"))
            }
            override fun onReadyForSpeech(p: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(v: Float) {}
            override fun onBufferReceived(b: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onEvent(t: Int, p: Bundle?) {}
            private fun emit(b: Bundle, final: Boolean) {
                val text = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: return
                deliver(JSONObject().put("type", "stt").put("text", text).put("final", final).put("onDevice", onDevice))
            }
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, pendingLang)
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, onDevice)
        speech?.startListening(intent)
    }

    // ---------------------------------------------------------------- receipt photo / gallery → ML Kit OCR

    private fun launchCameraReceipt() {
        if (packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            val dir = File(cacheDir, "receipts").apply { mkdirs() }
            val file = File(dir, "receipt-${System.currentTimeMillis()}.jpg")
            photoUri = FileProvider.getUriForFile(this, "${packageName}.files", file)
            takePhoto.launch(photoUri!!)
        } else {
            pickPhoto.launch("image/*")
        }
    }

    private fun scanReceipt(source: String = "") {
        val mode = source.trim().lowercase()
        if (mode == "gallery") {
            pickPhoto.launch("image/*")
            return
        }
        if (mode == "camera") {
            launchCameraReceipt()
            return
        }
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            pickPhoto.launch("image/*")
            return
        }
        if (isFinishing || isDestroyed) return
        var chosen = false
        val deliverCancelled = {
            if (!chosen) {
                chosen = true
                deliver(JSONObject().put("type", "ocr").put("cancelled", true))
            }
        }
        AlertDialog.Builder(this)
            .setTitle("添加小票")
            .setItems(arrayOf("拍照", "从相册选小票（可多选）")) { _, which ->
                chosen = true
                if (which == 0) launchCameraReceipt() else pickPhoto.launch("image/*")
            }
            .setNegativeButton("取消") { _, _ -> deliverCancelled() }
            .setOnCancelListener { deliverCancelled() }
            .show()
    }

    private fun ocrBatch(uris: List<Uri>, index: Int) {
        if (index >= uris.size) return
        ocr(uris[index], index, uris.size) {
            if (index + 1 < uris.size) ocrBatch(uris, index + 1)
        }
    }

    private fun ocr(uri: Uri, batchIndex: Int = 0, batchTotal: Int = 1, onDone: (() -> Unit)? = null) {
        val image = runCatching { InputImage.fromFilePath(this, uri) }.getOrNull()
        if (image == null) {
            deliver(JSONObject().put("type", "ocr").put("lines", JSONArray()).put("batchIndex", batchIndex).put("batchTotal", batchTotal))
            onDone?.invoke()
            return
        }
        TextRecognition.getClient(ChineseTextRecognizerOptions.Builder().build()) // covers Chinese + Latin
            .process(image)
            .addOnSuccessListener { result ->
                val lines = result.textBlocks.flatMap { it.lines }
                    .sortedBy { it.boundingBox?.top ?: 0 }
                    .map { it.text.trim() }
                    .filter { it.isNotEmpty() }
                val msg = JSONObject()
                    .put("type", "ocr")
                    .put("lines", JSONArray(lines))
                    .put("text", lines.joinToString("\n"))
                    .put("batchIndex", batchIndex)
                    .put("batchTotal", batchTotal)
                receiptJpeg(uri)?.let { msg.put("imageBase64", Base64.encodeToString(it, Base64.NO_WRAP)).put("mime", "image/jpeg") }
                deliver(msg)
                onDone?.invoke()
            }
            .addOnFailureListener {
                deliver(JSONObject().put("type", "ocr").put("lines", JSONArray()).put("batchIndex", batchIndex).put("batchTotal", batchTotal))
                onDone?.invoke()
            }
    }

    /** JPEG for Drive: longest side ≤ 2000 px, quality 85 (receipt text stays legible). */
    private fun receiptJpeg(uri: Uri): ByteArray? = runCatching {
        val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        contentResolver.openInputStream(uri)?.use { android.graphics.BitmapFactory.decodeStream(it, null, bounds) }
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= 2000) sample *= 2
        val bmp = contentResolver.openInputStream(uri)?.use {
            android.graphics.BitmapFactory.decodeStream(it, null, android.graphics.BitmapFactory.Options().apply { inSampleSize = sample })
        } ?: return null
        val scale = minOf(1f, 2000f / maxOf(bmp.width, bmp.height))
        val scaled = if (scale < 1f) android.graphics.Bitmap.createScaledBitmap(bmp, (bmp.width * scale).toInt(), (bmp.height * scale).toInt(), true) else bmp
        java.io.ByteArrayOutputStream().also { scaled.compress(android.graphics.Bitmap.CompressFormat.JPEG, 85, it) }.toByteArray()
    }.getOrNull()

    // ---------------------------------------------------------------- export via share sheet

    private fun safeExportName(rawName: String): String {
        val base = rawName.substringAfterLast('/').substringAfterLast('\\').trim()
        val cleaned = base.replace(Regex("[^A-Za-z0-9._-]"), "_")
            .replace(Regex("\\.{2,}"), ".")
            .trimStart('.')
        return if (cleaned.isEmpty()) "openbizbooks-export.bin" else cleaned.take(120)
    }

    private fun exportMimeType(fileName: String): String = when (fileName.substringAfterLast('.', "").lowercase()) {
        "html", "htm" -> "text/html"
        "csv" -> "text/csv"
        "pdf" -> "application/pdf"
        "json" -> "application/json"
        "txt" -> "text/plain"
        else -> "application/octet-stream"
    }

    private fun saveFile(name: String, base64: String) {
        if (base64.isBlank()) return
        val bytes = runCatching { Base64.decode(base64, Base64.DEFAULT) }.getOrNull() ?: return
        val safeName = safeExportName(name)
        val dir = File(cacheDir, "exports").apply { mkdirs() }
        val file = runCatching { File(dir, safeName).apply { writeBytes(bytes) } }.getOrNull() ?: return
        val uri = runCatching { FileProvider.getUriForFile(this, "${packageName}.files", file) }.getOrNull() ?: return
        val send = Intent(Intent.ACTION_SEND)
            .setType(exportMimeType(safeName))
            .putExtra(Intent.EXTRA_STREAM, uri)
            .putExtra(Intent.EXTRA_SUBJECT, safeName)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newRawUri(safeName, uri)
        runCatching { startActivity(Intent.createChooser(send, "导出文件")) }
    }

    // ---------------------------------------------------------------- biometric / device-credential lock

    private val authenticators = BiometricManager.Authenticators.BIOMETRIC_WEAK or BiometricManager.Authenticators.DEVICE_CREDENTIAL

    private fun biometricAvailable() =
        BiometricManager.from(this).canAuthenticate(authenticators) == BiometricManager.BIOMETRIC_SUCCESS

    private fun appLockEnabled() = prefs.getBoolean("appLock", false)

    private fun deliverAppLock() =
        deliver(JSONObject().put("type", "appLock").put("enabled", appLockEnabled()).put("available", biometricAvailable()))

    private fun unlock() {
        web.visibility = View.INVISIBLE
        val prompt = BiometricPrompt(this, ContextCompat.getMainExecutor(this), object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                locked = false
                web.visibility = View.VISIBLE
            }
            override fun onAuthenticationError(code: Int, msg: CharSequence) {
                if (code == BiometricPrompt.ERROR_USER_CANCELED || code == BiometricPrompt.ERROR_NEGATIVE_BUTTON) finish()
            }
        })
        prompt.authenticate(
            BiometricPrompt.PromptInfo.Builder()
                .setTitle("解锁 OpenBizBooks 账本")
                .setAllowedAuthenticators(authenticators)
                .build()
        )
    }
}

/** Debuggable builds allow Chrome DevTools inspection of the WebView. */
internal object BuildConfigDebug {
    fun enabled(context: android.content.Context) =
        (context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
}
