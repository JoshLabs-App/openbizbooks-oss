// 用途：银行流水文件解析纯函数（CSV/OFX/QIF → {date, description, amount} 行；金额只做文本规范化，算钱仍归内核）。

export function normalizeDate(raw) {
  const s = String(raw || '').trim();
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return '';
}

export function normalizeAmount(raw) {
  let s = String(raw ?? '').trim().replace(/[$,\s]/g, '');
  if (!s) return '';
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  if (!/^[+-]?\d+(\.\d{1,2})?$/.test(s)) return '';
  const v = Number(s);
  if (!Number.isFinite(v) || v === 0) return '';
  return (neg && v > 0 ? -v : v).toFixed(2);
}

function splitCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

export function parseBankCsv(text) {
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return { rows: [], skipped: 0, format: 'csv' };
  const header = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const find = (...names) => header.findIndex((h) => names.some((n) => h.includes(n)));
  let di = find('date', '日期'), ai = find('amount', '金额'), dsi = find('description', 'memo', 'name', 'payee', '摘要', '说明');
  const debitI = find('debit', 'withdrawal', '支出'), creditI = find('credit', 'deposit', '收入', '存入');
  const hasHeader = di >= 0 && (ai >= 0 || debitI >= 0 || creditI >= 0);
  if (!hasHeader) { di = 0; dsi = 1; ai = 2; }
  const rows = []; let skipped = 0;
  for (const line of lines.slice(hasHeader ? 1 : 0)) {
    const cells = splitCsvLine(line);
    const date = normalizeDate(cells[di]);
    let amount = ai >= 0 ? normalizeAmount(cells[ai]) : '';
    if (!amount && (debitI >= 0 || creditI >= 0)) {
      const debit = debitI >= 0 ? normalizeAmount(cells[debitI]) : '';
      const credit = creditI >= 0 ? normalizeAmount(cells[creditI]) : '';
      if (credit) amount = credit.startsWith('-') ? credit.slice(1) : credit;
      else if (debit) amount = debit.startsWith('-') ? debit : `-${debit}`;
    }
    if (!date || !amount) { skipped++; continue; }
    rows.push({ date, description: String(cells[dsi] || '').slice(0, 120), amount });
  }
  return { rows, skipped, format: 'csv' };
}

export function parseOfx(text) {
  const rows = []; let skipped = 0;
  const blocks = String(text || '').split(/<STMTTRN>/i).slice(1);
  for (const b of blocks) {
    const get = (tag) => (b.match(new RegExp(`<${tag}>([^<\n\r]+)`, 'i')) || [])[1]?.trim() || '';
    const date = normalizeDate(get('DTPOSTED'));
    const amount = normalizeAmount(get('TRNAMT'));
    const description = (get('NAME') || get('MEMO')).slice(0, 120);
    if (!date || !amount) { skipped++; continue; }
    rows.push({ date, description, amount });
  }
  return { rows, skipped, format: 'ofx' };
}

export function parseQif(text) {
  const rows = []; let skipped = 0; let cur = {};
  const flush = () => {
    if (!cur.date && !cur.amount) return;
    const date = normalizeDate(cur.date); const amount = normalizeAmount(cur.amount);
    if (date && amount) rows.push({ date, description: String(cur.description || '').slice(0, 120), amount });
    else skipped++;
    cur = {};
  };
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim();
    if (t === '^') flush();
    else if (/^D/.test(t)) cur.date = t.slice(1);
    else if (/^T/.test(t)) cur.amount = t.slice(1);
    else if (/^[PM]/.test(t)) cur.description = t.slice(1);
  }
  flush();
  return { rows, skipped, format: 'qif' };
}

export function parseBankFile(name, text) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.ofx') || lower.endsWith('.qfx') || /<OFX>/i.test(text)) return parseOfx(text);
  if (lower.endsWith('.qif') || /^!Type:/m.test(text)) return parseQif(text);
  return parseBankCsv(text);
}

// 与已有分录按「日期+金额」匹配（金额转分比较只为匹配标记，不入账算钱）
export function matchRows(rows, entries) {
  const key = (date, cents) => `${date}|${cents}`;
  const pool = new Map();
  for (const e of entries || []) {
    const cents = e.amountCents ?? e.cents ?? null;
    if (cents === null || !e.date) continue;
    const k = key(String(e.date).slice(0, 10), cents);
    if (!pool.has(k)) pool.set(k, []);
    pool.get(k).push(e.id);
  }
  return rows.map((r) => {
    const cents = Math.round(Number(r.amount) * 100);
    const ids = pool.get(key(r.date, cents)) || pool.get(key(r.date, -cents)) || [];
    const matchedId = ids.length ? ids.shift() : null;
    return { ...r, matchedId };
  });
}

export function chunkRows(rows, size = 100) {
  const out = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}
