// 用途：iOS WKWebView 离线包宿主与 window.OBB.native 双向消息桥。
import SwiftUI
import UIKit
import WebKit
import os

let obbLog = Logger(subsystem: "com.openbizbooks.app", category: "shell")

/// Hosts the shared web workbench (apps/web) from the app bundle via the `obb://` scheme so ES
/// modules and the WASM kernel load exactly as in the browser. Native capabilities are exposed
/// through `window.webkit.messageHandlers.obb` and answered with `window.OBB.native.deliver(...)`.
struct WebShell: UIViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(BundleSchemeHandler(), forURLScheme: BundleSchemeHandler.scheme)
        config.websiteDataStore = .default() // IndexedDB ledger persists in the app container
        let ucc = WKUserContentController()
        ucc.add(context.coordinator, name: "obb")
        ucc.add(context.coordinator, name: "obbHaptic")
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0"
        ucc.addUserScript(WKUserScript(
            source: "window.OBB_NATIVE = { platform: 'ios', version: '\(version)' };",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.userContentController = ucc
        config.allowsInlineMediaPlayback = true

        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = true
        web.backgroundColor = UIColor(red: 252.0 / 255.0, green: 252.0 / 255.0, blue: 252.0 / 255.0, alpha: 1.0)
        web.scrollView.backgroundColor = web.backgroundColor
        web.scrollView.contentInsetAdjustmentBehavior = .automatic
        #if DEBUG
        if #available(iOS 16.4, *) { web.isInspectable = true }
        #endif
        web.hideKeyboardAccessoryBar()
        web.navigationDelegate = context.coordinator
        web.uiDelegate = context.coordinator
        context.coordinator.web = web
        context.coordinator.startPackWatcher()
        context.coordinator.armBootWatchdog(timeout: Coordinator.bootWatchdogStartTimeout)
        web.load(URLRequest(url: URL(string: "\(BundleSchemeHandler.scheme)://app/app.html")!))
        return web
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
        private static let allowedExternalSchemes: Set<String> = ["https", "http", "maps", "tel", "mailto"]
        static let bootWatchdogStartTimeout: TimeInterval = 10.0
        static let bootWatchdogFinishTimeout: TimeInterval = 5.0

        weak var web: WKWebView?
        private let speech = SpeechService()
        private let google = GoogleAuth()
        private var fgObserver: NSObjectProtocol?
        private var packTimer: Timer?
        private var bootWatchdog: DispatchWorkItem?

        deinit {
            if let fgObserver { NotificationCenter.default.removeObserver(fgObserver) }
            packTimer?.invalidate()
            bootWatchdog?.cancel()
        }

        func armBootWatchdog(timeout: TimeInterval) {
            bootWatchdog?.cancel()
            bootWatchdog = nil
            guard PackStore.shared.hasPendingTrial else { return }
            _ = PackStore.shared.markPendingBootStarted()
            let item = DispatchWorkItem { [weak self] in
                self?.triggerPendingRollback(reason: "boot_timeout_\(Int(timeout))s")
            }
            bootWatchdog = item
            DispatchQueue.main.asyncAfter(deadline: .now() + timeout, execute: item)
        }

        private func cancelBootWatchdog() {
            bootWatchdog?.cancel()
            bootWatchdog = nil
        }

        private func triggerPendingRollback(reason: String) {
            cancelBootWatchdog()
            guard let res = PackStore.shared.quarantinePendingAndRollback(reason: reason) else { return }
            obbLog.error("watchdog rolled back \(res.quarantined, privacy: .public) -> \(res.fallback, privacy: .public)")
            DispatchQueue.main.async { [weak self] in
                guard let web = self?.web,
                      let url = URL(string: "\(BundleSchemeHandler.scheme)://app/app.html") else { return }
                web.load(URLRequest(url: url))
            }
        }

        func startPackWatcher() {
            let silentPoll: () -> Void = { [weak self] in
                PackStore.shared.check(manual: false) { res in
                    if (res["status"] as? String) == "applied" { self?.deliver(res) }
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: silentPoll)
            fgObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
            ) { _ in silentPoll() }
            packTimer = Timer.scheduledTimer(withTimeInterval: 30 * 60, repeats: true) { _ in silentPoll() }
        }

        func deliver(_ payload: [String: Any]) {
            guard let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8) else { return }
            DispatchQueue.main.async { [weak self] in
                self?.web?.evaluateJavaScript("window.OBB && window.OBB.native && window.OBB.native.deliver(\(json))")
            }
        }

        // MARK: - External navigation & target="_blank" interception

        private func openExternal(_ url: URL) {
            guard let scheme = url.scheme?.lowercased(), Self.allowedExternalSchemes.contains(scheme) else { return }
            if (scheme == "http" || scheme == "https"), (url.host ?? "").isEmpty { return }
            DispatchQueue.main.async {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
        }

        private func openExternal(rawUrl: String) {
            let trimmed = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            let parsed = URL(string: trimmed)
                ?? trimmed.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed).flatMap(URL.init(string:))
            if let url = parsed {
                openExternal(url)
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }
            let scheme = url.scheme?.lowercased() ?? ""
            if (scheme == BundleSchemeHandler.scheme || scheme == "about") && navigationAction.targetFrame != nil {
                decisionHandler(.allow)
                return
            }
            if scheme != BundleSchemeHandler.scheme || navigationAction.targetFrame == nil {
                openExternal(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url {
                openExternal(url)
            }
            return nil
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            if webView.url?.scheme?.lowercased() == BundleSchemeHandler.scheme {
                armBootWatchdog(timeout: Self.bootWatchdogStartTimeout)
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            if webView.url?.scheme?.lowercased() == BundleSchemeHandler.scheme, PackStore.shared.hasPendingTrial {
                armBootWatchdog(timeout: Self.bootWatchdogFinishTimeout)
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            if (error as NSError).code != NSURLErrorCancelled, PackStore.shared.hasPendingTrial {
                triggerPendingRollback(reason: "provisional_nav_failed")
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            if (error as NSError).code != NSURLErrorCancelled, PackStore.shared.hasPendingTrial {
                triggerPendingRollback(reason: "nav_failed")
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            if PackStore.shared.hasPendingTrial {
                triggerPendingRollback(reason: "webcontent_terminated")
            } else {
                webView.reload()
            }
        }

        // MARK: - JS bridge

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            if message.name == "obbHaptic" {
                // 网页层 haptic.mjs：选中 / 轻点 / 成功 / 提醒 四种触感。
                switch (message.body as? String) ?? "tap" {
                case "select": UISelectionFeedbackGenerator().selectionChanged()
                case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
                case "warn": UINotificationFeedbackGenerator().notificationOccurred(.warning)
                default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
                }
                return
            }
            guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
            obbLog.info("bridge message: \(type, privacy: .public)")
            switch type {
            case "stt":
                let lang = (body["lang"] as? String) ?? "zh-CN"
                speech.start(locale: Locale(identifier: lang)) { [weak self] text, isFinal, error in
                    if let error {
                        self?.deliver(["type": "sttError", "message": error])
                    } else {
                        self?.deliver(["type": "stt", "text": text, "final": isFinal, "onDevice": self?.speech.onDevice ?? false])
                    }
                }
            case "sttStop":
                speech.stop()
            case "scanReceipt":
                presentReceiptPicker()
            case "openExternal":
                if let raw = body["url"] as? String {
                    openExternal(rawUrl: raw)
                }
            case "saveFile":
                if let name = body["name"] as? String,
                   let b64 = body["base64"] as? String,
                   let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) {
                    share(data: data, name: name)
                }
            case "setAppLock":
                AppLock.setEnabled((body["on"] as? Bool) ?? false)
                deliver(["type": "appLock", "enabled": AppLock.enabled, "available": AppLock.available])
            case "googleAuth":
                // Web asks for a Drive token: silent refresh when possible, consent sheet otherwise.
                google.anchor = web?.window
                google.accessToken(interactive: (body["interactive"] as? Bool) ?? true) { [weak self] result in
                    switch result {
                    case .success(let (token, expiresIn)):
                        self?.deliver(["type": "googleToken", "accessToken": token, "expiresIn": expiresIn])
                    case .failure(let error):
                        let ns = error as NSError
                        self?.deliver(["type": "googleTokenError", "code": ns.userInfo["code"] as? String ?? "AUTH_FAILED", "message": ns.localizedDescription])
                    }
                }
            case "googleSignOut":
                google.disconnect()
            case "checkUpdate":
                PackStore.shared.check(manual: true) { [weak self] res in
                    self?.deliver(res)
                }
            case "bootHealthy":
                cancelBootWatchdog()
                let reportedId = (body["bundleId"] as? String) ?? ""
                if let notice = PackStore.shared.confirmBootHealthy(bundleId: reportedId) {
                    deliver(notice)
                }
            case "appLockStatus":
                deliver(["type": "appLock", "enabled": AppLock.enabled, "available": AppLock.available])
            case "legacyDb":
                // 旧版 JoshMoney 留在手机里的账本：只读副本 → 网页层对账后带过来（LegacyLedger.swift）。
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    let res = LegacyLedger.read()
                    DispatchQueue.main.async { self?.deliver(res) }
                }
            default:
                break
            }
        }

        private var topController: UIViewController? {
            var c = web?.window?.rootViewController
            while let p = c?.presentedViewController { c = p }
            return c
        }

        private func presentReceiptPicker() {
            DispatchQueue.main.async { [weak self] in
                guard let self, let top = self.topController else { return }
                let picker = ReceiptPicker { image in
                    obbLog.info("picker returned image: \(image != nil, privacy: .public)")
                    guard let image else { self.deliver(["type": "ocr", "cancelled": true]); return }
                    ReceiptOCR.read(image) { lines in
                        obbLog.info("ocr lines: \(lines.count, privacy: .public)")
                        var msg: [String: Any] = ["type": "ocr", "lines": lines, "text": lines.joined(separator: "\n")]
                        // The original goes to the page too, so it can be saved to the owner's Drive.
                        if let jpeg = ReceiptOCR.jpeg(image) {
                            msg["imageBase64"] = jpeg.base64EncodedString()
                            msg["mime"] = "image/jpeg"
                        }
                        self.deliver(msg)
                    }
                }
                top.present(picker.controller(), animated: true)
            }
        }

        private func safeExportName(_ raw: String) -> String {
            let base = raw.split(whereSeparator: { $0 == "/" || $0 == "\\" })
                .last.map(String.init)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")
            var cleaned = String(base.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" })
            while cleaned.contains("..") {
                cleaned = cleaned.replacingOccurrences(of: "..", with: ".")
            }
            while cleaned.hasPrefix(".") {
                cleaned.removeFirst()
            }
            let trimmed = String(cleaned.prefix(120))
            return trimmed.isEmpty ? "openbizbooks-export.bin" : trimmed
        }

        private func share(data: Data, name: String) {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("obb-exports", isDirectory: true)
            let url = dir.appendingPathComponent(safeExportName(name))
            do {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                try data.write(to: url, options: .atomic)
            } catch {
                obbLog.error("saveFile write failed: \(error.localizedDescription, privacy: .public)")
                return
            }
            DispatchQueue.main.async { [weak self] in
                guard let top = self?.topController else { return }
                let vc = UIActivityViewController(activityItems: [url], applicationActivities: nil)
                vc.popoverPresentationController?.sourceView = top.view
                vc.popoverPresentationController?.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY, width: 1, height: 1)
                top.present(vc, animated: true)
            }
        }
    }
}

/// Serves bundled `Web/` files at `obb://app/<path>` with correct MIME types (ES modules + WASM).
final class BundleSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "obb"
    private static let mime: [String: String] = [
        "html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "mjs": "text/javascript; charset=utf-8",
        "css": "text/css; charset=utf-8", "json": "application/json", "webmanifest": "application/manifest+json",
        "wasm": "application/wasm", "svg": "image/svg+xml", "png": "image/png", "webp": "image/webp", "jpg": "image/jpeg", "ico": "image/x-icon",
    ]

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else {
            task.didFailWithError(URLError(.badURL)); return
        }
        guard let file = PackStore.shared.resolve(urlPath: url.path), let data = try? Data(contentsOf: file) else {
            let resp = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/plain"])!
            task.didReceive(resp); task.didReceive(Data("not found".utf8)); task.didFinish(); return
        }
        let type = Self.mime[file.pathExtension.lowercased()] ?? "application/octet-stream"
        let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                   headerFields: ["Content-Type": type, "Content-Length": "\(data.count)", "Cache-Control": "no-store, no-cache"])!
        task.didReceive(resp)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

// MARK: - Hide WKWebView's "∧ ∨ ✓" keyboard bar (the web command bar has its own send button).

extension WKWebView {
    /// Swaps the private content view for a runtime subclass whose `inputAccessoryView` is nil.
    func hideKeyboardAccessoryBar() {
        guard let content = scrollView.subviews.first(where: { String(describing: type(of: $0)).hasPrefix("WKContent") }),
              let base: AnyClass = object_getClass(content) else { return }
        let name = "\(NSStringFromClass(base))_OBBNoAccessory"
        var cls: AnyClass? = NSClassFromString(name)
        if cls == nil, let made = objc_allocateClassPair(base, name, 0) {
            let block: @convention(block) (AnyObject) -> UIView? = { _ in nil }
            let sel = #selector(getter: UIResponder.inputAccessoryView)
            let types = method_getTypeEncoding(class_getInstanceMethod(UIView.self, sel)!)
            class_addMethod(made, sel, imp_implementationWithBlock(block), types)
            objc_registerClassPair(made)
            cls = made
        }
        if let cls { object_setClass(content, cls) }
    }
}
