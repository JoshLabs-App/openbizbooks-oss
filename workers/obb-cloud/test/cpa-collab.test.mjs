// 用途：P1-6 会计协作回归（ZIP 打包、访问审计、老板回复）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createLocalD1 } from "./local-env.mjs";
import { buildZip, crc32, auditCpaAccess, handleCpaCollabOwnerRoutes } from "../src/cpa_collab.js";
const schema = fs.readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
test("zip is a valid store-only archive with crc", () => {
  const zip = buildZip([{ filename: "a.csv", content: "x,y\n1,2\n" }, { filename: "b.md", content: "# hi" }]);
  assert.equal(new DataView(zip.buffer).getUint32(0, true), 0x04034b50);
  const tail = new DataView(zip.buffer, zip.length - 22);
  assert.equal(tail.getUint32(0, true), 0x06054b50);
  assert.equal(tail.getUint16(10, true), 2);
  assert.ok(crc32(new TextEncoder().encode("123456789")) === 0xcbf43926);
});
test("audit + owner reply round-trip", async () => {
  const env = { DB: createLocalD1(schema) };
  const link = { id: "l1", user_id: "usr_x", book_id: "b1" };
  await auditCpaAccess(env, link, "download_zip", "3 files");
  await env.DB.prepare("INSERT INTO cpa_review_notes (id,user_id,book_id,share_link_id,author_name,note,status,created_at) VALUES ('n1','usr_x','b1','l1','CPA','check this','open',1)").run();
  const reply = await handleCpaCollabOwnerRoutes(
    new Request("https://x/v1/cpa/notes/n1/reply", { method: "POST", body: JSON.stringify({ reply: "done" }) }),
    env, "/v1/cpa/notes/n1/reply", { user_id: "usr_x" });
  assert.equal(reply.status, 200);
  const audit = await handleCpaCollabOwnerRoutes(new Request("https://x/v1/cpa/audit?bookId=b1"), env, "/v1/cpa/audit", { user_id: "usr_x" });
  const body = await audit.json();
  assert.equal(body.audit[0].action, "download_zip");
  const row = await env.DB.prepare("SELECT owner_reply FROM cpa_review_notes WHERE id='n1'").first();
  assert.equal(row.owner_reply, "done");
});
