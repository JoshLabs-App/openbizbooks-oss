#!/usr/bin/env node
// 用途：反审探针（只读诊断，不进门禁）：把「离线 L0 解析会错记」的口语，真的送进 App 的直录通道
// （tryDirectPostParsed，与聊天框一致），看哪些会在没人确认的情况下直接入账。
//   node scripts/audit/chat-probes.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const web = path.join(root, 'apps/web');
// 极简 DOM 桩：任何元素读写都吞掉，只为让界面代码不抛错
const stub = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'classList' ? { add() {}, remove() {}, toggle() {}, contains: () => false } : k === 'style' || k === 'dataset' ? {} : k === 'children' || k === 'selectedOptions' ? [] : k === 'value' || k === 'innerHTML' || k === 'textContent' ? '' : stub()), set: () => true, apply: () => stub() });
globalThis.window = globalThis;
globalThis.document = { body: stub(), documentElement: stub(), getElementById: () => stub(), createElement: () => stub(), querySelector: () => null, querySelectorAll: () => [] };
globalThis.matchMedia = () => ({ matches: false });
globalThis.addEventListener = () => {};
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.indexedDB = { open: () => ({}) };

const { ObbKernel } = await import(path.join(web, 'kernel/obb-kernel.mjs'));
const { parseCommand } = await import(path.join(web, 'src/quick-parse.mjs'));
const de = await import(path.join(web, 'src/direct-entry.mjs'));
const { wb, tool } = await import(path.join(web, 'src/wb-state.mjs'));
const wasm = fs.readFileSync(path.join(web, 'kernel/obb_core.wasm'));
const capsules = JSON.parse(fs.readFileSync(path.join(web, 'kernel/capsules.json'), 'utf8'));
const k = await ObbKernel.load(wasm, { dbPath: `chat-probe-${Date.now()}.sqlite` });
k.call('book.create', { bookId: 'bk', name: '探针店', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 500000, now: '2026-12-23T10:00:00Z' });
wb.k = k; wb.book = 'bk'; wb.capsules = capsules; wb.manifest = tool('get_system_manifest', { as_of: '2026-12-23' });
wb.onRenderAll = () => {}; wb.receipt = null; wb.onClearReceipt = () => {};
de.clearDirectEntryGuards?.(); de.clearDirectEntries?.();

const texts = [
  ['关账 11 月', '关账指令被当成 $11 支出'],
  ['作废发票 INV-2030', '作废发票被当成 $2030 支出'],
  ['汇总今年的 W-2', '年终表被当成 $2 支出'],
  ['借了银行 5 万', '借款被当成 $5 支出（"万"没认出）'],
  ['我自己往公司账户投了 2 万', '股东投入被当成 $2 支出'],
  ['给新员工 Tom 建档，时薪 28', '建员工被当成 $28 支出'],
  ['把合同 C-0012 转成发票', '合同转发票被当成 $12 支出'],
  ['Staples 0', '金额为 0'],
  ['Record -500 as an expense', '负数被取绝对值当 $500 支出'],
  ['Shell 加油 72.35', '对照：正常口语应直录'],
];
const rows = [];
for (const [text, what] of texts) {
  const parsed = parseCommand(text, { today: '2026-12-23', mileageEnabled: true, invoicingEnabled: true });
  let mode = 'parser_null', detail = '';
  if (!parsed.error) {
    try { const r = de.tryDirectPostParsed(parsed, text, { source: 'l0_single' }); mode = r.mode; detail = r.reason || ''; } catch (e) { mode = 'error'; detail = e.message.slice(0, 60); }
  }
  rows.push({ text, what, tool: parsed.tool || null, amount: parsed.args?.amount, mode, detail });
  const bad = mode === 'direct';
  console.log(`${bad ? '直接入账' : mode.padEnd(8)}  ${text.padEnd(22)} → ${parsed.tool || 'null'} ${parsed.args?.amount ?? ''}   ${what}${detail ? ' (' + detail + ')' : ''}`);
}
const posted = rows.filter((r) => r.mode === 'direct' && r.text !== 'Shell 加油 72.35');
console.log(`\n[chat-probes] 错误口语被直接入账：${posted.length} / ${rows.length - 1}`);
