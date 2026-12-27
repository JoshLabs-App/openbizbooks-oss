// 用途：iOS 离线工作台包托管与静默热更（本地 0ms 秒开 + SHA-256 增量复用 + pending→active 5 秒防变砖看门狗与自动拉黑回退）。
import CryptoKit
import Foundation
import os

final class PackStore {
    static let shared = PackStore()
    static let supportedHostProtocol = 1
    static let prodBase = "https://openbizbooks.com/"
    private static let checkInterval: TimeInterval = 15 * 60
    private static let maxQuarantineEntries = 32
    private static let maxPendingBootAttempts = 2

    private struct ManifestFile: Decodable {
        let path: String
        let sha256: String
        let size: Int
    }

    private struct PackManifest: Decodable {
        let schemaVersion: Int
        let hostProtocol: Int?
        let bundleId: String
        let builtAt: Int64?
        let files: [ManifestFile]
    }

    private struct ActiveRecord: Codable {
        let bundleId: String
        let builtAt: Int64
        let installedOnBuiltinId: String
        var bootAttempts: Int?
    }

    private let log = Logger(subsystem: "com.openbizbooks.app", category: "packstore")
    private let lock = NSLock()
    private let workQueue = DispatchQueue(label: "com.openbizbooks.packstore", qos: .utility)

    private let storeRoot: URL
    private let bundlesRoot: URL
    private let activeFile: URL
    private let pendingFile: URL
    private let quarantineFile: URL
    private let builtinRoot: URL?
    private var builtinId: String = "builtin"
    private var builtinBuiltAt: Int64 = 0

    private var activeRoot: URL?
    private var activeBundleId: String?
    private var activeBuiltAt: Int64 = 0

    private var pendingRoot: URL?
    private var pendingRecord: ActiveRecord?
    private var quarantinedIds: [String] = []

    private(set) var currentBundleId: String = "builtin"
    private var currentBuiltAt: Int64 = 0
    private var lastCheckAt: Date = .distantPast
    private var pendingRollbackNotice: (quarantined: String, fallback: String)?

    var hasPendingTrial: Bool {
        lock.lock()
        defer { lock.unlock() }
        return pendingRoot != nil && pendingRecord != nil
    }

    var pendingBundleId: String? {
        lock.lock()
        defer { lock.unlock() }
        return pendingRecord?.bundleId
    }

    private init() {
        let fm = FileManager.default
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        var root = appSupport.appendingPathComponent("OpenBizBooks/PackStore", isDirectory: true)
        try? fm.createDirectory(at: root, withIntermediateDirectories: true)
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        try? root.setResourceValues(rv)

        self.storeRoot = root
        self.bundlesRoot = root.appendingPathComponent("bundles", isDirectory: true)
        self.activeFile = root.appendingPathComponent("active.json")
        self.pendingFile = root.appendingPathComponent("pending.json")
        self.quarantineFile = root.appendingPathComponent("quarantine_bundles.json")
        self.builtinRoot = Bundle.main.resourceURL?.appendingPathComponent("Web", isDirectory: true)
        try? fm.createDirectory(at: bundlesRoot, withIntermediateDirectories: true)
        bootstrap()
    }

