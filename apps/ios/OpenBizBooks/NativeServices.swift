// 用途：iOS 原生端侧语音识别（SFSpeechRecognizer）、Vision 小票拍照 OCR 与 Face ID 生物锁。
import AVFoundation
import LocalAuthentication
import Speech
import SwiftUI
import UIKit
import Vision

// MARK: - On-device speech → text (red line 3: text is shown for confirmation before sending)

final class SpeechService {
    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private(set) var onDevice = false

    func start(locale: Locale, onText: @escaping (String, Bool, String?) -> Void) {
        stop()
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else { onText("", true, "没有语音识别权限：请在 设置 → OpenBizBooks 里打开。"); return }
            AVAudioApplication.requestRecordPermission { granted in
                guard granted else { onText("", true, "没有麦克风权限：请在 设置 → OpenBizBooks 里打开。"); return }
                DispatchQueue.main.async { self.begin(locale: locale, onText: onText) }
            }
        }
    }

    private func begin(locale: Locale, onText: @escaping (String, Bool, String?) -> Void) {
        guard let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(), recognizer.isAvailable else {
            onText("", true, "这台设备现在用不了语音识别。"); return
        }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        onDevice = recognizer.supportsOnDeviceRecognition
        if onDevice { req.requiresOnDeviceRecognition = true } // $0, offline, audio never leaves the phone
        request = req
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            let input = engine.inputNode
            input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buf, _ in req.append(buf) }
            engine.prepare()
            try engine.start()
        } catch {
            onText("", true, "录音启动失败：\(error.localizedDescription)"); stop(); return
        }
        task = recognizer.recognitionTask(with: req) { [weak self] result, error in
            if let result { onText(result.bestTranscription.formattedString, result.isFinal, nil) }
            if error != nil || (result?.isFinal ?? false) { self?.stop() }
        }
    }

    func stop() {
        if engine.isRunning {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
        }
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

// MARK: - Receipt photo → text lines (Vision, on device)

enum ReceiptOCR {
    /// JPEG for Drive: longest side ≤ 2000 px (receipt text stays legible, bridge stays light).
    static func jpeg(_ image: UIImage, maxSide: CGFloat = 2000, quality: CGFloat = 0.85) -> Data? {
        let size = image.size
        let scale = min(1, maxSide / max(size.width, size.height))
        let target = CGSize(width: size.width * scale, height: size.height * scale)
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: target, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: target)) }
        return resized.jpegData(compressionQuality: quality)
    }

    static func read(_ image: UIImage, completion: @escaping ([String]) -> Void) {
        guard let cg = image.cgImage else { completion([]); return }
        let request = VNRecognizeTextRequest { req, _ in
            let obs = (req.results as? [VNRecognizedTextObservation]) ?? []
            // Top-to-bottom reading order (Vision's y origin is at the bottom).
            let lines = obs
                .sorted { $0.boundingBox.midY > $1.boundingBox.midY }
                .compactMap { $0.topCandidates(1).first?.string.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty }
            DispatchQueue.main.async { completion(lines) }
        }
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans", "en-US"]
        request.usesLanguageCorrection = false // keep digits exactly as printed
        let handler = VNImageRequestHandler(cgImage: cg, orientation: CGImagePropertyOrientation(image.imageOrientation))
        DispatchQueue.global(qos: .userInitiated).async {
            do { try handler.perform([request]) } catch { DispatchQueue.main.async { completion([]) } }
        }
    }
}

extension CGImagePropertyOrientation {
    init(_ o: UIImage.Orientation) {
        switch o {
        case .up: self = .up
        case .down: self = .down
        case .left: self = .left
        case .right: self = .right
        case .upMirrored: self = .upMirrored
        case .downMirrored: self = .downMirrored
        case .leftMirrored: self = .leftMirrored
        case .rightMirrored: self = .rightMirrored
        @unknown default: self = .up
        }
    }
}

final class ReceiptPicker: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    private let done: (UIImage?) -> Void
    private var keepAlive: ReceiptPicker?

    init(done: @escaping (UIImage?) -> Void) { self.done = done }

    func controller() -> UIImagePickerController {
        let p = UIImagePickerController()
        p.sourceType = UIImagePickerController.isSourceTypeAvailable(.camera) ? .camera : .photoLibrary
        p.delegate = self
        keepAlive = self
        return p
    }

    func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        picker.dismiss(animated: true)
        done(info[.originalImage] as? UIImage)
        keepAlive = nil
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        picker.dismiss(animated: true)
        done(nil)
        keepAlive = nil
    }
}

// MARK: - Face ID / passcode lock

final class AppLock: ObservableObject {
    @Published var isLocked: Bool

    static var enabled: Bool { UserDefaults.standard.bool(forKey: "obb.appLock") }
    static var available: Bool { LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) }
    static func setEnabled(_ on: Bool) { UserDefaults.standard.set(on && available, forKey: "obb.appLock") }

    init() { isLocked = AppLock.enabled }

    func lockIfEnabled() { if AppLock.enabled { isLocked = true } }

    func unlockIfNeeded() {
        guard isLocked else { return }
        LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "解锁 OpenBizBooks 账本") { ok, _ in
            DispatchQueue.main.async { if ok { self.isLocked = false } }
        }
    }
}

struct LockOverlay: View {
    @ObservedObject var lock: AppLock
    var body: some View {
        ZStack {
            Color(.systemBackground).ignoresSafeArea()
            VStack(spacing: 16) {
                Image(systemName: "lock.fill").font(.system(size: 44)).foregroundStyle(.teal)
                Text("账本已锁定").font(.headline)
                Button("解锁") { lock.unlockIfNeeded() }.buttonStyle(.borderedProminent).tint(.teal)
            }
        }
    }
}
