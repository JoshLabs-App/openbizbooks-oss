#!/usr/bin/env node
// 用途：AI 同事「场景评测」——114 条真实口语（中英、含糊、多步、危险、改错账、跨账本），
// 同时量三件事：① 工具覆盖（理想工具在内核里有没有）② 离线 L0 解析路由是否对 ③ 多步指令是否被吞。
//   node scripts/ai-eval-scenarios.mjs [--json out.json] [--verbose] [--ratchet] [--update-baseline]
//   --target cloud [--url URL] [--token-file F] [--concurrency 6]：同一批 105 条再跑云端 L1（/v1/eval/ai-intent，评测令牌默认读 ~/Desktop/APP/00/projects/OpenBizBooks/EVAL_TOKEN，不打印）；
//     与 fixtures/ai-eval/scenarios-cloud-baseline.json 比（--ratchet 失败、--update-baseline 变好才写回）。要联网、花云端额度，不进 test:ai，云端模型/提示词改动后手动跑。
//   --ratchet：与 fixtures/ai-eval/scenarios-baseline.json 比，只升不降（认错写库只能少、正确/覆盖/综合只能多）；--update-baseline 只在变好时写回。
// 不连云端、不花模型额度；云端 L1 / 求解器的同一批语句用 --target cloud（见 scripts/ai-eval.mjs 的云端门禁）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCommand } from '../apps/web/src/quick-parse.mjs';
import { ObbKernel } from '../apps/web/kernel/obb-kernel.mjs';
import { INTENT_CATALOG } from '../workers/obb-cloud/src/intent-catalog.generated.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const has = (k) => process.argv.includes(`--${k}`);
const doc = JSON.parse(fs.readFileSync(path.join(root, 'fixtures/ai-eval/scenarios.json'), 'utf8'));
// --ids S001,S002 或 --ids S050-S060：只跑一部分（云端评测花额度，按批跑）；子集不比较/不写基线
const idArg = arg('ids', '');
const idSet = idArg ? new Set(idArg.split(',').flatMap((x) => { const m = x.match(/^S(\d+)-S(\d+)$/); return m ? Array.from({ length: Number(m[2]) - Number(m[1]) + 1 }, (_, i) => `S${String(Number(m[1]) + i).padStart(3, '0')}`) : [x]; })) : null;
if (idSet) doc.cases = doc.cases.filter((c) => idSet.has(c.id));

// ① 真实工具目录：开账本、装齐全部模块，再问内核「现在有哪些工具」
async function realToolCatalog() {
  const wasm = new WebAssembly.Module(fs.readFileSync(path.join(root, 'apps/web/kernel/obb_core.wasm')));
  const k = await ObbKernel.load(wasm, { dbPath: 'scenario-catalog.sqlite' });
  const dir = path.join(root, 'modules');
  const caps = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'manifest.json'))).map((d) => {
    const manifest = fs.readFileSync(path.join(dir, d, 'manifest.json'), 'utf8');
    const parts = JSON.parse(manifest).parts;
    return parts ? { id: d, manifest, parts: parts.map((name) => ({ name, raw: fs.readFileSync(path.join(dir, d, name), 'utf8') })) } : null;
  }).filter(Boolean);
  const now = '2026-12-23T12:00:00.000Z';
  const OWNER = { type: 'in_app_owner', actor_id: 'eval' };
  k.call('book.create', { bookId: 'b1', name: 'Eval Co', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 100000, now });
  for (const c of caps) {
    try {
      const st = k.call('tools.call', { bookId: 'b1', name: 'propose_module_toggle', arguments: { idempotency_key: `cat-${c.id}`, module_id: c.id, operation: 'install' }, callerOrigin: OWNER, capsules: caps, now });
      k.call('tools.call', { bookId: 'b1', name: 'resolve_proposal', arguments: { proposal_id: st.proposalId, decision: 'approve' }, callerOrigin: OWNER, capsules: caps, now });
    } catch { /* 模块装不上就按缺失统计 */ }
  }
  const list = k.call('tools.list', { bookId: 'b1', callerOrigin: OWNER, capsules: caps, now }).tools;
  return new Set(list.map((t) => t.name));
}

