// 用途：P1-3 首跑漏斗聚合（无 PII）+ 验证码邮件按语言（英文零中文）回归。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createLocalD1 } from "./local-env.mjs";
import { handleFunnelRoutes, funnelSummary, sanitizeFunnelEvent } from "../src/funnel.js";
import { otpEmailContent } from "../src/auth.js";

const schema = fs.readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const CJK = /[㐀-鿿]/;

test("funnel events aggregate counts only, PII fields dropped", async () => {
  const env = { DB: createLocalD1(schema) };
  const req = new Request("https://cloud.openbizbooks.com/v1/funnel/events", {
    method: "POST",
    body: JSON.stringify({ events: [
      { step: "step_regionTax", lang: "en", regionClass: "BC", email: "a@b.c", amount: 999 },
      { step: "step_regionTax", lang: "en", regionClass: "BC" },
      { step: "meet_done", lang: "zh", regionClass: "ON" },
      { step: "evil_step", lang: "en" },
    ] }),
  });
  const res = await handleFunnelRoutes(req, env, "/v1/funnel/events");
  assert.equal(res.status, 200);
  const day = new Date().toISOString().slice(0, 10);
  const summary = await funnelSummary(env, day);
  assert.deepEqual(summary, [
    { step: "meet_done", lang: "zh", count: 1 },
    { step: "step_regionTax", lang: "en", count: 2 },
  ]);
  assert.equal(sanitizeFunnelEvent({ step: "x" }), null);
});

test("english sign-in email has no Chinese; chinese email unchanged", () => {
  const en = otpEmailContent("123456", "https://cloud.openbizbooks.com/v1/auth/confirm#t=x", "en");
  for (const v of [en.subject, en.text, en.heading, en.button, en.foot]) assert.ok(!CJK.test(v), v);
  assert.match(en.subject, /Confirm sign-in/);
  const zh = otpEmailContent("123456", null, "zh");
  assert.match(zh.subject, /登录验证码/);
});
