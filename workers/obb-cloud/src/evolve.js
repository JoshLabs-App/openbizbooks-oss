// 用途：云端 AI 自进化引擎（两级渐进工具寻址路由、L2 对话合成五合一胶囊+WASM 六重沙盒自愈校验、零隐私进化遥测与架构师 RFC）。

import { ObbKernel } from "../kernel/obb-kernel.mjs";
import { buildOptimizeInstruction, PR_ONLY_DOMAINS } from "./owner_metrics.js";
import { aiRateLimitedBody, replyLangInstruction, resolveReplyLang, t } from "./reply_lang.js";

const DEFAULT_L2_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

async function sha256Short(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].slice(0, 10).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const CAPSULE_SYNTH_PROMPT = [
  "You are the OpenBizBooks Declarative Capsule Architect. Turn the business owner's workflow need into a 5-in-1 declarative bookkeeping capsule (`obb.capsule-vm/v1`).",
  "Output ONLY one valid JSON object with keys: {\"manifest\": {...}, \"schema\": {...}, \"tools\": [...], \"probes\": [...], \"views\": {...}, \"sampleArgs\": {...}}.",
  "Strict Kernel Invariants:",
  "1. `manifest`: {\"id\": \"mod-<slug>\", \"name\": \"<中文名称>\", \"summary\": \"<一句话中文用途>\", \"kind\": \"feature\", \"version\": \"0.1.0\", \"parts\": [\"schema.json\",\"tools.json\",\"probes.json\",\"views.json\"]}.",
  "2. `schema.docTypes.<doc_type>`: {\"docPrefix\": \"<3-letter>\", \"taxable\": bool, \"colorRole\": \"income_green\"|\"expense_red\"|\"neutral\", \"issueOnApprove\": bool, \"fields\": {\"<field>\": {\"type\": \"string\"|\"money\"|\"bps\"|\"integer\", \"required\": bool, \"label\": \"<中文标签>\", \"default\"?: any}}, \"formulas\": {\"subtotal_cents\": \"<expr>\", \"tax_cents\": \"<expr>\", \"total_cents\": \"<expr>\"}}.",
  "   - Every `money` field `<f>` automatically exposes integer cents variable `<f>_cents`. Allowed formula ops ONLY: integer literals, variables, `add(a,b)`, `sub(a,b)`, `bps(base,rate_bps)`, `tax(base)`, `max(a,b)`, `min(a,b)`.",
  "3. `schema.posting.<doc_type>.issue`: {\"debit\": [{\"account\": \"<code>\", \"amount\": \"<formula_or_var>\", \"description\": \"...\"}], \"credit\": [...]}.",
  "   - CRITICAL: Sum of `debit` MUST strictly equal sum of `credit` in integer cents! Allowed standard accounts ONLY: 1000(Bank), 1100(AR), 1200(ITC), 2000(Card), 2100(AP/Deposits), 2200(SalesTax), 3000(Equity), 4000(Revenue), 8523(Meals), 8810(Supplies), 8811(Software), 9281(Vehicle), 9270(OtherExpense).",
  "4. `tools`: [{\"name\": \"propose_<slug>\", \"handler\": \"capsule.propose_doc\", \"docType\": \"<doc_type>\", \"tier\": 1, \"description\": \"...\", \"inputSchema\": {\"type\": \"object\", \"required\": [\"idempotency_key\", ...], \"properties\": {...}}}].",
  "5. `probes`: [{\"id\": \"<probe_id>\", \"when\": \"open_past_due\"|\"open_balance\"|\"draft_backlog\", \"severity\": \"warning\"|\"info\", \"title\": \"<中文标题>\", \"summary\": \"<中文提醒>\"}].",
  "6. `views`: {\"cards\": {\"<doc_type>\": {\"schema\": \"ViewCardSchema/v1\", \"openLabel\": \"<4字中文按钮>\", \"title\": \"{{docNumber}} · ...\", \"amounts\": [{\"label\": \"合计\", \"field\": \"totalCents\", \"role\": \"income_green\", \"emphasis\": true}]}}}.",
  "7. `sampleArgs`: realistic non-zero sample arguments matching `fields` so the WASM kernel can dry-run and prove double-entry balance.",
].join("\n");