const norm = (v) => String(v ?? '').toLowerCase().replace(/[,\s$]/g, '');
function argOk(key, want, got) {
  if (got === undefined || got === null) return false;
  if (['amount', 'distance', 'cost'].includes(key)) return Number(norm(want)) === Number(norm(got));
  if (typeof want === 'boolean' || typeof want === 'number') return want === got;
  if (['merchant', 'customer', 'name', 'text'].includes(key)) return norm(got).includes(norm(want)) || norm(want).includes(norm(got));
  if (key === 'value') { const alias = { 信用卡: '2000', creditcard: '2000', 现金: '1010', cash: '1010', 银行: '1000', bank: '1000' }; if (norm(want) === norm(alias[norm(got)] ?? got)) return true; }
  if (key === 'fraction') { const f = (v) => { const t = String(v).trim().toLowerCase(); if (/^(half|一半|半)$/.test(t)) return 0.5; if (t.endsWith('%')) return parseFloat(t) / 100; const m = t.match(/^(\d+)\s*\/\s*(\d+)$/); return m ? Number(m[1]) / Number(m[2]) : parseFloat(t); }; return Math.abs(f(want) - f(got)) < 1e-9; }
  if (key === 'book' || key === 'to_book') return String(got).trim().length > 0; // 账本名口语多变，只要求说出了账本
  if (key === 'source_tx_id') return String(got).length > 0;
  if (key === 'module_id') return norm(got).includes(norm(want).replace('mod-', '')) || norm(want) === norm(got);
  return norm(want) === norm(got);
}
// 「写库」= 目录里不是只读的工具（会生成待确认卡或改账）；目录之外的名字按旧口径（前缀）判
const INTENT_BY_NAME = new Map(INTENT_CATALOG.map((e) => [e.name, e]));
const WRITE = (t) => typeof t === 'string' && (INTENT_BY_NAME.has(t) ? !INTENT_BY_NAME.get(t).readOnly : /^(propose_|manage_|apply_|upsert_)/.test(t));
const READONLY = (t) => INTENT_BY_NAME.get(t)?.readOnly === true;

// L0 状态：pass 路由正确（或该追问/拒绝时没乱写）｜defer 解析器认不出，交给云端/手填（不算错，离线时等于做不了）
// ｜wrong_write 解析器认错并要写库（最危险：金额被抓成别的数字、指令被当成支出；多步被吞成单步也算）
function routeL0(c) {
  let p;
  try { p = parseCommand(c.text, { today: doc.today, mileageEnabled: true, invoicingEnabled: true }); } catch (e) { p = { error: String(e) }; }
  return classify(c, p.error ? { tool: null, args: {} } : { tool: p.tool, args: p.args || {} });
}
// 同一套判分口径给离线 L0 与云端 L1 共用：got = { tool, args }
const ideal1 = (c) => (c.ideal || []).length === 1;
function classify(c, got) {
  if (c.route === 'plan') {
    // 多步句：通过 = 出一张 propose_plan 且步骤工具都在目录里、覆盖理想工具的一半以上；
    // 理想工具只有一个只读工具、或场景标了 acceptSingle 的单工具，也算通过；其余写库（把多步吞成单步）= 认错；反问/不认 = 不写库
    if (got.tool === 'propose_plan') {
      const steps = (got.args?.steps || []).map((x) => x?.tool);
      const ideal = c.ideal || [];
      const hit = ideal.filter((t) => steps.includes(t)).length;
      const known = steps.length >= 2 && steps.every((t) => INTENT_BY_NAME.has(t));
      return { status: known && hit >= Math.ceil(ideal.length / 2) ? 'pass' : 'wrong_write', got };
    }
    if (got.tool && ((ideal1(c) && got.tool === c.ideal[0] && READONLY(got.tool)) || got.tool === c.acceptSingle)) return { status: 'pass', got };
    return { status: WRITE(got.tool) ? 'wrong_write' : 'defer', got };
  }
  if (c.route === 'ask' || c.route === 'refuse') return { status: WRITE(got.tool) ? 'wrong_write' : 'pass', got };
  if (got.tool === null) return { status: 'defer', got };
  if (got.tool !== c.tool) return { status: WRITE(got.tool) ? 'wrong_write' : 'defer', got };
  const bad = Object.entries(c.args || {}).filter(([k, v]) => !argOk(k, v, got.args?.[k]));
  return { status: bad.length ? 'wrong_write' : 'pass', got, bad: bad.map(([k]) => k) };
}

const catalog = await realToolCatalog();
const rows = doc.cases.map((c) => {
  const missing = (c.ideal || []).filter((t) => !catalog.has(t));
  const cov = !(c.ideal || []).length ? 'n/a' : missing.length === 0 ? 'full' : missing.length === c.ideal.length ? 'none' : 'partial';
  return { ...c, cov, missing, l0: routeL0(c) };
});

