import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";

export function createLocalD1(schemaSql) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schemaSql);

  const makeStmt = (sql, bound = []) => ({
    bind(...args) {
      return makeStmt(sql, args.map((v) => (v === undefined ? null : v)));
    },
    async first() {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(...bound);
      return row ? { ...row } : null;
    },
    async all() {
      const stmt = sqlite.prepare(sql);
      const rows = stmt.all(...bound).map((r) => ({ ...r }));
      return { results: rows };
    },
    async run() {
      const stmt = sqlite.prepare(sql);
      const info = stmt.run(...bound);
      return { success: true, meta: { changes: info.changes } };
    },
  });

  return {
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const out = [];
        for (const s of stmts) {
          out.push(await s.run());
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

/** In-memory R2 bucket with the subset of the API the worker uses. */
export function createLocalR2() {
  const store = new Map();
  return {
    store,
    async put(key, bytes, opts = {}) { store.set(key, { bytes: new Uint8Array(bytes), customMetadata: opts.customMetadata || {}, uploaded: new Date() }); },
    async get(key) {
      const o = store.get(key);
      if (!o) return null;
      return { customMetadata: o.customMetadata, async arrayBuffer() { return o.bytes.slice().buffer; } };
    },
    async head(key) { const o = store.get(key); return o ? { customMetadata: o.customMetadata, uploaded: o.uploaded, size: o.bytes.length } : null; },
    async delete(key) { for (const k of Array.isArray(key) ? key : [key]) store.delete(k); },
    // 真 R2 一页最多 1000 个并用 cursor 翻页；这里同样分页，删清理漏页会被测试抓住。
    async list({ prefix = "", cursor, limit = 1000 } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = keys.slice(start, start + limit);
      const truncated = start + limit < keys.length;
      return { truncated, cursor: truncated ? String(start + limit) : undefined, objects: page.map((key) => ({ key, size: store.get(key).bytes.length, uploaded: store.get(key).uploaded, customMetadata: store.get(key).customMetadata })) };
    },
  };
}

export function loadSchema(dir) {
  return fs.readFileSync(`${dir}/../schema.sql`, "utf8");
}