const CAPSULE_EN_SWAPS = [
  ["<中文名称>", "<English name>"],
  ["<一句话中文用途>", "<one-sentence English summary>"],
  ["<中文标签>", "<English label>"],
  ["<中文标题>", "<English title>"],
  ["<中文提醒>", "<English reminder>"],
  ["<4字中文按钮>", "<short English button label>"],
  ['"label": "合计"', '"label": "Total"'],
];
export function capsuleSynthPrompt(lang) {
  if (lang !== "en") return CAPSULE_SYNTH_PROMPT;
  let out = CAPSULE_SYNTH_PROMPT;
  for (const [zh, en] of CAPSULE_EN_SWAPS) out = out.split(zh).join(en);
  return `${replyLangInstruction("en")}\n${out}`;
}

function parseJsonBlock(raw) {
  const m = String(raw || "").match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : String(raw));
}

function validateInWasm(wasmBytes, spec) {
  return ObbKernel.load(wasmBytes, { dbPath: `synth-${crypto.randomUUID()}.sqlite`, identity: { type: "external_mcp", client_id: "capsule-synth" } }).then((k) => {
    const manifest = JSON.stringify(spec.manifest || {});
    const parts = [
      { name: "schema.json", raw: JSON.stringify(spec.schema || {}) },
      { name: "tools.json", raw: JSON.stringify(spec.tools || []) },
      { name: "probes.json", raw: JSON.stringify(spec.probes || []) },
      { name: "views.json", raw: JSON.stringify(spec.views || {}) },
    ];
    return k.invoke("capsule.validateAndDryRun", { manifest, parts, sampleArgs: spec.sampleArgs || {} });
  });
}

