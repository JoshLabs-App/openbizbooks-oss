// 用途：把手机里旧版 JoshMoney 账本文件（SQLite/joshmoney.db）复制一份并从副本读成 JSON 交给网页层，原文件只读不动（D-307）。
import Foundation
import SQLite3

/// 旧版 JoshMoney（RN 1.x / 原生 2.0）把账本存在 `Documents/SQLite/joshmoney.db`。同一应用编号覆盖安装后
/// 这个文件还在，但新版不用它。这里只做一件事：把它**复制一份到临时目录**，从副本里把每张表读成 JSON
/// 交给网页层（网页层按「对账一致才带过来」处理，D-307）。原文件从不打开写入、不移动、不删除。
enum LegacyLedger {
    static func legacyFileURL() -> URL? {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?
            .appendingPathComponent("SQLite", isDirectory: true)
            .appendingPathComponent("joshmoney.db")
    }

    /// 回给网页的消息：没有旧文件 → found=false；读失败 → error（下次启动再试）；否则 tables。
    static func read(from source: URL? = legacyFileURL()) -> [String: Any] {
        let fm = FileManager.default
        guard let source, fm.fileExists(atPath: source.path) else {
            return ["type": "legacyDb", "found": false]
        }
        let dir = fm.temporaryDirectory.appendingPathComponent("obb-legacy-\(UUID().uuidString)", isDirectory: true)
        defer { try? fm.removeItem(at: dir) }
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let copy = dir.appendingPathComponent("joshmoney.db")
            try fm.copyItem(at: source, to: copy)
            // 旧版若在写入中途被杀，会留下日志文件；一并带上，副本才能还原到一致状态。
            for suffix in ["-journal", "-wal", "-shm"] {
                let side = URL(fileURLWithPath: source.path + suffix)
                if fm.fileExists(atPath: side.path) {
                    try fm.copyItem(at: side, to: URL(fileURLWithPath: copy.path + suffix))
                }
            }
            return ["type": "legacyDb", "found": true, "tables": try dump(copy)]
        } catch {
            return ["type": "legacyDb", "found": true, "error": String(describing: error)]
        }
    }

    struct ReadError: Error, CustomStringConvertible { let description: String }

    private static func dump(_ file: URL) throws -> [String: Any] {
        var db: OpaquePointer?
        guard sqlite3_open_v2(file.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db else {
            let msg = db.map { String(cString: sqlite3_errmsg($0)) } ?? "open failed"
            sqlite3_close(db)
            throw ReadError(description: msg)
        }
        defer { sqlite3_close(db) }
        var tables: [String: Any] = [:]
        for name in try rows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").compactMap({ $0["name"] as? String }) {
            let quoted = "\"" + name.replacingOccurrences(of: "\"", with: "\"\"") + "\""
            tables[name] = try rows(db, "SELECT * FROM \(quoted)")
        }
        return tables
    }

    private static func rows(_ db: OpaquePointer, _ sql: String) throws -> [[String: Any]] {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw ReadError(description: String(cString: sqlite3_errmsg(db)))
        }
        defer { sqlite3_finalize(stmt) }
        var out: [[String: Any]] = []
        let n = sqlite3_column_count(stmt)
        while true {
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_DONE { break }
            guard rc == SQLITE_ROW else { throw ReadError(description: String(cString: sqlite3_errmsg(db))) }
            var row: [String: Any] = [:]
            for i in 0..<n {
                let key = String(cString: sqlite3_column_name(stmt, i))
                switch sqlite3_column_type(stmt, i) {
                case SQLITE_INTEGER: row[key] = sqlite3_column_int64(stmt, i)
                case SQLITE_FLOAT:
                    let d = sqlite3_column_double(stmt, i)
                    row[key] = d.isFinite ? d as Any : NSNull()
                case SQLITE_TEXT: row[key] = sqlite3_column_text(stmt, i).map { String(cString: $0) } ?? ""
                default: row[key] = NSNull() // NULL 和二进制列：账目里用不到
                }
            }
            out.append(row)
        }
        return out
    }
}
