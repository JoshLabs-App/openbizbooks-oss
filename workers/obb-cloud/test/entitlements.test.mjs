// 用途：P1-5 权益基础设施回归（默认 free 不收费、限额可配置、用量展示）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createLocalD1 } from "./local-env.mjs";
import { loadPlans, planForUser, aiDailyLimit, handleEntitlementRoutes } from "../src/entitlements.js";
const schema = fs.readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
test("default plan is free-to-start, no price, AI 300/day", async () => {
  const env = { DB: createLocalD1(schema) };
  const plan = await planForUser(env, "usr_x");
  assert.equal(plan.id, "free"); assert.equal(plan.price, null);
  assert.equal(await aiDailyLimit(env, "usr_x"), 300);
  assert.equal(await aiDailyLimit(env, "eval-ci"), 5000);
});
test("limits configurable via env without code change; bad config falls back", async () => {
  const env = { DB: createLocalD1(schema), ENTITLEMENTS_JSON: JSON.stringify({ free: { limits: { aiCallsPerDay: 50 } }, pro: { price: null, limits: { aiCallsPerDay: 2000 } } }) };
  assert.equal(await aiDailyLimit(env, "usr_x"), 50);
  assert.equal(loadPlans({ ENTITLEMENTS_JSON: "{bad" }).free.limits.aiCallsPerDay, 300);
  await env.DB.prepare("INSERT INTO user_plans (user_id, plan, updated_at) VALUES ('usr_p','pro',1)").run();
  assert.equal((await planForUser(env, "usr_p")).id, "pro");
});
test("entitlements endpoint returns plan + usage, requires session", async () => {
  const env = { DB: createLocalD1(schema) };
  const day = new Date().toISOString().slice(0, 10);
  await env.DB.prepare("INSERT INTO ai_usage (user_id, day, calls) VALUES ('usr_x', ?, 7)").bind(day).run();
  const res = await handleEntitlementRoutes(new Request("https://x/v1/entitlements"), env, "/v1/entitlements", { user_id: "usr_x" });
  const body = await res.json();
  assert.equal(body.billing, "free_to_start"); assert.equal(body.usage.aiCallsToday, 7);
  const anon = await handleEntitlementRoutes(new Request("https://x/v1/entitlements"), env, "/v1/entitlements", null);
  assert.equal(anon.status, 401);
});
