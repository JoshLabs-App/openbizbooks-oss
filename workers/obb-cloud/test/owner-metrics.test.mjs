// obb-cloud owner metrics & pending resolve tests
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { createLocalD1, createLocalR2, loadSchema } from "./local-env.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

function makeEnv() {
  return {
    DB: createLocalD1(loadSchema(here)),
    BOOKS: createLocalR2(),
    DEV_MODE: "1",
    OWNER_METRICS_TOKEN: "obb-owner-secret-token",
  };
}

async function req(env, method, url, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await worker.fetch(
    new Request(`https://cloud.openbizbooks.local${url}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    env,
  );
  const ct = res.headers.get("Content-Type") || "";
  const data = ct.includes("json") ? await res.json() : await res.text();
  return { status: res.status, data };
}

test("owner metrics & pending resolve enforce 404 auth, expose autoOptimize, and filter dismissed updates", async () => {
  const env = makeEnv();
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO evolution_issues
       (issue_hash, status, kind, redacted_request, active_probes_json, target_domain, hit_count, created_at, updated_at)
     VALUES (?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind("iss_auto_1", "solver_out_of_scope", "这个是收入，不是支出", "[]", "self-evolve", 2, now - 1000, now - 1000)
    .run();

  await env.DB.prepare(
    `INSERT INTO evolution_issues
       (issue_hash, status, kind, redacted_request, active_probes_json, target_domain, hit_count, created_at, updated_at)
     VALUES (?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind("iss_pr_1", "solver_out_of_scope", "HST 退税科目调整", "[]", "tax-and-payroll", 1, now - 2000, now - 2000)
    .run();

  // Unauthorized returns 404
  assert.equal((await req(env, "GET", "/api/owner/metrics")).status, 404);
  assert.equal((await req(env, "GET", "/api/owner/metrics", { token: "wrong-token" })).status, 404);
  assert.equal((await req(env, "POST", "/api/owner/pending/resolve", { body: { id: "iss_auto_1" } })).status, 404);
  assert.equal((await req(env, "POST", "/api/owner/pending/resolve", { token: "wrong-token", body: { id: "iss_auto_1" } })).status, 404);

  const metrics = await req(env, "GET", "/api/owner/metrics", { token: env.OWNER_METRICS_TOKEN });
  assert.equal(metrics.status, 200);
  const byId = Object.fromEntries(metrics.data.pending.map((p) => [p.id, p]));
  assert.equal(byId.iss_auto_1.autoOptimize, true);
  assert.equal(byId.iss_auto_1.resolvable, true);
  assert.match(byId.iss_auto_1.optimizeInstruction, /iss_auto_1/);
  assert.match(byId.iss_auto_1.optimizeInstruction, /这个是收入，不是支出/);
  assert.equal(byId.iss_pr_1.autoOptimize, false);
  assert.equal(byId.iss_pr_1.resolvable, true);

  // Resolve shipped
  const resShipped = await req(env, "POST", "/api/owner/pending/resolve", {
    token: env.OWNER_METRICS_TOKEN,
    body: { id: "iss_auto_1", resolution: "shipped", version: "abc1234", note: "Bibi shipped" },
  });
  assert.equal(resShipped.status, 200);
  assert.equal(resShipped.data.ok, true);
  assert.equal(resShipped.data.status, "shipped");
  assert.equal(resShipped.data.resolution, "shipped");

  // Resolve dismissed
  const resDismissed = await req(env, "POST", "/api/owner/pending/resolve", {
    token: env.OWNER_METRICS_TOKEN,
    body: { id: "iss_pr_1", resolution: "dismissed", note: "主人忽略" },
  });
  assert.equal(resDismissed.status, 200);
  assert.equal(resDismissed.data.resolution, "dismissed");

  // Metrics pending should now be empty
  const afterMetrics = await req(env, "GET", "/api/owner/metrics", { token: env.OWNER_METRICS_TOKEN });
  assert.equal(afterMetrics.data.pending.length, 0);

  // check-updates should only return shipped (not dismissed)
  const devCode = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data.devCode;
  const authToken = (
    await req(env, "POST", "/v1/auth/verify-code", {
      body: { email: "owner@example.com", code: devCode, deviceId: "dev1", deviceName: "Test", platform: "web" },
    })
  ).data.token;

  const chk = await req(env, "POST", "/v1/evolve/issues/check-updates", {
    token: authToken,
    body: { issueHashes: ["iss_auto_1", "iss_pr_1"] },
  });
  assert.equal(chk.status, 200);
  assert.deepEqual(
    chk.data.shipped.map((s) => s.issueHash),
    ["iss_auto_1"],
  );
});

test("POST /v1/evolve/issues forwards realtime ingest to BIBI_API when configured", async () => {
  const bibiCalls = [];
  const env = makeEnv();
  env.BIBI_API = {
    async fetch(url, init) {
      bibiCalls.push({
        url,
        method: init.method,
        auth: init.headers?.Authorization,
        body: JSON.parse(init.body),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  };

  const devCode = (await req(env, "POST", "/v1/auth/request-code", { body: { email: "owner@example.com" } })).data.devCode;
  const authToken = (
    await req(env, "POST", "/v1/auth/verify-code", {
      body: { email: "owner@example.com", code: devCode, deviceId: "dev2", deviceName: "Test", platform: "web" },
    })
  ).data.token;

  const post = await req(env, "POST", "/v1/evolve/issues", {
    token: authToken,
    body: {
      piiStripped: true,
      kind: "solver_out_of_scope",
      redactedRequest: "导出年度汇总表格卡住",
      activeProbes: [],
      clientPackId: "pack-2026",
    },
  });
  assert.equal(post.status, 200);
  assert.equal(bibiCalls.length, 1);
  assert.equal(bibiCalls[0].url, "https://feedback.joshlabs.app/api/ingest/issue");
  assert.equal(bibiCalls[0].auth, `Bearer ${env.OWNER_METRICS_TOKEN}`);
  assert.equal(bibiCalls[0].body.app, "openbizbooks");
  assert.equal(bibiCalls[0].body.autoOptimize, true);
  assert.equal(bibiCalls[0].body.clientVersion, "pack-2026");
  assert.doesNotMatch(bibiCalls[0].body.instruction, /严禁修改|crates\/|auth\.js|schema\.sql/);
});