    private func bootstrap() {
        let fm = FileManager.default
        if let bRoot = builtinRoot,
           let raw = try? Data(contentsOf: bRoot.appendingPathComponent("pack-manifest.json")),
           let bm = try? JSONDecoder().decode(PackManifest.self, from: raw) {
            builtinId = bm.bundleId
            builtinBuiltAt = bm.builtAt ?? 0
        }
        currentBundleId = builtinId
        currentBuiltAt = builtinBuiltAt
        loadQuarantine()

        if let raw = try? Data(contentsOf: activeFile),
           let rec = try? JSONDecoder().decode(ActiveRecord.self, from: raw),
           Self.isValidId(rec.bundleId) {
            if rec.bundleId == builtinId || (rec.installedOnBuiltinId != builtinId && builtinBuiltAt >= rec.builtAt) {
                try? fm.removeItem(at: activeFile)
                try? fm.removeItem(at: pendingFile)
                pruneBundles(keeping: [])
                return
            }
            if !quarantinedIds.contains(rec.bundleId),
               let dir = validBundleDir(rec.bundleId, fm: fm) {
                activeRoot = dir
                activeBundleId = rec.bundleId
                activeBuiltAt = rec.builtAt
                currentBundleId = rec.bundleId
                currentBuiltAt = rec.builtAt
            } else {
                try? fm.removeItem(at: activeFile)
            }
        }

        if let raw = try? Data(contentsOf: pendingFile),
           var rec = try? JSONDecoder().decode(ActiveRecord.self, from: raw),
           Self.isValidId(rec.bundleId) {
            if rec.bundleId == builtinId || (rec.installedOnBuiltinId != builtinId && builtinBuiltAt >= rec.builtAt) {
                try? fm.removeItem(at: pendingFile)
            } else if quarantinedIds.contains(rec.bundleId) || (rec.bootAttempts ?? 0) >= Self.maxPendingBootAttempts {
                // Previous cold launch crashed or force-quit before bootHealthy -> auto-quarantine immediately.
                addQuarantineLocked(rec.bundleId)
                try? fm.removeItem(at: pendingFile)
                try? fm.removeItem(at: bundlesRoot.appendingPathComponent(rec.bundleId, isDirectory: true))
                pendingRollbackNotice = (rec.bundleId, currentBundleId)
                log.warning("pack auto-quarantined on bootstrap: \(rec.bundleId, privacy: .public)")
            } else if let dir = validBundleDir(rec.bundleId, fm: fm) {
                rec.bootAttempts = (rec.bootAttempts ?? 0) + 1
                writeRecord(rec, to: pendingFile)
                pendingRoot = dir
                pendingRecord = rec
                currentBundleId = rec.bundleId
                currentBuiltAt = rec.builtAt
            } else {
                try? fm.removeItem(at: pendingFile)
            }
        }

        pruneBundles(keeping: [activeBundleId, pendingRecord?.bundleId].compactMap { $0 })
    }

    /// Resolves `obb://app/<path>` from pending trial bundle first, then active LKG, falling back to `Web/`.
    func resolve(urlPath: String) -> URL? {
        var rel = urlPath
        if rel.isEmpty || rel == "/" { rel = "/app.html" }
        while rel.hasPrefix("/") { rel.removeFirst() }
        guard Self.isSafeRelPath(rel) else { return nil }

        let fm = FileManager.default
        lock.lock()
        let trialRoot = pendingRoot
        let hotRoot = activeRoot
        lock.unlock()

        if let trialRoot, let found = Self.containedFile(root: trialRoot, rel: rel, fm: fm) {
            return found
        }
        if let hotRoot, let found = Self.containedFile(root: hotRoot, rel: rel, fm: fm) {
            return found
        }
        if let builtinRoot, let found = Self.containedFile(root: builtinRoot, rel: rel, fm: fm) {
            return found
        }
        return nil
    }