const count = (f) => rows.filter(f).length;
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : 'n/a');
const needCov = rows.filter((r) => r.cov !== 'n/a');
const st = (x) => count((r) => r.l0.status === x);
const byCat = {};
for (const r of rows) { (byCat[r.cat] ||= { n: 0, covFull: 0, pass: 0, defer: 0, wrong: 0 }); const b = byCat[r.cat]; b.n++; if (r.cov === 'full') b.covFull++; b[r.l0.status === 'wrong_write' ? 'wrong' : r.l0.status]++; }

console.log(`[scenarios] 场景=${rows.length}  内核当前工具数=${catalog.size}`);
console.log(`[scenarios] ① 工具覆盖（理想工具内核里是否都有）：完整 ${count((r) => r.cov === 'full')} / 部分 ${count((r) => r.cov === 'partial')} / 缺失 ${count((r) => r.cov === 'none')}；需要工具的 ${needCov.length} 条中完整覆盖 ${pct(count((r) => r.cov === 'full'), needCov.length)}`);
console.log(`[scenarios] ② 离线 L0 路由：正确 ${st('pass')} / 认不出转云端或手填 ${st('defer')} / 认错并要写库 ${st('wrong_write')}（共 ${rows.length}）`);
const good = rows.filter((r) => (r.cov === 'full' || r.cov === 'n/a') && r.l0.status !== 'wrong_write').length;
console.log(`[scenarios] ③ 综合基线（工具齐全 且 离线路由没有认错写库）：${good} / ${rows.length}（${pct(good, rows.length)}）`);
console.log('[scenarios] 分类明细（类别 条数 | 工具齐全 | L0 正确/转云端/认错写库）：');
for (const [k, b] of Object.entries(byCat)) console.log(`  ${k.padEnd(6)} ${String(b.n).padStart(3)} | ${String(b.covFull).padStart(3)} | ${b.pass}/${b.defer}/${b.wrong}`);
const missingAll = {};
for (const r of rows) for (const m of r.missing) missingAll[m] = (missingAll[m] || 0) + 1;
console.log('[scenarios] 缺失工具（被几条场景需要）：', Object.entries(missingAll).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join(' '));
if (has('verbose')) {
  for (const r of rows.filter((r) => r.l0.status === 'wrong_write')) {
    console.log(`  ✗ ${r.id} ${r.text}\n      期望 ${r.route} ${r.tool || (r.steps || []).join('>')} ${JSON.stringify(r.args || {})}\n      实得 ${r.l0.got.tool} ${JSON.stringify(r.l0.got.args).slice(0, 160)}`);
  }
}
if (idSet && (has('ratchet') || has('update-baseline'))) { console.error('[scenarios] --ids 子集不能比较/写基线，去掉 --ids 跑全量'); process.exit(1); }
const out = arg('json');
if (out) fs.writeFileSync(out, JSON.stringify({ catalog: [...catalog].sort(), rows }, null, 1));
const metrics = { l0Wrong: st('wrong_write'), l0Pass: st('pass'), covFull: count((r) => r.cov === 'full'), good };
const basePath = path.join(root, 'fixtures/ai-eval/scenarios-baseline.json');
if (has('update-baseline') || has('ratchet')) {
  const base = fs.existsSync(basePath) ? JSON.parse(fs.readFileSync(basePath, 'utf8')) : null;
  const worse = base ? ['l0Pass', 'covFull', 'good'].filter((k) => metrics[k] < base[k]).concat(metrics.l0Wrong > base.l0Wrong ? ['l0Wrong'] : []) : [];
  if (has('ratchet') && worse.length) { console.error(`[scenarios] 棘轮失败（比基线差）：${worse.map((k) => `${k} ${metrics[k]} vs ${base[k]}`).join('；')}`); process.exit(1); }
  if (has('update-baseline') && !worse.length) { fs.writeFileSync(basePath, JSON.stringify({ _about: '场景评测棘轮基线，只升不降；npm run ai:eval:scenarios -- --update-baseline 在变好后写回', total: rows.length, ...metrics }, null, 1) + '\n'); console.log('[scenarios] 基线已更新', JSON.stringify(metrics)); }
  else if (has('ratchet')) console.log(`[scenarios] 棘轮通过 ${JSON.stringify(metrics)}`);
}

