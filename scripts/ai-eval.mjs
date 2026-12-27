#!/usr/bin/env node
// 用途：运行 fixtures/ai-eval 的 60 条口语与小票解析准确率门禁评测。
// AI intent golden eval runner.
//   node scripts/ai-eval.mjs --target parser                      # L0 offline parser ($0)
//   node scripts/ai-eval.mjs --target cloud --url URL --token TOK  # L1 model behind /v1/ai/intent
//   node scripts/ai-eval.mjs --target cloud --url URL --token EVAL_TOKEN --path /v1/eval/ai-intent --gate 0.95
//     ^ pre-deploy L1 model/prompt gate (docs/ARCHITECTURE.md §6): EVAL_TOKEN is a dedicated
//       Cloudflare secret, never a user session token — see docs/OPEN-ITEMS.md O-12.
//   add --gate 0.95 to fail (exit 1) below the threshold.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCommand } from '../apps/web/src/quick-parse.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const target = arg('target', 'parser');
const gate = arg('gate') ? Number(arg('gate')) : null;
const doc = JSON.parse(fs.readFileSync(path.join(root, 'fixtures/ai-eval/intents.json'), 'utf8'));

const norm = (v) => String(v ?? '').toLowerCase().replace(/[,\s]/g, '');
function argOk(key, want, got) {
  if (got === undefined || got === null) return false;
  if (['amount', 'distance'].includes(key)) return Number(norm(want)) === Number(norm(got));
  if (typeof want === 'boolean' || typeof want === 'number') return want === got;
  if (['merchant', 'customer'].includes(key)) return norm(got).includes(norm(want)) || norm(want).includes(norm(got));
  return norm(want) === norm(got);
}

async function predict(text) {
  if (target === 'parser') {
    const r = parseCommand(text, { today: doc.today, mileageEnabled: true, invoicingEnabled: true });
    return r.error ? { tool: null, args: {} } : { tool: r.tool, args: r.args };
  }
  const url = arg('url'); const token = arg('token'); const rpcPath = arg('path', '/v1/ai/intent');
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${url.replace(/\/$/, '')}${rpcPath}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ text, today: doc.today }) });
      const j = await res.json();
      return j.intent ? { tool: j.intent.tool, args: j.intent.args || {} } : { tool: '__error__', args: {}, error: j.error };
    } catch (e) {
      lastErr = e; // transient network hiccup: retry before giving up on this one case
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  return { tool: '__error__', args: {}, error: `network: ${lastErr?.message || lastErr}` };
}

// L1/L2 calls take ~10s each; run with limited concurrency so an 80-case gate fits in one terminal call.
const concurrency = target === 'parser' ? 1 : Number(arg('concurrency', 6));
let pass = 0;
const fails = [];
let next = 0;
async function worker() {
  while (next < doc.cases.length) {
    const c = doc.cases[next++];
    const p = await predict(c.text);
    const toolOk = (p.tool ?? null) === (c.expect.tool ?? null);
    const badArgs = toolOk ? Object.entries(c.expect.args || {}).filter(([k, v]) => !argOk(k, v, p.args?.[k])) : [];
    if (toolOk && badArgs.length === 0) pass++;
    else fails.push(`  ✗ ${c.text}\n      want ${c.expect.tool} ${JSON.stringify(c.expect.args)}\n      got  ${p.tool} ${JSON.stringify(p.args)}${p.error ? ' ' + p.error : ''}`);
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, doc.cases.length) }, worker));
const acc = pass / doc.cases.length;
console.log(`[ai-eval] target=${target} cases=${doc.cases.length} pass=${pass} accuracy=${(acc * 100).toFixed(1)}%`);
if (fails.length) console.log(fails.join('\n'));
if (gate !== null && acc < gate) { console.error(`[ai-eval] below gate ${gate}`); process.exit(1); }
