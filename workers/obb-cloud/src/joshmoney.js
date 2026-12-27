// 用途：云端只读关联与导出老板在 05JoshMoney 的历史账本，供客户端内核迁入。
// JoshMoney 2.x account linking + read-only export (OpenBizBooks side).
//
// JoshMoney stores each synced book in its own D1 (`joshmoney-sync`) as an optional snapshot
// (`books.snapshot_json`, shape { tables: { <table>: [rows] } }) plus OpLog rows after it
// (`ledger_ops`, payload { row, lines | payslips | geocode }). This module folds both into the
// snapshot table shape the kernel's `migrate.joshmoney` consumes. It never writes to JoshMoney.

const ENTITY_TABLE = {
  business: "businesses",
  account: "accounts",
  category: "categories",
  contact: "contacts",
  transaction: "transactions",
  invoice: "invoices",
  bill: "bills",
  pay_run: "pay_runs",
  employee: "employees",
  recurring: "recurring_entries",
  reminder: "book_reminders",
  merchant_rule: "merchant_rules",
  service_item: "invoice_service_items",
  estimate: "estimates",
  fixed_asset: "fixed_assets",
  mileage: "mileage_entries",
  mileage_entry: "mileage_entries",
};

// Child collections that are replaced wholesale with their parent.
const CHILDREN = {
  transaction: [["lines", "transaction_lines", "transaction_id"]],
  invoice: [["lines", "invoice_lines", "invoice_id"]],
  estimate: [["lines", "estimate_lines", "estimate_id"]],
  pay_run: [["payslips", "payslips", "pay_run_id"]],
};

/** Folds snapshot + ordered ops into `{ tables }`. Pure function (also used by local scripts). */
export function foldJoshMoneyBook(snapshotJson, ops) {
  const tables = {};
  const byId = {};
  const put = (table, row) => {
    if (!row || row.id === undefined || row.id === null) return;
    (byId[table] ||= new Map()).set(String(row.id), row);
  };
  const removeWhere = (table, key, value) => {
    const m = byId[table];
    if (!m) return;
    for (const [id, r] of m) if (String(r[key]) === String(value)) m.delete(id);
  };
  let baseSeq = 0;
  if (snapshotJson) {
    const snap = typeof snapshotJson === "string" ? JSON.parse(snapshotJson) : snapshotJson;
    baseSeq = Number(snap.baseSeq || 0);
    for (const [table, rows] of Object.entries(snap.tables || {})) {
      for (const r of rows || []) put(table, r);
    }
  }
  for (const op of ops) {
    if (Number(op.seq) <= baseSeq) continue;
    const table = ENTITY_TABLE[op.entity_type];
    if (!table) continue;
    const payload = typeof op.payload_json === "string" ? JSON.parse(op.payload_json) : op.payload_json || {};
    if (op.operation === "delete") {
      byId[table]?.delete(String(op.entity_id));
      for (const [, childTable, fk] of CHILDREN[op.entity_type] || []) removeWhere(childTable, fk, op.entity_id);
      continue;
    }
    const row = payload.row || payload;
    put(table, row);
    for (const [key, childTable, fk] of CHILDREN[op.entity_type] || []) {
      if (!Array.isArray(payload[key])) continue;
      removeWhere(childTable, fk, row.id);
      for (const child of payload[key]) put(childTable, child);
    }
    if (op.entity_type === "contact" && payload.geocode) put("contact_geocode_cache", { id: row.id, ...payload.geocode });
  }
  for (const [table, m] of Object.entries(byId)) tables[table] = [...m.values()];
  return { tables };
}

/** Finds the JoshMoney user that is the same person as this OpenBizBooks session. */
export async function findJoshMoneyUser(env, session) {
  if (!env.JM_DB) return null;
  const me = await env.DB.prepare("SELECT email, apple_sub, google_sub FROM users WHERE id = ?").bind(session.user_id).first();
  if (!me) return null;
  const clauses = [];
  const binds = [];
  if (me.email) { clauses.push("lower(email) = lower(?)"); binds.push(me.email); }
  if (me.apple_sub) { clauses.push("apple_sub = ?"); binds.push(me.apple_sub); }
  if (me.google_sub) { clauses.push("google_sub = ?"); binds.push(me.google_sub); }
  if (!clauses.length) return null;
  return env.JM_DB.prepare(`SELECT id, email FROM users WHERE ${clauses.join(" OR ")} LIMIT 1`).bind(...binds).first();
}

/** GET /v1/joshmoney/books → list; GET /v1/joshmoney/export?bookId= → { tables } for one book. */
export async function handleJoshMoney(request, env, path, session, json) {
  const user = await findJoshMoneyUser(env, session);
  if (!user) {
    return json({ linked: false, books: [], hint: "No JoshMoney account uses this sign-in. Sign in with the same email (or Apple / Google) you used in JoshMoney." });
  }
  if (path === "/v1/joshmoney/books") {
    const { results } = await env.JM_DB.prepare(
      "SELECT book_id, name, country, currency, head_seq, updated_at FROM books WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC"
    ).bind(user.id).all();
    // 新版里已经有过 jm-<id> 这本账（含后来删掉的）就算带过来了，客户端据此不重复自动导入。
    const { results: mine } = await env.DB.prepare("SELECT book_id FROM books WHERE user_id = ? AND book_id LIKE 'jm-%'").bind(session.user_id).all();
    const already = new Set((mine || []).map((r) => r.book_id));
    const books = [];
    for (const b of results) {
      const n = await env.JM_DB.prepare("SELECT COUNT(*) AS n FROM ledger_ops WHERE user_id = ? AND book_id = ? AND entity_type = 'transaction'").bind(user.id, b.book_id).first();
      books.push({ bookId: b.book_id, name: b.name, country: b.country, currency: b.currency, changes: b.head_seq, transactionVersions: n?.n ?? 0, updatedAt: b.updated_at, imported: already.has(`jm-${b.book_id}`) });
    }
    return json({ linked: true, books });
  }
  if (path === "/v1/joshmoney/export") {
    const bookId = new URL(request.url).searchParams.get("bookId") || "";
    const book = await env.JM_DB.prepare("SELECT book_id, name, snapshot_json FROM books WHERE user_id = ? AND book_id = ? AND deleted_at IS NULL").bind(user.id, bookId).first();
    if (!book) return json({ error: "JoshMoney book not found for this account", code: "JM_BOOK_NOT_FOUND" }, 404);
    const { results: ops } = await env.JM_DB.prepare(
      "SELECT seq, entity_type, entity_id, operation, payload_json FROM ledger_ops WHERE user_id = ? AND book_id = ? ORDER BY seq ASC"
    ).bind(user.id, bookId).all();
    const folded = foldJoshMoneyBook(book.snapshot_json, ops);
    return json({ linked: true, bookId, name: book.name, opCount: ops.length, source: folded });
  }
  return null;
}
