import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(here, "../kernel/obb_core.wasm")));
const capsules = JSON.parse(fs.readFileSync(path.join(here, "../kernel/capsules.json"), "utf8"));
const OWNER = { type: "in_app_owner", actor_id: "phone" };
const NOW = "2026-11-21T12:00:00.000Z";

function makeEnv() {
  return {
    DB: createLocalD1(loadSchema(here)),
    BOOKS: createLocalR2(),
    DEV_MODE: "1",
    OBB_WASM: wasm,
    OBB_CAPSULES: capsules,
  };
}

async function req(env, method, url, { token, body, raw, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined && !h["Content-Type"]) h["Content-Type"] = "application/json";
  const payload =
    raw !== undefined
      ? raw
      : body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body);
  const res = await worker.fetch(
    new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: h, body: payload }),
    env
  );
  const ct = res.headers.get("Content-Type") || "";
  const data = ct.includes("json") ? await res.json() : await res.text();
  return { status: res.status, data, headers: res.headers };
}

async function login(env, email = "owner@example.com", deviceId = "phone") {
  const code = (await req(env, "POST", "/v1/auth/request-code", { body: { email } })).data.devCode;
  const r = await req(env, "POST", "/v1/auth/verify-code", {
    body: { email, code, deviceId, deviceName: "Phone", platform: "web" },
  });
  assert.equal(r.status, 200);
  return r.data.token;
}

async function buildSampleLedgerBytes() {
  const k = await ObbKernel.load(wasm, { dbPath: `cpa-test-${Math.random()}.sqlite` });
  const tool = (name, args) =>
    k.call("tools.call", { bookId: "default", name, arguments: args, callerOrigin: OWNER, capsules, now: NOW });

  k.call("book.create", {
    bookId: "default",
    name: "Northstar Consulting",
    legalName: "Northstar Consulting Inc.",
    country: "CA",
    region: "ON",
    currency: "CAD",
    taxRegistered: true,
    openingBankCents: 500000,
    now: NOW,
  });

  const exp = tool("propose_expense", {
    idempotency_key: "cpa-exp-1",
    amount: "113.00",
    merchant: "Staples",
    expense_account: "8810",
    date: "2026-05-10",
  });
  tool("resolve_proposal", { proposal_id: exp.proposalId, decision: "approve" });

  const inc = tool("propose_income_or_payment", {
    idempotency_key: "cpa-inc-1",
    amount: "1130.00",
    customer: "Acme Corp",
    date: "2026-06-15",
  });
  tool("resolve_proposal", { proposal_id: inc.proposalId, decision: "approve" });

  return { bytes: k.exportDb(), expenseProposalId: exp.proposalId };
}