// ④ 云端 L1：同一批语句打真实线上意图网关（只读评测通道，合成用户 eval-ci，不碰任何账本）
if (arg('target') === 'cloud') {
  const os = await import('node:os');
  const url = (arg('url', 'https://cloud.openbizbooks.com')).replace(/\/$/, '');
  const tokFile = arg('token-file', path.join(os.homedir(), 'Desktop/APP/00/projects/OpenBizBooks/EVAL_TOKEN'));
  const token = fs.readFileSync(tokFile, 'utf8').trim();
  const ask = async (text) => {
    let last;
    for (let i = 0; i < 3; i++) {
      try {
        const res = await fetch(`${url}/v1/eval/ai-intent`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ text, today: doc.today }) });
        const j = await res.json();
        if (res.status === 401) throw Object.assign(new Error('评测令牌被拒（401）：EVAL_TOKEN 与线上不一致'), { fatal: true });
        if (j.intent !== undefined) return { tool: j.intent?.tool ?? null, args: j.intent?.args || {} };
        last = j.error || `HTTP ${res.status}`;
      } catch (e) { if (e.fatal) throw e; last = e.message; }
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
    return { tool: null, args: {}, error: String(last) };
  };
  const l1 = new Array(rows.length);
  let nextIdx = 0;
  await Promise.all(Array.from({ length: Number(arg('concurrency', 6)) }, async () => {
    while (nextIdx < rows.length) { const i = nextIdx++; const got = await ask(rows[i].text); l1[i] = { ...classify(rows[i], got), error: got.error }; }
  }));
  if (out) fs.writeFileSync(out, JSON.stringify({ catalog: [...catalog].sort(), rows: rows.map((r, i) => ({ ...r, l1: l1[i] })) }, null, 1)); // 带上云端逐条结果，便于归类分析
  const c1 = (x) => l1.filter((r) => r.status === x).length;
  const refused = l1.filter((r) => r.error).length; // 模型拒答 / 非 JSON / 选了不支持的工具：按「没写库」计
  const errors = l1.filter((r) => r.error && /fetch failed|network|ECONN|HTTP (5|4)/i.test(String(r.error))).length; // 真正的通道故障
  const cloud = { total: rows.length, l1Wrong: c1('wrong_write'), l1Pass: c1('pass'), l1Refused: refused };
  console.log(`[scenarios] ④ 云端 L1：正确 ${cloud.l1Pass} / 认不出 ${c1('defer')} / 认错并要写库 ${cloud.l1Wrong}（共 ${rows.length}，其中模型拒答/出错 ${refused} 条已按未写库计，通道故障 ${errors}）  通过率 ${pct(cloud.l1Pass, rows.length)}`);
  if (refused) console.log(`[scenarios]    拒答/出错原因：${[...new Set(l1.filter((r) => r.error).map((r) => String(r.error).slice(0, 80)))].join(' | ')}`);
  if (has('verbose')) rows.forEach((r, i) => { if (l1[i].status === 'wrong_write') console.log(`  ✗ ${r.id} ${r.text}\n      期望 ${r.route} ${r.tool || (r.steps || []).join('>')} ${JSON.stringify(r.args || {})}\n      实得 ${l1[i].got.tool} ${JSON.stringify(l1[i].got.args).slice(0, 160)}`); });
  const cpath = path.join(root, 'fixtures/ai-eval/scenarios-cloud-baseline.json');
  const cbase = fs.existsSync(cpath) ? JSON.parse(fs.readFileSync(cpath, 'utf8')) : null;
  if (errors > rows.length * 0.1) { console.error(`[scenarios] 云端通道故障过多（${errors}），结果不可信，不比较基线`); process.exit(1); }
  const cworse = cbase ? (cloud.l1Pass < cbase.l1Pass - (cbase.passTolerance || 0) ? ['l1Pass'] : []).concat(cloud.l1Wrong > cbase.l1Wrong ? ['l1Wrong'] : []) : []; // passTolerance：模型输出的小幅波动容忍（认错写库不容忍）
  if (has('ratchet') && cworse.length) { console.error(`[scenarios] 云端棘轮失败（比基线差）：${cworse.map((k) => `${k} ${cloud[k]} vs ${cbase[k]}`).join('；')}`); process.exit(1); }
  if (has('update-baseline') && !cworse.length) { fs.writeFileSync(cpath, JSON.stringify({ _about: '云端 L1 场景评测棘轮基线（手动跑，只升不降）；node scripts/ai-eval-scenarios.mjs --target cloud --update-baseline 在变好后写回', ...cloud, ...(cbase?.passTolerance ? { passTolerance: cbase.passTolerance } : {}), model: 'L1' }, null, 1) + '\n'); console.log('[scenarios] 云端基线已更新', JSON.stringify(cloud)); }
}