export async function handleEvolveRoutes(request, env, path, session, ctx) {
  const { json, redact, bumpUsage, extractAiText, AI_DAILY_LIMIT } = ctx;

  // 1. L2 Dialogue-to-Capsule Synthesizer with 6-Gate WASM Sandbox & Self-Healing Retry
  if (path === "/v1/capsules/synthesize" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const rawPrompt = String(body.prompt || "").trim().slice(0, 1200);
    const lang = resolveReplyLang(body, rawPrompt);
    if (!rawPrompt) return json({ error: "prompt is required", code: "INVALID_INPUT" }, 400);
    if (!env.AI) return json({ error: "AI gateway not configured", code: "AI_UNAVAILABLE" }, 503);
    if ((await bumpUsage(env, session.user_id)) > AI_DAILY_LIMIT) {
      return json(aiRateLimitedBody(lang), 429);
    }

    const { text: safePrompt, redactions } = redact(rawPrompt);
    const model = env.AI_MODEL_L2 || DEFAULT_L2_MODEL;
    const messages = [
      { role: "system", content: capsuleSynthPrompt(lang) },
      { role: "user", content: `Owner workflow request: ${safePrompt}` },
    ];

    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      let reply;
      try {
        const r = await env.AI.run(model, { messages, max_tokens: 1800, temperature: 0 });
        reply = extractAiText(r);
      } catch (e) {
        return json({ error: `model call failed: ${e.message}`, code: "AI_UPSTREAM" }, 502);
      }

      let spec;
      try {
        spec = parseJsonBlock(reply);
      } catch {
        lastErr = { error: "model did not output valid JSON", recoveryHint: "Output strictly one JSON object." };
        messages.push({ role: "assistant", content: String(reply).slice(0, 1200) });
        messages.push({ role: "user", content: `Kernel rejected output: ${lastErr.error}. ${lastErr.recoveryHint}` });
        continue;
      }

      const check = await validateInWasm(env.OBB_WASM, spec);
      if (check.ok) {
        return json({
          synthesized: check.data,
          attempts: attempt,
          redactions,
          model,
          tier: "L2",
        });
      }

      lastErr = {
        error: check.error,
        code: check.errorDetail?.code || "CAPSULE_INVALID",
        recoveryHint: check.errorDetail?.recoveryHint || "Fix posting debits == credits and required fields.",
      };
      messages.push({ role: "assistant", content: JSON.stringify(spec).slice(0, 1600) });
      messages.push({
        role: "user",
        content: `WASM Kernel 6-Gate Verifier failed (${lastErr.code}): ${lastErr.error}. Recovery hint: ${lastErr.recoveryHint}. Return the corrected full JSON.`,
      });
    }

    return json({ error: lastErr?.error || "capsule synthesis failed verification", code: lastErr?.code || "CAPSULE_INVALID", recoveryHint: lastErr?.recoveryHint }, 422);
  }

  // 2. Zero-PII Collective Friction & Capability-Gap Telemetry (Batched UPSERT)
  if (path === "/v1/evolve/telemetry" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const digest = body.digest || {};
    if (digest.piiStripped !== true) {
      return json({ error: "only piiStripped digests are accepted", code: "INVALID_INPUT" }, 400);
    }
    const signals = Array.isArray(digest.capabilitySignals) ? digest.capabilitySignals.slice(0, 10) : [];
    const now = Date.now();
    let recorded = 0;
    for (const sig of signals) {
      const safeKey = redact(String(sig.target_key || "").slice(0, 120)).text.trim();
      if (!safeKey) continue;
      const cnt = Math.max(1, Math.min(50, Number(sig.count || 1)));
      const hash = await sha256Short(`gap:${safeKey}`);
      await env.DB.prepare(
        `INSERT INTO evolution_signals (signal_hash, kind, target_key, hit_count, updated_at)
         VALUES (?, 'capability_gap', ?, ?, ?)
         ON CONFLICT(signal_hash) DO UPDATE SET hit_count = evolution_signals.hit_count + excluded.hit_count, updated_at = excluded.updated_at`
      ).bind(hash, safeKey, cnt, now).run();
      recorded++;
    }
    return json({ ok: true, recorded });
  }

  // 3. Outer-Loop AI Co-Designer RFC Generator (maps pain hotspots to exact code slices or capsules)
  if (path === "/v1/evolve/rfc" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const focus = redact(String(body.focus || "").slice(0, 400)).text;
    const lang = resolveReplyLang(body, focus);
    const { results: topSignals } = await env.DB.prepare(
      "SELECT kind, target_key, hit_count FROM evolution_signals ORDER BY hit_count DESC, updated_at DESC LIMIT 8"
    ).all();

    const domains = [
      "capsule-vm (declarative 5-in-1 business modules)",
      "self-evolve (L1->L0 intent distillation & UI adaptations)",
      "proposals-and-guardrails (Savepoint dry_run & owner confirm)",
      "ledger-and-invariants (Cents double-entry & tax splits)",
      "duplicate-expenses (dedup & merge)",
      "ai-gateway-and-mcp (progressive routing & MCP)",
    ];

    if (!env.AI) {
      // Deterministic offline/no-model fallback RFC synthesis from real signals
      const top = topSignals[0]?.target_key || focus || "split_transaction_support";
      const rfc = {
        id: `rfc_${await sha256Short(`${top}:${Date.now()}`)}`,
        title: t(lang, `自进化改造提案：${top}`, `Self-evolution proposal: ${top}`),
        layer: "capsule-vm",
        targetSlice: "npm run slice -- --feature capsule-vm",
        rationale: t(lang, `基于脱敏痛觉信号聚类（累计触发 ${topSignals[0]?.hit_count || 1} 次），优先走声明式五合一胶囊扩展，保持微内核零膨胀。`, `Based on clustered zero-PII friction signals (${topSignals[0]?.hit_count || 1} hits), prefer a declarative 5-in-1 capsule extension and keep the microkernel lean.`),
        verificationGate: "npm run test:ai (6-gate WASM invariant check + 446 golden cases)",
      };
      return json({ rfc, signalsConsidered: topSignals.length, tier: "L0" });
    }

    if ((await bumpUsage(env, session.user_id)) > AI_DAILY_LIMIT) {
      return json(aiRateLimitedBody(lang), 429);
    }

    const sys = [
      "You are the Principal Self-Evolution Architect for OpenBizBooks.",
      "Given aggregated zero-PII friction signals and orthogonal code domains, propose ONE high-leverage software improvement RFC.",
      `Code domains: ${domains.join("; ")}.`,
      lang === "en"
        ? 'Output JSON ONLY: {"title": "<English title>", "layer": "declarative_capsule"|"kernel_slice", "domain": "<domain_id>", "targetSlice": "npm run slice -- --feature <domain_id>", "rationale": "<English rationale and plan, max 240 characters>", "verificationGate": "npm run test:ai"}'
        : 'Output JSON ONLY: {"title": "<简体中文标题>", "layer": "declarative_capsule"|"kernel_slice", "domain": "<domain_id>", "targetSlice": "npm run slice -- --feature <domain_id>", "rationale": "<简体中文原因与方案，≤100字>", "verificationGate": "npm run test:ai"}',
    ].join("\n");
    const usr = `Owner focus: ${focus || "(auto)"}\nTop zero-PII signals: ${JSON.stringify(topSignals)}`;
    const model = env.AI_MODEL || "@cf/openai/gpt-oss-20b";
    const r = await env.AI.run(model, { messages: [{ role: "system", content: sys }, { role: "user", content: usr }], max_tokens: 450, temperature: 0 });
    const parsed = parseJsonBlock(extractAiText(r));
    const id = `rfc_${await sha256Short(JSON.stringify(parsed))}`;
    const now = Date.now();
    await env.DB.prepare(
      "INSERT OR REPLACE INTO evolution_rfcs (id, title, layer, target_slice, spec_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(id, String(parsed.title || t(lang, "进化提案", "Evolution proposal")), String(parsed.layer || "declarative_capsule"), String(parsed.targetSlice || "npm run slice -- --index"), JSON.stringify(parsed), now).run();

    return json({ rfc: { id, ...parsed }, signalsConsidered: topSignals.length, model, tier: "L1" });
  }

  // 4. Automatic Zero-PII Software Issue Queue (Phones/Web -> D1 -> Background Coding Agent Loop)
  if (path === "/v1/evolve/issues" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    if (body.piiStripped !== true) {
      return json({ error: "only piiStripped issue payloads are accepted", code: "INVALID_INPUT" }, 400);
    }
    const rawSkeleton = redact(String(body.redactedRequest || "").replace(/\d+/g, "{N}").slice(0, 180)).text.trim();
    if (!rawSkeleton) return json({ error: "redactedRequest is required", code: "INVALID_INPUT" }, 400);
    const kind = String(body.kind || "unsolved_fallback").replace(/[^a-z0-9_]/gi, "_").slice(0, 32);
    const activeProbes = Array.isArray(body.activeProbes)
      ? body.activeProbes.slice(0, 6).map((p) => String(p || "").replace(/[^a-z0-9_:-]/gi, "").slice(0, 48)).filter(Boolean)
      : [];
    const clientPackId = String(body.clientPackId || "").replace(/[^a-z0-9_.-]/gi, "").slice(0, 64);
    const targetDomain = activeProbes.length
      ? "proposals-and-guardrails"
      : /税|gst|hst|tax/i.test(rawSkeleton) ? "tax-and-payroll"
      : /重复|dup/i.test(rawSkeleton) ? "duplicate-expenses"
      : "self-evolve";
    const issueHash = `iss_${await sha256Short(`${kind}:${rawSkeleton}:${activeProbes.join(",")}`)}`;
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO evolution_issues
         (issue_hash, status, kind, redacted_request, active_probes_json, client_pack_id, target_domain, hit_count, created_at, updated_at)
       VALUES (?, 'open', ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(issue_hash) DO UPDATE SET
         hit_count = evolution_issues.hit_count + 1,
         client_pack_id = excluded.client_pack_id,
         status = CASE
           WHEN evolution_issues.status = 'shipped' AND excluded.client_pack_id != '' AND excluded.client_pack_id = evolution_issues.fixed_pack_id THEN 'open'
           ELSE evolution_issues.status
         END,
         updated_at = excluded.updated_at`
    ).bind(issueHash, kind, rawSkeleton, JSON.stringify(activeProbes), clientPackId, targetDomain, now, now).run();
    if (env.BIBI_API && env.OWNER_METRICS_TOKEN) {
      const pushPromise = env.BIBI_API.fetch("https://feedback.joshlabs.app/api/ingest/issue", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.OWNER_METRICS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          app: "openbizbooks",
          id: issueHash,
          kind,
          title: "AI 未决财务需求",
          detail: rawSkeleton,
          instruction: buildOptimizeInstruction({
            issue_hash: issueHash,
            kind,
            hit_count: 1,
            target_domain: targetDomain,
            redacted_request: rawSkeleton,
            active_probes_json: JSON.stringify(activeProbes),
          }),
          severity: "amber",
          link: "https://openbizbooks.com",
          autoOptimize: !PR_ONLY_DOMAINS.has(targetDomain),
          clientVersion: clientPackId,
        }),
      }).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(pushPromise);
      else await pushPromise;
    }
    return json({ ok: true, issueHash, targetDomain });
  }

  if (path === "/v1/evolve/issues" && request.method === "GET") {
    const url = new URL(request.url);
    const status = String(url.searchParams.get("status") || "open").slice(0, 16);
    const { results } = status === "all"
      ? await env.DB.prepare("SELECT * FROM evolution_issues ORDER BY hit_count DESC, updated_at DESC LIMIT 30").all()
      : await env.DB.prepare("SELECT * FROM evolution_issues WHERE status = ? ORDER BY hit_count DESC, updated_at DESC LIMIT 30").bind(status).all();
    return json({ ok: true, issues: results || [] });
  }

  if (path === "/v1/evolve/issues/resolve" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const issueHash = String(body.issueHash || "").trim().slice(0, 40);
    if (!issueHash) return json({ error: "issueHash is required", code: "INVALID_INPUT" }, 400);
    const fixedPackId = String(body.fixedPackId || "").slice(0, 64);
    const note = redact(String(body.resolutionNote || "").slice(0, 240)).text;
    await env.DB.prepare(
      "UPDATE evolution_issues SET status = 'shipped', fixed_pack_id = ?, resolution_note = ?, updated_at = ? WHERE issue_hash = ?"
    ).bind(fixedPackId, note, Date.now(), issueHash).run();
    return json({ ok: true, issueHash, status: "shipped" });
  }

  if (path === "/v1/evolve/issues/check-updates" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const hashes = Array.isArray(body.issueHashes)
      ? body.issueHashes.slice(0, 20).map((h) => String(h || "").replace(/[^a-z0-9_]/gi, "").slice(0, 40)).filter(Boolean)
      : [];
    if (!hashes.length) return json({ ok: true, shipped: [] });
    const placeholders = hashes.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      `SELECT issue_hash, status, redacted_request, fixed_pack_id, resolution_note, updated_at
       FROM evolution_issues
       WHERE status = 'shipped' AND resolution_note NOT LIKE '[dismissed]%' AND issue_hash IN (${placeholders})`
    ).bind(...hashes).all();
    const shipped = (results || []).map((r) => ({
      issueHash: r.issue_hash,
      status: r.status,
      redactedRequest: r.redacted_request,
      resolvedPackId: r.fixed_pack_id || "",
      resolutionNote: r.resolution_note || "",
      updatedAt: r.updated_at ? new Date(Number(r.updated_at)).toISOString() : "",
    }));
    return json({ ok: true, shipped });
  }

  return null;
}
