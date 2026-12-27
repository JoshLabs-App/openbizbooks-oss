// 用途：CPA 零账号 Magic Link 只读协作者门户（路由鉴权、只读试算表/明细视图与审阅批注）。

//

import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { freshnessNote, loadFreshness } from "./backup_freshness.js";
import { auditCpaAccess, ensureCpaCollabTables, handleCpaCollabOwnerRoutes, handleCpaZipRoute } from "./cpa_collab.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_TTL_DAYS = 1;
const MAX_TTL_DAYS = 30;
const DEFAULT_TTL_DAYS = 7;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-OBB-Book",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      ...corsHeaders,
    },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken32Bytes() {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return `cpa_${[...buf].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function r2BookKey(userId, bookId) {
  return `users/${userId}/books/${encodeURIComponent(bookId)}.sqlite`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatMoney(cents, currency = "CAD") {
  const n = Number(cents || 0) / 100;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "CAD" }).format(n);
  } catch {
    return `${currency || ""} ${n.toFixed(2)}`.trim();
  }
}

function formatFloatMoney(amount, currency = "CAD") {
  return formatMoney(Math.round(Number(amount || 0) * 100), currency);
}

function formatUtcDate(ms) {
  if (!ms) return "";
  return new Date(Number(ms)).toISOString().slice(0, 10);
}

function formatUtcDateTime(ms) {
  if (!ms) return "";
  return new Date(Number(ms)).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function originFromRequest(request) {
  const u = new URL(request.url);
  return ["localhost", "127.0.0.1"].includes(u.hostname) ? u.origin : `https://${u.host}`;
}

async function resolveOwnerBookId(env, userId, requested) {
  const clean = String(requested || "").trim();
  if (clean) return clean;
  const img = await env.DB.prepare(
    "SELECT book_id FROM book_images WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1"
  ).bind(userId).first();
  if (img?.book_id) return img.book_id;
  const book = await env.DB.prepare(
    "SELECT book_id FROM books WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1"
  ).bind(userId).first();
  return book?.book_id || null;
}

