#!/usr/bin/env node
// 用途：免过期 Token 直连 Cloudflare D1（obb-cloud）拉取与标记已自愈上线工单（evolution_issues），供后台定时 AI 巡检闭环调用。

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_TOML = join(ROOT, 'workers/obb-cloud/wrangler.toml');
const CF_NET_HOOK = join(process.env.HOME || '', 'bin/cf-wrangler-net.mjs');

const argv = process.argv.slice(2);
const getFlag = (name) => {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
};
const asJson = argv.includes('--json');
const resolveHash = getFlag('--resolve');
const claimHash = getFlag('--claim');
const reopenHash = getFlag('--reopen');
const packId = getFlag('--pack');
const note = getFlag('--note') || '已通过微内核与五端门禁自动修复并热更上线';
const statusFilter = getFlag('--status') || 'open';

const PR_ONLY_DOMAINS = new Set(['ledger-and-invariants', 'tax-and-payroll', 'auth', 'schema']);
function riskPolicyOf(domain) {
  return PR_ONLY_DOMAINS.has(String(domain || '').trim()) ? 'pr_only' : 'auto_ship';
}

function sqlEscape(val) {
  return String(val ?? '').replace(/'/g, "''");
}

function runD1Sql(sql) {
  const env = { ...process.env };
  if (existsSync(CF_NET_HOOK) && !(env.NODE_OPTIONS || '').includes('cf-wrangler-net.mjs')) {
    env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} --import=file://${CF_NET_HOOK} --no-network-family-autoselection`.trim();
  }
  let lastErr = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const out = spawnSync(
      'npx',
      ['--no-install', 'wrangler', 'd1', 'execute', 'obb-cloud', '--remote', '--json', '-c', WRANGLER_TOML, '--command', sql],
      { cwd: ROOT, env, encoding: 'utf8', timeout: 30_000 },
    );
    if (out.status === 0 && out.stdout) {
      try {
        const parsed = JSON.parse(out.stdout);
        const first = Array.isArray(parsed) ? parsed[0] : parsed;
        return Array.isArray(first?.results) ? first.results : [];
      } catch (e) {
        lastErr = `JSON parse error: ${e.message}`;
      }
    } else {
      lastErr = (out.stderr || out.stdout || `exit ${out.status}`).trim();
    }
  }
  throw new Error(`wrangler d1 execute failed after 3 attempts: ${lastErr}`);
}

async function fetchViaApi() {
  const cloudUrl = process.env.OBB_CLOUD_URL || 'https://cloud.openbizbooks.com';
  const res = await fetch(`${cloudUrl}/v1/evolve/issues?status=${encodeURIComponent(statusFilter)}`, {
    headers: { Authorization: `Bearer ${process.env.OBB_TOKEN}` },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.issues || [];
}

if (claimHash) {
  const safeHash = claimHash.replace(/[^a-z0-9_]/gi, '').slice(0, 40);
  if (!safeHash) {
    console.error('[evolve:issues] invalid --claim hash');
    process.exit(1);
  }
  const sql = `UPDATE evolution_issues SET status = 'fixing', updated_at = ${Date.now()} WHERE issue_hash = '${sqlEscape(safeHash)}' AND status = 'open';`;
  runD1Sql(sql);
  if (asJson) {
    console.log(JSON.stringify({ ok: true, issueHash: safeHash, status: 'fixing' }));
  } else {
    console.log(`[evolve:issues] 已锁单 ${safeHash}（status=fixing）。`);
  }
  process.exit(0);
}

if (reopenHash) {
  const safeHash = reopenHash.replace(/[^a-z0-9_]/gi, '').slice(0, 40);
  if (!safeHash) {
    console.error('[evolve:issues] invalid --reopen hash');
    process.exit(1);
  }
  const sql = `UPDATE evolution_issues SET status = 'open', resolution_note = '${sqlEscape(note.slice(0, 240))}', updated_at = ${Date.now()} WHERE issue_hash = '${sqlEscape(safeHash)}';`;
  runD1Sql(sql);
  if (asJson) {
    console.log(JSON.stringify({ ok: true, issueHash: safeHash, status: 'open' }));
  } else {
    console.log(`[evolve:issues] 已退回工单 ${safeHash} 为 open。`);
  }
  process.exit(0);
}

if (resolveHash) {
  const safeHash = resolveHash.replace(/[^a-z0-9_]/gi, '').slice(0, 40);
  if (!safeHash) {
    console.error('[evolve:issues] invalid --resolve hash');
    process.exit(1);
  }
  const sql = `UPDATE evolution_issues SET status = 'shipped', fixed_pack_id = '${sqlEscape(packId.slice(0, 64))}', resolution_note = '${sqlEscape(note.slice(0, 240))}', updated_at = ${Date.now()} WHERE issue_hash = '${sqlEscape(safeHash)}';`;
  runD1Sql(sql);
  if (asJson) {
    console.log(JSON.stringify({ ok: true, issueHash: safeHash, status: 'shipped', fixedPackId: packId }));
  } else {
    console.log(`[evolve:issues] 已标记工单 ${safeHash} 为 shipped（pack=${packId || '-'}）。`);
  }
  process.exit(0);
}

const issues = (process.env.OBB_TOKEN
  ? await fetchViaApi()
  : runD1Sql(
    statusFilter === 'all'
      ? 'SELECT * FROM evolution_issues ORDER BY hit_count DESC, updated_at DESC LIMIT 30;'
      : `SELECT * FROM evolution_issues WHERE status = '${sqlEscape(statusFilter.slice(0, 16))}' ORDER BY hit_count DESC, updated_at DESC LIMIT 30;`,
  )).map((it) => ({ ...it, risk_policy: riskPolicyOf(it.target_domain) }));

if (asJson) {
  console.log(JSON.stringify({ ok: true, count: issues.length, issues }, null, 2));
  process.exit(0);
}

if (!issues.length) {
  console.log('[evolve:issues] 0 open issues — 当前线上零未解痛点工单。');
  process.exit(0);
}

console.log(`=== OpenBizBooks 待自愈软件工单 (${issues.length} 项) ===`);
for (const it of issues) {
  console.log(`- [${it.issue_hash}] hits=${it.hit_count} kind=${it.kind} pack=${it.client_pack_id}`);
  console.log(`  脱敏诉求: ${it.redacted_request}`);
  console.log(`  触发卡片: ${it.active_probes_json}`);
  console.log(`  建议切片: npm run slice -- --feature ${it.target_domain}`);
}