test("CPA Magic Link Read-Only Portal: full lifecycle, strict read-only, notes, revoke & expiry", async () => {
  const env = makeEnv();
  const ownerToken = await login(env, "owner@example.com", "phone");
  const otherToken = await login(env, "other@example.com", "other-phone");

  // Unauthenticated owner endpoints rejected
  assert.equal((await req(env, "POST", "/v1/cpa/links", { body: { bookId: "default", year: 2026 } })).status, 401);
  assert.equal((await req(env, "GET", "/v1/cpa/links")).status, 401);
  assert.equal((await req(env, "GET", "/v1/cpa/notes")).status, 401);

  // Invalid TTL rejected (must be 1..30 days)
  assert.equal(
    (await req(env, "POST", "/v1/cpa/links", { token: ownerToken, body: { bookId: "default", year: 2026, ttlDays: 0 } })).status,
    400
  );
  assert.equal(
    (await req(env, "POST", "/v1/cpa/links", { token: ownerToken, body: { bookId: "default", year: 2026, ttlDays: 31 } })).status,
    400
  );

  // 1. Owner creates a 7-day CPA magic link
  const created = await req(env, "POST", "/v1/cpa/links", {
    token: ownerToken,
    body: { bookId: "default", year: 2026, label: "2026 Year-End Audit" },
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.ok, true);
  assert.equal(created.data.readOnly, true);
  assert.equal(created.data.ttlDays, 7);
  assert.equal(created.data.bookId, "default");
  assert.equal(created.data.year, 2026);
  assert.match(created.data.token, /^cpa_[0-9a-f]{64}$/);
  assert.equal(created.data.url, `/cpa/${created.data.token}`);

  const cpaToken = created.data.token;
  const expectedHash = crypto.createHash("sha256").update(cpaToken).digest("hex");

  // D1 stores ONLY token_hash (never plaintext token)
  const storedRow = await env.DB.prepare("SELECT * FROM cpa_share_links WHERE id = ?").bind(created.data.id).first();
  assert.equal(storedRow.token_hash, expectedHash);
  assert.equal(JSON.stringify(storedRow).includes(cpaToken), false);

  // Listing links omits token and token_hash
  const listed = await req(env, "GET", "/v1/cpa/links", { token: ownerToken });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.links.length, 1);
  assert.equal(listed.data.links[0].active, true);
  assert.equal(listed.data.links[0].token, undefined);
  assert.equal(listed.data.links[0].token_hash, undefined);
  assert.equal(listed.data.links[0].tokenHash, undefined);

  // 2. Before R2 ledger backup is uploaded, CPA portal returns a clear 404 hint
  const noBackupJson = await req(env, "GET", `/cpa/${cpaToken}?format=json`);
  assert.equal(noBackupJson.status, 404);
  assert.equal(noBackupJson.data.code, "NO_CLOUD_BACKUP");
  const noBackupHtml = await req(env, "GET", `/cpa/${cpaToken}`);
  assert.equal(noBackupHtml.status, 404);
  assert.match(noBackupHtml.headers.get("Content-Type"), /text\/html/);
  assert.match(noBackupHtml.data, /No Ledger Backup Yet/i);

  // 3. Owner uploads SQLite backup to R2
  const { bytes } = await buildSampleLedgerBytes();
  const up = await req(env, "PUT", "/v1/books/default/db", { token: ownerToken, raw: bytes });
  assert.equal(up.status, 200);
  const backupShaBefore = up.data.sha256;

  // 4. CPA fetches JSON export bundle (no Bearer token required)
  const cpaJson = await req(env, "GET", `/cpa/${cpaToken}?format=json`);
  assert.equal(cpaJson.status, 200);
  assert.equal(cpaJson.data.ok, true);
  assert.equal(cpaJson.data.readOnly, true);
  assert.equal(cpaJson.data.summary.bookName, "Northstar Consulting");
  assert.equal(cpaJson.data.summary.trialBalance.isBalanced, true);
  assert.equal(cpaJson.data.summary.taxFormName, "CRA T2125");
  assert.equal(cpaJson.data.summary.revenueCents, 100000);
  assert.equal(cpaJson.data.summary.expenseCents, 10000);
  assert.equal(cpaJson.data.summary.netIncomeCents, 90000);
  const filenames = cpaJson.data.files.map((f) => f.filename);
  assert.ok(filenames.includes("trial_balance_2026.csv"));
  assert.ok(filenames.includes("general_ledger_2026.csv"));
  assert.ok(filenames.includes("t2125_summary_2026.csv"));
  assert.ok(filenames.includes("gst_hst_summary_2026.csv"));
  assert.ok(filenames.includes("audit_memo_2026.md"));

  // 5. CPA fetches printable HTML review portal
  const cpaHtml = await req(env, "GET", `/cpa/${cpaToken}`);
  assert.equal(cpaHtml.status, 200);
  assert.match(cpaHtml.headers.get("Content-Type"), /text\/html/);
  assert.equal(cpaHtml.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.match(cpaHtml.data, /Read-Only CPA Portal/);
  assert.match(cpaHtml.data, /Northstar Consulting/);
  assert.match(cpaHtml.data, /Balanced/);
  assert.match(cpaHtml.data, /T2125/);
  assert.match(cpaHtml.data, /trial_balance_2026\.csv/);
  assert.match(cpaHtml.data, /@media print/);

  // 6. CPA downloads CSV & Markdown attachments
  const tbCsv = await req(env, "GET", `/cpa/${cpaToken}/files/trial_balance_2026.csv`);
  assert.equal(tbCsv.status, 200);
  assert.match(tbCsv.headers.get("Content-Type"), /text\/csv/);
  assert.equal(tbCsv.headers.get("Content-Disposition"), 'attachment; filename="trial_balance_2026.csv"');
  assert.match(tbCsv.data, /account_code|Account/i);

  const glCsv = await req(env, "GET", `/cpa/${cpaToken}/files/general_ledger_2026.csv`);
  assert.equal(glCsv.status, 200);
  assert.match(glCsv.data, /Staples/);

  const memoMd = await req(env, "GET", `/cpa/${cpaToken}/files/audit_memo_2026.md`);
  assert.equal(memoMd.status, 200);
  assert.match(memoMd.headers.get("Content-Type"), /text\/markdown/);

  // Non-existent file, path traversal & write verbs rejected on CPA portal
  assert.equal((await req(env, "GET", `/cpa/${cpaToken}/files/does_not_exist.csv`)).status, 404);
  assert.equal((await req(env, "GET", `/cpa/${cpaToken}/files/..%2Fsecret.csv`)).status, 400);
  assert.equal((await req(env, "DELETE", `/cpa/${cpaToken}`)).status, 405);
  assert.equal((await req(env, "PUT", `/cpa/${cpaToken}`)).status, 405);

  // 7. CPA submits a review note (writes only `cpa_review_notes`, never touches R2 or mcp_inbox)
  const noteEmpty = await req(env, "POST", `/cpa/${cpaToken}/notes`, { body: { authorName: "Jane CPA", note: "   " } });
  assert.equal(noteEmpty.status, 400);

  const noteRes = await req(env, "POST", `/cpa/${cpaToken}/notes`, {
    body: { authorName: "Jane Doe, CPA", txId: "tx_staples_01", note: "Please attach itemized Staples receipt PDF." },
  });
  assert.equal(noteRes.status, 200);
  assert.equal(noteRes.data.ok, true);
  assert.equal(noteRes.data.note.status, "open");
  assert.equal(noteRes.data.note.txId, "tx_staples_01");

  // HTML form fallback + XSS escaping
  const formNoteRes = await req(env, "POST", `/cpa/${cpaToken}/notes`, {
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "text/html" },
    body: "authorName=Form+CPA&note=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
  });
  assert.equal(formNoteRes.status, 303);
  const htmlWithNotes = await req(env, "GET", `/cpa/${cpaToken}`);
  assert.equal(htmlWithNotes.status, 200);
  assert.ok(!htmlWithNotes.data.includes("<script>alert(1)</script>"));
  assert.ok(htmlWithNotes.data.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

  // Verify ledger in R2 and mcp_inbox are completely untouched
  const downAfter = await req(env, "GET", "/v1/books/default/db", { token: ownerToken });
  assert.equal(downAfter.headers.get("X-Content-Sha256"), backupShaBefore);
  const inboxAfter = await req(env, "GET", "/v1/books/default/mcp-inbox", { token: ownerToken });
  assert.equal(inboxAfter.data.items.length, 0);

  // 8. Owner reads and resolves the CPA note; other user cannot access or resolve it
  const otherNotes = await req(env, "GET", "/v1/cpa/notes?bookId=default", { token: otherToken });
  assert.equal(otherNotes.data.notes.length, 0);
  assert.equal((await req(env, "POST", `/v1/cpa/notes/${noteRes.data.note.id}/resolve`, { token: otherToken })).status, 404);

  const ownerNotes = await req(env, "GET", "/v1/cpa/notes?bookId=default", { token: ownerToken });
  assert.equal(ownerNotes.status, 200);
  assert.equal(ownerNotes.data.notes.length, 2);
  const targetNote = ownerNotes.data.notes.find((n) => n.id === noteRes.data.note.id);
  assert.equal(targetNote.note, "Please attach itemized Staples receipt PDF.");
  assert.equal(targetNote.status, "open");

  const resolved = await req(env, "POST", `/v1/cpa/notes/${noteRes.data.note.id}/resolve`, { token: ownerToken });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.data.status, "resolved");

  // CPA sees the resolved status
  const cpaAfterResolve = await req(env, "GET", `/cpa/${cpaToken}?format=json`);
  const resolvedNoteOnPortal = cpaAfterResolve.data.notes.find((n) => n.id === noteRes.data.note.id);
  assert.equal(resolvedNoteOnPortal.status, "resolved");

  // 9. Forged token returns 404
  const fakeToken = "cpa_" + "0".repeat(64);
  assert.equal((await req(env, "GET", `/cpa/${fakeToken}?format=json`)).status, 404);
  assert.equal((await req(env, "GET", `/cpa/${fakeToken}`)).status, 404);
  assert.equal((await req(env, "GET", `/cpa/${fakeToken}/files/trial_balance_2026.csv`)).status, 404);
  assert.equal((await req(env, "POST", `/cpa/${fakeToken}/notes`, { body: { note: "hi" } })).status, 404);

  // 10. Owner revokes the link -> CPA gets 410 across all endpoints
  assert.equal((await req(env, "DELETE", `/v1/cpa/links/${created.data.id}`, { token: otherToken })).status, 404);
  const revoked = await req(env, "DELETE", `/v1/cpa/links/${created.data.id}`, { token: ownerToken });
  assert.equal(revoked.status, 200);
  assert.ok(revoked.data.revokedAt > 0);

  const listedAfterRevoke = await req(env, "GET", "/v1/cpa/links", { token: ownerToken });
  assert.equal(listedAfterRevoke.data.links[0].active, false);
  assert.equal(listedAfterRevoke.data.links[0].status, "revoked");

  assert.equal((await req(env, "GET", `/cpa/${cpaToken}?format=json`)).status, 410);
  assert.equal((await req(env, "GET", `/cpa/${cpaToken}`)).status, 410);
  assert.equal((await req(env, "GET", `/cpa/${cpaToken}/files/trial_balance_2026.csv`)).status, 410);
  assert.equal((await req(env, "POST", `/cpa/${cpaToken}/notes`, { body: { note: "after revoke" } })).status, 410);

  // 11. Expired link -> CPA gets 410 across all endpoints
  const link2 = await req(env, "POST", "/v1/cpa/links", {
    token: ownerToken,
    body: { bookId: "default", year: 2026, ttlDays: 1, label: "Short link" },
  });
  assert.equal(link2.status, 200);
  await env.DB.prepare("UPDATE cpa_share_links SET expires_at = ? WHERE id = ?")
    .bind(Date.now() - 1000, link2.data.id)
    .run();

  assert.equal((await req(env, "GET", `/cpa/${link2.data.token}?format=json`)).status, 410);
  assert.equal((await req(env, "GET", `/cpa/${link2.data.token}`)).status, 410);
  assert.equal((await req(env, "GET", `/cpa/${link2.data.token}/files/trial_balance_2026.csv`)).status, 410);
  assert.equal((await req(env, "POST", `/cpa/${link2.data.token}/notes`, { body: { note: "expired" } })).status, 410);

  // 12. Account wipe deletes CPA links and notes
  assert.equal((await req(env, "DELETE", "/v1/account", { token: ownerToken })).status, 200);
  const remLinks = await env.DB.prepare("SELECT COUNT(*) AS n FROM cpa_share_links").first();
  const remNotes = await env.DB.prepare("SELECT COUNT(*) AS n FROM cpa_review_notes").first();
  assert.equal(remLinks.n, 0);
  assert.equal(remNotes.n, 0);
});