/** Validates a CPA magic link token against D1 (hash-only lookup). */
async function validateShareToken(env, rawToken) {
  const token = String(rawToken || "").trim();
  if (!token) {
    return { error: { status: 404, code: "LINK_NOT_FOUND", message: "CPA share link not found." } };
  }
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT id, user_id, book_id, year, label, expires_at, revoked_at, created_at
     FROM cpa_share_links WHERE token_hash = ?`
  ).bind(tokenHash).first();

  if (!row) {
    return { error: { status: 404, code: "LINK_NOT_FOUND", message: "CPA share link not found." } };
  }
  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    return { error: { status: 410, code: "LINK_REVOKED", message: "This CPA share link has been revoked by the owner." } };
  }
  if (Date.now() > Number(row.expires_at)) {
    return { error: { status: 410, code: "LINK_EXPIRED", message: "This CPA share link has expired." } };
  }
  return { link: row, token };
}

/** Loads the owner's R2 SQLite backup into an isolated WASM kernel and runs read-only `cfo.cpaExport`. */
async function loadCpaBundle(env, link, asOfParam) {
  const obj = await env.BOOKS.get(r2BookKey(link.user_id, link.book_id));
  if (!obj) {
    return { missingBackup: true };
  }
  const bytes = new Uint8Array(await obj.arrayBuffer());
  // P0-6：CPA 链接是外部只读身份，内核绑定外部天花板，只跑固定 cfo.cpaExport。
  const k = await ObbKernel.load(env.OBB_WASM, {
    dbPath: `cpa-${link.user_id}-${link.book_id}-${crypto.randomUUID()}.sqlite`,
    identity: { type: "external_mcp", client_id: "cpa-portal" },
  });
  k.importDb(bytes);
  const asOfDate = /^\d{4}-\d{2}-\d{2}$/.test(String(asOfParam || ""))
    ? String(asOfParam)
    : new Date().toISOString().slice(0, 10);
  const bundle = k.call("cfo.cpaExport", {
    bookId: link.book_id,
    year: Number(link.year),
    asOfDate,
  });
  // P0-2：会计看到的是备份快照，必须标明数据截至何时、有没有更新的记录没进来。
  const freshness = await loadFreshness(env, link.user_id, link.book_id, { meta: obj.customMetadata || {}, uploaded: obj.uploaded || null });
  return { bundle, asOfDate, freshness };
}

async function listNotesForBook(env, userId, bookId, statusFilter = "") {
  await ensureCpaCollabTables(env);
  let sql = `SELECT id, book_id, share_link_id, author_name, tx_id, note, status, created_at, owner_reply, owner_replied_at
             FROM cpa_review_notes WHERE user_id = ?`;
  const binds = [userId];
  if (bookId) {
    sql += " AND book_id = ?";
    binds.push(bookId);
  }
  if (statusFilter === "open" || statusFilter === "resolved") {
    sql += " AND status = ?";
    binds.push(statusFilter);
  }
  sql += " ORDER BY created_at DESC, rowid DESC LIMIT 500";
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return (results || []).map((r) => ({
    id: r.id,
    bookId: r.book_id,
    shareLinkId: r.share_link_id,
    authorName: r.author_name,
    txId: r.tx_id || null,
    note: r.note,
    status: r.status,
    createdAt: Number(r.created_at),
    ownerReply: r.owner_reply || null,
    ownerRepliedAt: r.owner_replied_at ? Number(r.owner_replied_at) : null,
  }));
}

function renderStatusErrorHtml(status, title, message) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — OpenBizBooks CPA Portal</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 48px 20px; }
    .card { max-width: 560px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; box-shadow: 0 1px 3px rgba(15, 23, 42, .06); }
    .code { display: inline-block; font-size: 12px; font-weight: 600; color: #991b1b; background: #fef2f2; border: 1px solid #fecaca; border-radius: 999px; padding: 3px 10px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; line-height: 1.6; color: #475569; margin: 0; }
  </style>
</head>
<body>
  <main class="card">
    <span class="code">HTTP ${status}</span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

function renderCpaPortalHtml({ token, link, bundle, notes, freshness }) {
  const s = bundle.summary;
  const tb = s.trialBalance;
  const af = s.auditFindings;
  const encToken = encodeURIComponent(token);
  const currency = s.currency || "CAD";

  const tbBadge = tb.isBalanced
    ? `<span class="badge badge-ok">Balanced</span>`
    : `<span class="badge badge-warn">Out of Balance</span>`;

  const taxRowsHtml = (s.taxReportLines || []).length
    ? s.taxReportLines
        .map(
          (line) => `<tr>
            <td class="mono">${escapeHtml(line.line)}</td>
            <td>${escapeHtml(line.label)}</td>
            <td class="num">${escapeHtml(formatFloatMoney(line.amount, currency))}</td>
          </tr>`
        )
        .join("")
    : `<tr><td colspan="3" class="muted">No tax schedule lines for ${escapeHtml(s.year)}.</td></tr>`;

  const gstHtml = s.gstHst
    ? `<section class="card">
        <h2>GST / HST Return Summary</h2>
        <div class="grid-4">
          <div class="stat"><div class="stat-label">Line 101 (Sales)</div><div class="stat-val">${escapeHtml(formatFloatMoney(s.gstHst.line101, currency))}</div></div>
          <div class="stat"><div class="stat-label">Line 103 (Collected)</div><div class="stat-val">${escapeHtml(formatFloatMoney(s.gstHst.line103, currency))}</div></div>
          <div class="stat"><div class="stat-label">Line 106 (ITCs)</div><div class="stat-val">${escapeHtml(formatFloatMoney(s.gstHst.line106, currency))}</div></div>
          <div class="stat"><div class="stat-label">Line 109 (Net Tax)</div><div class="stat-val">${escapeHtml(formatFloatMoney(s.gstHst.netTax, currency))}</div></div>
        </div>
      </section>`
    : "";

  const filesHtml = (bundle.files || [])
    .map((f) => {
      const href = `/cpa/${encToken}/files/${encodeURIComponent(f.filename)}`;
      const kb = (new TextEncoder().encode(f.content || "").length / 1024).toFixed(1);
      return `<li class="file-item">
        <div>
          <span class="file-name">${escapeHtml(f.filename)}</span>
          <span class="file-meta">${escapeHtml(f.mimeType)} · ${kb} KB</span>
        </div>
        <a class="btn btn-secondary" href="${href}" download="${escapeHtml(f.filename)}">Download</a>
      </li>`;
    })
    .join("");

  const notesHtml = notes.length
    ? notes
        .map(
          (n) => `<li class="note-item ${n.status === "resolved" ? "note-resolved" : ""}">
            <div class="note-head">
              <strong>${escapeHtml(n.authorName)}</strong>
              ${n.txId ? `<span class="mono tag">Tx: ${escapeHtml(n.txId)}</span>` : ""}
              <span class="badge ${n.status === "resolved" ? "badge-ok" : "badge-open"}">${escapeHtml(n.status)}</span>
              <span class="muted small">${escapeHtml(formatUtcDateTime(n.createdAt))}</span>
            </div>
            <p class="note-body">${escapeHtml(n.note)}</p>${n.ownerReply ? `<p class="note-body"><strong>Owner reply:</strong> ${escapeHtml(n.ownerReply)}</p>` : ""}
          </li>`
        )
        .join("")
    : `<li class="muted" id="notes-empty">No review notes submitted yet.</li>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(s.bookName)} — CPA Read-Only Review (${escapeHtml(s.year)})</title>
  <style>
    :root { --bg:#f8fafc; --card:#ffffff; --border:#e2e8f0; --text:#0f172a; --muted:#64748b; --brand:#0e7660; --ok:#047857; --ok-bg:#ecfdf5; --warn:#b45309; --warn-bg:#fffbeb; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 24px 16px 48px; line-height: 1.5; }
    .wrap { max-width: 960px; margin: 0 auto; display: grid; gap: 16px; }
    .topbar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px 24px; }
    .title { font-size: 22px; font-weight: 700; margin: 0 0 4px; }
    .subtitle { font-size: 13px; color: var(--muted); margin: 0; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px 24px; }
    h2 { font-size: 15px; font-weight: 600; margin: 0 0 14px; display: flex; align-items: center; gap: 8px; }
    .grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 12px; }
    .stat { border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; background: #fcfcfd; }
    .stat-label { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .stat-val { font-size: 17px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .badge { display: inline-block; font-size: 11px; font-weight: 600; padding: 2px 9px; border-radius: 999px; border: 1px solid transparent; text-transform: uppercase; letter-spacing: .03em; }
    .badge-ro { background: #eff6ff; color: #1d4ed8; border-color: #bfdbfe; }
    .badge-ok { background: var(--ok-bg); color: var(--ok); border-color: #a7f3d0; }
    .badge-warn { background: var(--warn-bg); color: var(--warn); border-color: #fde68a; }
    .badge-open { background: #fef3c7; color: #92400e; border-color: #fde68a; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; }
    th { font-size: 12px; color: var(--muted); font-weight: 600; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .muted { color: var(--muted); }
    .small { font-size: 12px; }
    .file-list, .note-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
    .file-item { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 14px; border: 1px solid var(--border); border-radius: 8px; }
    .file-name { font-weight: 600; font-size: 13px; display: block; }
    .file-meta { font-size: 12px; color: var(--muted); }
    .note-item { border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
    .note-resolved { opacity: .72; background: #f8fafc; }
    .note-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 6px; }
    .note-body { margin: 0; font-size: 14px; white-space: pre-wrap; }
    .tag { background: #f1f5f9; padding: 1px 6px; border-radius: 4px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; border-radius: 8px; font-size: 13px; font-weight: 600; padding: 7px 14px; cursor: pointer; text-decoration: none; border: 1px solid var(--border); background: #fff; color: var(--text); }
    .btn-primary { background: var(--brand); color: #fff; border-color: var(--brand); }
    .btn-secondary:hover, .btn:hover { filter: brightness(.97); }
    form.note-form { display: grid; gap: 10px; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--border); }
    .form-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    label { display: grid; gap: 4px; font-size: 12px; font-weight: 600; color: #334155; }
    input, textarea { font: inherit; font-size: 13px; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 8px; width: 100%; }
    textarea { min-height: 76px; resize: vertical; }
    #note-status { font-size: 13px; }
    @media (max-width: 640px) { .form-row { grid-template-columns: 1fr; } }
    @media print {
      body { background: #fff; padding: 0; }
      .no-print { display: none !important; }
      .card, .topbar { border-color: #cbd5e1; box-shadow: none; break-inside: avoid; }
    }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="topbar">
      <div>
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;">
          <span class="badge badge-ro">Read-Only CPA Portal</span>
          ${link.label ? `<span class="small muted">${escapeHtml(link.label)}</span>` : ""}
        </div>
        <h1 class="title">${escapeHtml(s.legalName || s.bookName)} — Tax Year ${escapeHtml(s.year)}</h1>
        <p class="subtitle">
          Book: ${escapeHtml(s.bookName)} (${escapeHtml(s.bookId)}) · ${escapeHtml(s.country)}${s.region ? `/${escapeHtml(s.region)}` : ""} · ${escapeHtml(currency)} · ${escapeHtml(s.legalForm)} · As of ${escapeHtml(s.asOfDate)} · Expires ${escapeHtml(formatUtcDate(link.expires_at))}
        </p>
        <p class="subtitle" style="margin-top:4px;">${escapeHtml(freshnessNote(freshness))}</p>
      </div>
      <div class="actions no-print">
        <button class="btn btn-primary" type="button" onclick="window.print()">Print / Save PDF</button>
        <a class="btn" href="/cpa/${encToken}?format=json">JSON</a>
      </div>
    </header>

    <section class="card">
      <h2>Trial Balance &amp; P&amp;L Overview ${tbBadge}</h2>
      <div class="grid-4">
        <div class="stat"><div class="stat-label">Total Debits</div><div class="stat-val">${escapeHtml(formatMoney(tb.totalDebitsCents, currency))}</div></div>
        <div class="stat"><div class="stat-label">Total Credits</div><div class="stat-val">${escapeHtml(formatMoney(tb.totalCreditsCents, currency))}</div></div>
        <div class="stat"><div class="stat-label">Revenue (${escapeHtml(s.year)})</div><div class="stat-val" style="color:#047857">${escapeHtml(formatMoney(s.revenueCents, currency))}</div></div>
        <div class="stat"><div class="stat-label">Expenses (${escapeHtml(s.year)})</div><div class="stat-val" style="color:#b91c1c">${escapeHtml(formatMoney(s.expenseCents, currency))}</div></div>
        <div class="stat"><div class="stat-label">Net Income</div><div class="stat-val">${escapeHtml(formatMoney(s.netIncomeCents, currency))}</div></div>
        <div class="stat"><div class="stat-label">Posted Transactions</div><div class="stat-val">${escapeHtml(s.transactionsCount)}</div></div>
        <div class="stat"><div class="stat-label">Drive Receipts Linked</div><div class="stat-val">${escapeHtml(s.receiptsWithDriveCount)}</div></div>
        <div class="stat"><div class="stat-label">Unbalanced Entries</div><div class="stat-val">${escapeHtml(tb.unbalancedTransactions)}</div></div>
      </div>
    </section>

    <section class="card">
      <h2>Tax Summary — ${escapeHtml(s.taxFormName)}</h2>
      <table>
        <thead>
          <tr><th>Line</th><th>Description</th><th class="num">Amount</th></tr>
        </thead>
        <tbody>${taxRowsHtml}</tbody>
      </table>
    </section>

    ${gstHtml}

    <section class="card">
      <h2>Audit Readiness Summary</h2>
      <div class="grid-4">
        <div class="stat"><div class="stat-label">Total Exceptions</div><div class="stat-val">${escapeHtml(af.totalIssues)}</div></div>
        <div class="stat"><div class="stat-label">Duplicate Expenses</div><div class="stat-val">${escapeHtml(af.duplicateExpenseCount)}</div></div>
        <div class="stat"><div class="stat-label">Missing Receipts (&ge;$100)</div><div class="stat-val">${escapeHtml(af.missingReceiptCount)}</div></div>
        <div class="stat"><div class="stat-label">Overdue Invoices</div><div class="stat-val">${escapeHtml(af.overdueInvoiceCount)}</div></div>
      </div>
    </section>

    <section class="card">
      <h2>Export Package Files</h2>
      <p><a class="btn btn-primary" href="/cpa/${encToken}/bundle.zip" download>Download all as ZIP</a></p>
      <ul class="file-list">${filesHtml}</ul>
    </section>

    <section class="card" id="notes">
      <h2>CPA Review Notes</h2>
      <ul class="note-list" id="notes-list">${notesHtml}</ul>

      <form class="note-form no-print" id="cpa-note-form" method="POST" action="/cpa/${encToken}/notes">
        <div class="form-row">
          <label>Reviewer Name
            <input name="authorName" required maxlength="120" placeholder="e.g. Jane Doe, CPA" />
          </label>
          <label>Transaction ID (optional)
            <input name="txId" maxlength="120" placeholder="e.g. tx_..." />
          </label>
        </div>
        <label>Review Note
          <textarea name="note" required maxlength="4000" placeholder="Ask for clarification or flag a line item..."></textarea>
        </label>
        <div style="display:flex;align-items:center;gap:12px;">
          <button class="btn btn-primary" type="submit">Submit Review Note</button>
          <span id="note-status" class="muted"></span>
        </div>
      </form>
    </section>
  </main>
  <script>
    (function () {
      var form = document.getElementById("cpa-note-form");
      if (!form || !window.fetch) return;
      form.addEventListener("submit", async function (ev) {
        ev.preventDefault();
        var statusEl = document.getElementById("note-status");
        var fd = new FormData(form);
        statusEl.textContent = "Submitting...";
        try {
          var res = await fetch(form.action, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify({
              authorName: fd.get("authorName"),
              txId: fd.get("txId") || null,
              note: fd.get("note"),
            }),
          });
          var data = await res.json();
          if (!res.ok) {
            statusEl.textContent = data.error || "Failed to submit note.";
            return;
          }
          window.location.reload();
        } catch (err) {
          statusEl.textContent = "Network error submitting note.";
        }
      });
    })();
  </script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Owner Authenticated Routes (`/v1/cpa/...`)
// ---------------------------------------------------------------------------

/** Handles authenticated owner routes for CPA share links and review notes. */
export async function handleCpaOwnerRoutes(request, env, path, session) {
  const collab = await handleCpaCollabOwnerRoutes(request, env, path, session);
  if (collab) return collab;
  const userId = session.user_id;
  const now = Date.now();

  if (path === "/v1/cpa/links" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const bookId = await resolveOwnerBookId(env, userId, body.bookId);
    if (!bookId) {
      return jsonResponse({ error: "bookId is required", code: "INVALID_INPUT" }, 400);
    }

    const year = body.year !== undefined && body.year !== null
      ? Number(body.year)
      : new Date(now).getUTCFullYear();
    if (!Number.isInteger(year) || year < 1900 || year > 2100) {
      return jsonResponse({ error: "year must be an integer between 1900 and 2100", code: "INVALID_INPUT" }, 400);
    }

    const rawTtl = body.ttlDays ?? body.expiresInDays ?? body.days;
    const ttlDays = rawTtl === undefined || rawTtl === null ? DEFAULT_TTL_DAYS : Number(rawTtl);
    if (!Number.isFinite(ttlDays) || ttlDays < MIN_TTL_DAYS || ttlDays > MAX_TTL_DAYS) {
      return jsonResponse({ error: `ttlDays must be between ${MIN_TTL_DAYS} and ${MAX_TTL_DAYS}`, code: "INVALID_TTL" }, 400);
    }

    const label = String(body.label || "").trim().slice(0, 120);
    const id = `cpa_link_${crypto.randomUUID()}`;
    const token = randomToken32Bytes();
    const tokenHash = await sha256Hex(token);
    const expiresAt = now + Math.round(ttlDays * DAY_MS);

    await env.DB.prepare(
      `INSERT INTO cpa_share_links (id, token_hash, user_id, book_id, year, label, expires_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    ).bind(id, tokenHash, userId, bookId, year, label, expiresAt, now).run();

    const url = `/cpa/${token}`;
    const origin = originFromRequest(request);
    return jsonResponse({
      ok: true,
      id,
      token,
      url,
      shareUrl: `${origin}${url}`,
      bookId,
      year,
      label,
      ttlDays,
      expiresAt,
      createdAt: now,
      readOnly: true,
    });
  }

  if (path === "/v1/cpa/links" && request.method === "GET") {
    const reqUrl = new URL(request.url);
    const bookIdFilter = String(reqUrl.searchParams.get("bookId") || "").trim();
    let sql = `SELECT id, book_id, year, label, expires_at, revoked_at, created_at
               FROM cpa_share_links WHERE user_id = ?`;
    const binds = [userId];
    if (bookIdFilter) {
      sql += " AND book_id = ?";
      binds.push(bookIdFilter);
    }
    sql += " ORDER BY created_at DESC, rowid DESC LIMIT 200";
    const { results } = await env.DB.prepare(sql).bind(...binds).all();
    const links = (results || []).map((r) => {
      const revokedAt = r.revoked_at !== null && r.revoked_at !== undefined ? Number(r.revoked_at) : null;
      const expiresAt = Number(r.expires_at);
      const active = !revokedAt && expiresAt > now;
      return {
        id: r.id,
        bookId: r.book_id,
        year: Number(r.year),
        label: r.label,
        expiresAt,
        revokedAt,
        createdAt: Number(r.created_at),
        active,
        status: revokedAt ? "revoked" : expiresAt <= now ? "expired" : "active",
      };
    });
    return jsonResponse({ ok: true, links });
  }

  const revokeMatch = path.match(/^\/v1\/cpa\/links\/([^/]+)$/);
  if (revokeMatch && request.method === "DELETE") {
    const id = decodeURIComponent(revokeMatch[1]);
    const existing = await env.DB.prepare(
      "SELECT id, revoked_at FROM cpa_share_links WHERE id = ? AND user_id = ?"
    ).bind(id, userId).first();
    if (!existing) {
      return jsonResponse({ error: "CPA share link not found", code: "LINK_NOT_FOUND" }, 404);
    }
    const revokedAt = existing.revoked_at ?? now;
    if (!existing.revoked_at) {
      await env.DB.prepare(
        "UPDATE cpa_share_links SET revoked_at = ? WHERE id = ? AND user_id = ?"
      ).bind(revokedAt, id, userId).run();
    }
    return jsonResponse({ ok: true, id, revokedAt: Number(revokedAt) });
  }

  if (path === "/v1/cpa/notes" && request.method === "GET") {
    const reqUrl = new URL(request.url);
    const bookId = String(reqUrl.searchParams.get("bookId") || "").trim();
    const status = String(reqUrl.searchParams.get("status") || "").trim();
    const notes = await listNotesForBook(env, userId, bookId, status);
    return jsonResponse({ ok: true, notes });
  }

  const resolveMatch = path.match(/^\/v1\/cpa\/notes\/([^/]+)\/resolve$/);
  if (resolveMatch && request.method === "POST") {
    const id = decodeURIComponent(resolveMatch[1]);
    const existing = await env.DB.prepare(
      "SELECT id, book_id, status FROM cpa_review_notes WHERE id = ? AND user_id = ?"
    ).bind(id, userId).first();
    if (!existing) {
      return jsonResponse({ error: "Review note not found", code: "NOTE_NOT_FOUND" }, 404);
    }
    await env.DB.prepare(
      "UPDATE cpa_review_notes SET status = 'resolved' WHERE id = ? AND user_id = ?"
    ).bind(id, userId).run();
    return jsonResponse({ ok: true, id, bookId: existing.book_id, status: "resolved" });
  }

  return null;
}

// ---------------------------------------------------------------------------
// Public CPA Read-Only Routes (`/cpa/:token...`)
// ---------------------------------------------------------------------------

async function parseNoteBody(request) {
  const ct = (request.headers.get("Content-Type") || "").toLowerCase();
  if (ct.includes("application/x-www-form-urlencoded")) {
    const raw = await request.text();
    const params = new URLSearchParams(raw);
    return {
      isForm: true,
      authorName: params.get("authorName") ?? params.get("author_name") ?? params.get("author") ?? "",
      txId: params.get("txId") ?? params.get("tx_id") ?? "",
      note: params.get("note") ?? "",
    };
  }
  const body = await request.json().catch(() => null);
  return {
    isForm: false,
    authorName: body?.authorName ?? body?.author_name ?? body?.author ?? "",
    txId: body?.txId ?? body?.tx_id ?? "",
    note: body?.note ?? "",
  };
}

/** Handles unauthenticated read-only CPA magic link requests. */
export async function handleCpaPublicRoutes(request, env, path) {
  if (!path.startsWith("/cpa/")) return null;

  const url = new URL(request.url);
  const format = url.searchParams.get("format");

  const zipRes = await handleCpaZipRoute(request, env, path, url, { validateShareToken, loadCpaBundle, jsonResponse, corsHeaders });
  if (zipRes) return zipRes;

  // GET /cpa/:token/files/:filename
  const fileMatch = path.match(/^\/cpa\/([^/]+)\/files\/([^/]+)$/);
  if (fileMatch) {
    if (request.method !== "GET") {
      return jsonResponse({ error: "Read-only CPA portal: method not allowed" }, 405);
    }
    const auth = await validateShareToken(env, decodeURIComponent(fileMatch[1]));
    if (auth.error) {
      return jsonResponse({ error: auth.error.message, code: auth.error.code }, auth.error.status);
    }
    const requestedFile = decodeURIComponent(fileMatch[2]);
    if (!requestedFile || requestedFile.includes("/") || requestedFile.includes("\\") || requestedFile.includes("..")) {
      return jsonResponse({ error: "Invalid filename" }, 400);
    }
    let loaded;
    try {
      loaded = await loadCpaBundle(env, auth.link, url.searchParams.get("asOf"));
    } catch (e) {
      return jsonResponse({ error: e.message || "Failed to export CPA bundle", code: e.code || "EXPORT_ERROR" }, 500);
    }
    if (loaded.missingBackup) {
      return jsonResponse({ error: "No synced ledger backup found for this book yet.", code: "NO_CLOUD_BACKUP" }, 404);
    }
    const file = (loaded.bundle.files || []).find((f) => f.filename === requestedFile);
    if (!file) {
      return jsonResponse({ error: `File '${requestedFile}' not found in CPA export bundle`, code: "FILE_NOT_FOUND" }, 404);
    }
    await auditCpaAccess(env, auth.link, "download_file", file.filename);
    const safeFilename = file.filename.replace(/["\r\n]/g, "_");
    return new Response(file.content, {
      status: 200,
      headers: {
        "Content-Type": `${file.mimeType || "text/plain"}; charset=utf-8`,
        "Content-Disposition": `attachment; filename="${safeFilename}"`,
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "X-Content-Type-Options": "nosniff",
        ...(loaded.freshness?.backup_at ? { "X-OBB-Backup-At": loaded.freshness.backup_at } : {}),
        ...(loaded.freshness?.seq !== null && loaded.freshness?.seq !== undefined ? { "X-OBB-Backup-Seq": String(loaded.freshness.seq) } : {}),
        ...corsHeaders,
      },
    });
  }

  // POST /cpa/:token/notes
  const notesMatch = path.match(/^\/cpa\/([^/]+)\/notes$/);
  if (notesMatch) {
    if (request.method !== "POST") {
      return jsonResponse({ error: "Read-only CPA portal: method not allowed" }, 405);
    }
    const auth = await validateShareToken(env, decodeURIComponent(notesMatch[1]));
    if (auth.error) {
      return jsonResponse({ error: auth.error.message, code: auth.error.code }, auth.error.status);
    }
    const parsed = await parseNoteBody(request);
    const noteText = String(parsed.note || "").trim().slice(0, 4000);
    if (!noteText) {
      return jsonResponse({ error: "note is required", code: "INVALID_INPUT" }, 400);
    }
    const authorName = String(parsed.authorName || "").trim().slice(0, 120) || "CPA";
    const txIdRaw = String(parsed.txId || "").trim().slice(0, 120);
    const txId = txIdRaw || null;
    const id = `cn_${crypto.randomUUID()}`;
    const now = Date.now();

    await env.DB.prepare(
      `INSERT INTO cpa_review_notes (id, user_id, book_id, share_link_id, author_name, tx_id, note, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`
    ).bind(id, auth.link.user_id, auth.link.book_id, auth.link.id, authorName, txId, noteText, now).run();
    await auditCpaAccess(env, auth.link, "note", authorName);

    const accept = (request.headers.get("Accept") || "").toLowerCase();
    if (parsed.isForm && accept.includes("text/html") && !accept.includes("application/json")) {
      return new Response(null, {
        status: 303,
        headers: { Location: `/cpa/${encodeURIComponent(auth.token)}#notes`, "Cache-Control": "no-store" },
      });
    }

    return jsonResponse({
      ok: true,
      note: {
        id,
        bookId: auth.link.book_id,
        shareLinkId: auth.link.id,
        authorName,
        txId,
        note: noteText,
        status: "open",
        createdAt: now,
      },
    });
  }

  // GET /cpa/:token
  const portalMatch = path.match(/^\/cpa\/([^/]+)$/);
  if (portalMatch) {
    if (request.method !== "GET") {
      return jsonResponse({ error: "Read-only CPA portal: method not allowed" }, 405);
    }
    const auth = await validateShareToken(env, decodeURIComponent(portalMatch[1]));
    if (auth.error) {
      if (format === "json") {
        return jsonResponse({ error: auth.error.message, code: auth.error.code }, auth.error.status);
      }
      const title = auth.error.status === 410 ? "CPA Link Unavailable" : "CPA Link Not Found";
      return htmlResponse(renderStatusErrorHtml(auth.error.status, title, auth.error.message), auth.error.status);
    }

    let loaded;
    try {
      loaded = await loadCpaBundle(env, auth.link, url.searchParams.get("asOf"));
    } catch (e) {
      const msg = e?.message || "Failed to generate CPA export bundle.";
      if (format === "json") {
        return jsonResponse({ error: msg, code: e?.code || "EXPORT_ERROR" }, 500);
      }
      return htmlResponse(renderStatusErrorHtml(500, "Unable to Load Book", msg), 500);
    }

    if (loaded.missingBackup) {
      const msg = "No synced ledger backup found for this book yet. Ask the business owner to sync once in OpenBizBooks.";
      if (format === "json") {
        return jsonResponse({ error: msg, code: "NO_CLOUD_BACKUP" }, 404);
      }
      return htmlResponse(renderStatusErrorHtml(404, "No Ledger Backup Yet", msg), 404);
    }

    const notes = await listNotesForBook(env, auth.link.user_id, auth.link.book_id);
    await auditCpaAccess(env, auth.link, "view_portal", format === "json" ? "json" : "html");
    if (format === "json") {
      const encToken = encodeURIComponent(auth.token);
      return jsonResponse({
        ok: true,
        readOnly: true,
        link: {
          id: auth.link.id,
          bookId: auth.link.book_id,
          year: Number(auth.link.year),
          label: auth.link.label,
          expiresAt: Number(auth.link.expires_at),
          createdAt: Number(auth.link.created_at),
        },
        freshness: loaded.freshness,
        summary: loaded.bundle.summary,
        files: (loaded.bundle.files || []).map((f) => ({
          filename: f.filename,
          mimeType: f.mimeType,
          content: f.content,
          downloadUrl: `/cpa/${encToken}/files/${encodeURIComponent(f.filename)}`,
        })),
        notes,
      });
    }

    return htmlResponse(
      renderCpaPortalHtml({
        token: auth.token,
        link: auth.link,
        bundle: loaded.bundle,
        notes,
        freshness: loaded.freshness,
      }),
      200
    );
  }

  return jsonResponse({ error: "Not Found" }, 404);
}