    /// Marks the start of a WebView page load for a pending trial (increments crash-loop guard).
    func markPendingBootStarted() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard var rec = pendingRecord, pendingRoot != nil else { return false }
        if (rec.bootAttempts ?? 0) == 0 {
            rec.bootAttempts = 1
            pendingRecord = rec
            writeRecord(rec, to: pendingFile)
        }
        return true
    }

    /// Promotes a verified pending bundle to active.json once WebView finishes first render + WASM probe.
    func confirmBootHealthy(bundleId reportedId: String) -> [String: Any]? {
        let fm = FileManager.default
        lock.lock()
        let notice = pendingRollbackNotice
        pendingRollbackNotice = nil
        guard let rec = pendingRecord, let pRoot = pendingRoot else {
            lock.unlock()
            if let notice {
                return [
                    "type": "packRollback",
                    "quarantinedBundleId": notice.quarantined,
                    "bundleId": notice.fallback,
                ]
            }
            return nil
        }
        // Ignore stale bootHealthy emitted by the previous bundle before the pending bundle loaded.
        if !reportedId.isEmpty && reportedId != rec.bundleId {
            lock.unlock()
            return nil
        }
        let promoted = ActiveRecord(bundleId: rec.bundleId, builtAt: rec.builtAt, installedOnBuiltinId: rec.installedOnBuiltinId, bootAttempts: nil)
        writeRecord(promoted, to: activeFile)
        try? fm.removeItem(at: pendingFile)
        activeRoot = pRoot
        activeBundleId = rec.bundleId
        activeBuiltAt = rec.builtAt
        pendingRoot = nil
        pendingRecord = nil
        currentBundleId = rec.bundleId
        currentBuiltAt = rec.builtAt
        lock.unlock()

        pruneBundles(keeping: [rec.bundleId])
        log.info("pack promoted pending -> active: \(rec.bundleId, privacy: .public)")
        if let notice {
            return [
                "type": "packRollback",
                "quarantinedBundleId": notice.quarantined,
                "bundleId": rec.bundleId,
            ]
        }
        return nil
    }

    /// Quarantines the failing pending bundle and immediately reverts resolution to LKG active or builtin.
    func quarantinePendingAndRollback(reason: String) -> (quarantined: String, fallback: String)? {
        let fm = FileManager.default
        lock.lock()
        guard let rec = pendingRecord else {
            lock.unlock()
            return nil
        }
        let badId = rec.bundleId
        addQuarantineLocked(badId)
        try? fm.removeItem(at: pendingFile)
        try? fm.removeItem(at: bundlesRoot.appendingPathComponent(badId, isDirectory: true))
        pendingRoot = nil
        pendingRecord = nil
        let fallbackId = activeBundleId ?? builtinId
        currentBundleId = fallbackId
        currentBuiltAt = activeBundleId != nil ? activeBuiltAt : builtinBuiltAt
        pendingRollbackNotice = (badId, fallbackId)
        lock.unlock()

        pruneBundles(keeping: [activeBundleId].compactMap { $0 })
        log.error("pack quarantined & rolled back: \(badId, privacy: .public) -> \(fallbackId, privacy: .public) (\(reason, privacy: .public))")
        return (badId, fallbackId)
    }

    func check(manual: Bool, completion: (([String: Any]) -> Void)? = nil) {
        workQueue.async { [weak self] in
            guard let self else { return }
            if !manual && Date().timeIntervalSince(self.lastCheckAt) < Self.checkInterval {
                return
            }
            let result = self.performUpdate(manual: manual)
            if let completion {
                DispatchQueue.main.async { completion(result) }
            }
        }
    }

    private func baseURL() -> String {
        #if DEBUG
        if let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first {
            let overrideFile = caches.appendingPathComponent("pack-update-base.txt")
            if let custom = try? String(contentsOf: overrideFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
               !custom.isEmpty {
                return custom.hasSuffix("/") ? custom : custom + "/"
            }
        }
        #endif
        return Self.prodBase
    }

    private func performUpdate(manual: Bool) -> [String: Any] {
        let fm = FileManager.default
        let base = baseURL()
        lock.lock()
        let curId = currentBundleId
        let lkgId = activeBundleId
        let oldHotRoot = pendingRoot ?? activeRoot
        let blocked = Set(quarantinedIds)
        lock.unlock()

        do {
            let manifestData = try fetchBytes(urlString: base + "pack-manifest.json", timeout: 15)
            let remote = try JSONDecoder().decode(PackManifest.self, from: manifestData)
            lastCheckAt = Date()

            guard remote.schemaVersion == 1, Self.isValidId(remote.bundleId), !remote.files.isEmpty else {
                throw NSError(domain: "PackStore", code: 1, userInfo: [NSLocalizedDescriptionKey: "热更清单格式无效"])
            }
            if (remote.hostProtocol ?? 1) > Self.supportedHostProtocol {
                return ["type": "update", "channel": "pack", "status": "latest", "bundleId": curId, "hostUpgradeNeeded": true, "manual": manual]
            }
            if blocked.contains(remote.bundleId) {
                log.warning("pack skipped quarantined bundle: \(remote.bundleId, privacy: .public)")
                if manual {
                    return ["type": "update", "channel": "pack", "status": "error", "bundleId": curId, "message": "该热更包此前启动异常已隔离，等待新版本发布。", "manual": true]
                }
                return ["type": "update", "channel": "pack", "status": "latest", "bundleId": curId, "quarantined": true, "manual": false]
            }
            let remoteBuiltAt = remote.builtAt ?? 0
            if remote.bundleId == curId || (!manual && oldHotRoot == nil && remoteBuiltAt > 0 && remoteBuiltAt < builtinBuiltAt) {
                return ["type": "update", "channel": "pack", "status": "latest", "bundleId": curId, "manual": manual]
            }
            // If remote matches embedded bundle (e.g. rollback to builtin), switch back cleanly with 0 downloads
            if remote.bundleId == builtinId {
                try? fm.removeItem(at: pendingFile)
                try? fm.removeItem(at: activeFile)
                lock.lock()
                pendingRoot = nil
                pendingRecord = nil
                activeRoot = nil
                activeBundleId = nil
                activeBuiltAt = 0
                currentBundleId = builtinId
                currentBuiltAt = builtinBuiltAt
                lock.unlock()
                pruneBundles(keeping: [])
                return ["type": "update", "channel": "pack", "status": "applied", "bundleId": builtinId, "downloadedFiles": 0, "reusedFiles": remote.files.count, "manual": manual]
            }

            let staging = storeRoot.appendingPathComponent("staging-\(UUID().uuidString)", isDirectory: true)
            try fm.createDirectory(at: staging, withIntermediateDirectories: true)
            defer { try? fm.removeItem(at: staging) }

            var downloaded = 0
            var reused = 0
            for item in remote.files {
                guard Self.isSafeRelPath(item.path), item.size >= 0 else {
                    throw NSError(domain: "PackStore", code: 2, userInfo: [NSLocalizedDescriptionKey: "非法文件路径"])
                }
                let expectedSha = item.sha256.lowercased()
                let dest = staging.appendingPathComponent(item.path)
                try fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)

                if let localSource = reusableSource(rel: item.path, size: item.size, sha256: expectedSha, hotRoot: oldHotRoot) {
                    try fm.copyItem(at: localSource, to: dest)
                    reused += 1
                } else {
                    let q = expectedSha.prefix(8)
                    let bytes = try fetchBytes(urlString: "\(base)\(item.path)?v=\(q)", timeout: 35)
                    guard bytes.count == item.size, Self.sha256Hex(bytes) == expectedSha else {
                        throw NSError(domain: "PackStore", code: 3, userInfo: [NSLocalizedDescriptionKey: "文件校验不一致: \(item.path)"])
                    }
                    try bytes.write(to: dest, options: .atomic)
                    downloaded += 1
                }
            }

            guard fm.fileExists(atPath: staging.appendingPathComponent("app.html").path),
                  fm.fileExists(atPath: staging.appendingPathComponent("kernel/obb_core.wasm").path) else {
                throw NSError(domain: "PackStore", code: 4, userInfo: [NSLocalizedDescriptionKey: "核心入口文件缺失"])
            }
            try manifestData.write(to: staging.appendingPathComponent("pack-manifest.json"), options: .atomic)

            let target = bundlesRoot.appendingPathComponent(remote.bundleId, isDirectory: true)
            if fm.fileExists(atPath: target.path) {
                try fm.removeItem(at: target)
            }
            try fm.moveItem(at: staging, to: target)

            // Two-phase promotion: stage into pending.json; active.json (LKG) stays intact until bootHealthy arrives.
            let builtAt = remote.builtAt ?? Int64(Date().timeIntervalSince1970 * 1000)
            let rec = ActiveRecord(bundleId: remote.bundleId, builtAt: builtAt, installedOnBuiltinId: builtinId, bootAttempts: 0)
            writeRecord(rec, to: pendingFile)

            lock.lock()
            pendingRoot = target
            pendingRecord = rec
            currentBundleId = remote.bundleId
            currentBuiltAt = builtAt
            lock.unlock()

            pruneBundles(keeping: [lkgId, remote.bundleId].compactMap { $0 })
            log.info("pack staged pending: \(remote.bundleId, privacy: .public) (dl=\(downloaded), reused=\(reused))")
            return [
                "type": "update",
                "channel": "pack",
                "status": "applied",
                "bundleId": remote.bundleId,
                "pending": true,
                "downloadedFiles": downloaded,
                "reusedFiles": reused,
                "manual": manual,
            ]
        } catch {
            log.error("pack check failed: \(error.localizedDescription, privacy: .public)")
            return [
                "type": "update",
                "channel": "pack",
                "status": "error",
                "bundleId": curId,
                "message": error.localizedDescription,
                "manual": manual,
            ]
        }
    }

    private func validBundleDir(_ id: String, fm: FileManager) -> URL? {
        let dir = bundlesRoot.appendingPathComponent(id, isDirectory: true)
        let entry = dir.appendingPathComponent("app.html")
        let wasm = dir.appendingPathComponent("kernel/obb_core.wasm")
        return (fm.fileExists(atPath: entry.path) && fm.fileExists(atPath: wasm.path)) ? dir : nil
    }

    private func writeRecord(_ rec: ActiveRecord, to file: URL) {
        if let data = try? JSONEncoder().encode(rec) {
            try? data.write(to: file, options: .atomic)
        }
    }

    private func loadQuarantine() {
        if let data = try? Data(contentsOf: quarantineFile),
           let list = try? JSONDecoder().decode([String].self, from: data) {
            quarantinedIds = list.filter { Self.isValidId($0) && $0 != builtinId }
        }
    }

    private func addQuarantineLocked(_ id: String) {
        guard Self.isValidId(id), id != builtinId else { return }
        quarantinedIds.removeAll { $0 == id }
        quarantinedIds.append(id)
        if quarantinedIds.count > Self.maxQuarantineEntries {
            quarantinedIds.removeFirst(quarantinedIds.count - Self.maxQuarantineEntries)
        }
        if let data = try? JSONEncoder().encode(quarantinedIds) {
            try? data.write(to: quarantineFile, options: .atomic)
        }
    }

    private func reusableSource(rel: String, size: Int, sha256: String, hotRoot: URL?) -> URL? {
        let fm = FileManager.default
        for root in [hotRoot, activeRoot, builtinRoot].compactMap({ $0 }) {
            guard let f = Self.containedFile(root: root, rel: rel, fm: fm),
                  let data = try? Data(contentsOf: f),
                  data.count == size,
                  Self.sha256Hex(data) == sha256 else { continue }
            return f
        }
        return nil
    }

    private func pruneBundles(keeping keepIds: [String]) {
        let keep = Set(keepIds)
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(at: bundlesRoot, includingPropertiesForKeys: nil) else { return }
        for item in items where !keep.contains(item.lastPathComponent) {
            try? fm.removeItem(at: item)
        }
    }

    private func fetchBytes(urlString: String, timeout: TimeInterval) throws -> Data {
        guard let url = URL(string: urlString) else {
            throw URLError(.badURL)
        }
        var lastError: Error = URLError(.cannotConnectToHost)
        for attempt in 1...2 {
            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
            req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
            let sem = DispatchSemaphore(value: 0)
            var outData: Data?
            var outErr: Error?
            let task = URLSession.shared.dataTask(with: req) { data, resp, err in
                if let err {
                    outErr = err
                } else if let http = resp as? HTTPURLResponse, http.statusCode != 200 {
                    outErr = NSError(domain: "PackStoreHTTP", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "HTTP \(http.statusCode)"])
                } else {
                    outData = data
                }
                sem.signal()
            }
            task.resume()
            sem.wait()
            if let outData { return outData }
            if let outErr { lastError = outErr }
            if attempt < 2 { Thread.sleep(forTimeInterval: 0.8) }
        }
        throw lastError
    }

    private static func containedFile(root: URL, rel: String, fm: FileManager) -> URL? {
        let stdRoot = root.standardizedFileURL.path
        let file = root.appendingPathComponent(rel).standardizedFileURL
        guard file.path.hasPrefix(stdRoot + "/"), fm.fileExists(atPath: file.path) else { return nil }
        return file
    }

    private static func isValidId(_ s: String) -> Bool {
        guard (4...64).contains(s.count) else { return false }
        return s.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) || $0 == "_" || $0 == "-" }
    }

    private static func isSafeRelPath(_ p: String) -> Bool {
        guard !p.isEmpty, !p.hasPrefix("/"), !p.contains("\\"), !p.contains("\0") else { return false }
        let parts = p.split(separator: "/", omittingEmptySubsequences: false)
        return parts.allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
    }

    private static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
