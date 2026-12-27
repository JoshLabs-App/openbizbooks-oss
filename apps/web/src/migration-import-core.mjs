// 用途：迁移导入解析纯函数（P2-1：QuickBooks IIF / Xero & QBO journal CSV → 平衡分录预览）。
// 金额只做文本→分规范化与借贷平衡校验；入账仍走内核 propose_custom_journal 确认卡。
export function toCents(s) {
  const t = String(s ?? '').replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  if (!t || !/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}
function normDate(s) {
  const t = String(s || '').trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/); // MM/DD/YYYY (QBO/IIF)
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2})$/);
  if (m) return `20${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}
export function parseIif(text) {
  const entries = []; let cur = null; let skipped = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const f = raw.split('\t');
    if (f[0] === '!TRNS' || f[0] === '!SPL' || f[0] === '!ENDTRNS') continue;
    if (f[0] === 'TRNS') {
      // TRNS \t TRNSTYPE \t DATE \t ACCNT \t NAME \t AMOUNT \t MEMO...
      const date = normDate(f[2]); const amt = toCents(f[5]);
      if (!date || amt == null || !f[3]) { skipped++; cur = null; continue; }
      cur = { date, memo: f[6] || f[4] || 'QuickBooks import', lines: [{ account: f[3].trim(), debitCents: amt > 0 ? amt : 0, creditCents: amt < 0 ? -amt : 0 }] };
      entries.push(cur);
    } else if (f[0] === 'SPL' && cur) {
      const amt = toCents(f[5]);
      if (amt == null || !f[3]) { skipped++; continue; }
      cur.lines.push({ account: f[3].trim(), debitCents: amt > 0 ? amt : 0, creditCents: amt < 0 ? -amt : 0 });
    } else if (f[0] === 'ENDTRNS') cur = null;
  }
  return finish(entries, skipped, 'iif');
}
function splitCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur); return out.map((s) => s.trim());
}
export function parseJournalCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return finish([], 0, 'csv');
  const head = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const idx = (...names) => head.findIndex((h) => names.some((n) => h.includes(n)));
  const di = idx('date'), ai = idx('account'), dri = idx('debit'), cri = idx('credit'), mi = idx('description', 'memo', 'narration', 'reference'), ji = idx('journal', 'entry', 'transaction id', 'source');
  if (di < 0 || ai < 0 || (dri < 0 && cri < 0)) throw new Error('无法识别的 journal CSV：需要 Date / Account / Debit / Credit 列（Xero 或 QuickBooks 导出）');
  const groups = new Map(); let skipped = 0; let seq = 0;
  for (const line of lines.slice(1)) {
    const f = splitCsvLine(line);
    const date = normDate(f[di]); const account = f[ai];
    const debit = dri >= 0 ? (toCents(f[dri]) || 0) : 0;
    const credit = cri >= 0 ? (toCents(f[cri]) || 0) : 0;
    if (!date || !account || (debit === 0 && credit === 0)) { skipped++; continue; }
    const key = ji >= 0 && f[ji] ? f[ji] : `${date}|${f[mi] || ''}`;
    if (!groups.has(key)) groups.set(key, { date, memo: (mi >= 0 && f[mi]) || 'Journal import', lines: [], _seq: seq++ });
    groups.get(key).lines.push({ account, debitCents: Math.abs(debit), creditCents: Math.abs(credit) });
  }
  return finish([...groups.values()].sort((a, b) => a._seq - b._seq), skipped, 'csv');
}
function finish(entries, skipped, format) {
  const ok = [], bad = [];
  for (const e of entries) {
    const d = e.lines.reduce((s, l) => s + l.debitCents, 0);
    const c = e.lines.reduce((s, l) => s + l.creditCents, 0);
    delete e._seq;
    if (e.lines.length >= 2 && d === c && d > 0) ok.push({ ...e, totalCents: d });
    else bad.push({ ...e, debitCents: d, creditCents: c, reason: e.lines.length < 2 ? '少于两行' : '借贷不平' });
  }
  return { format, entries: ok, rejected: bad, skipped };
}
export function parseMigrationFile(name, text) {
  if (/\.iif$/i.test(name) || /^!TRNS/m.test(text)) return parseIif(text);
  return parseJournalCsv(text);
}
/** 试算校验：导入后借贷总计（预览对账用）。 */
export function trialTotals(entries) {
  return {
    debitCents: entries.reduce((s, e) => s + e.lines.reduce((a, l) => a + l.debitCents, 0), 0),
    creditCents: entries.reduce((s, e) => s + e.lines.reduce((a, l) => a + l.creditCents, 0), 0),
  };
}
