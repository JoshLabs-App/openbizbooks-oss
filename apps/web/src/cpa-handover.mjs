// 用途：年底/季末给会计师的「一页人话交接单」预览弹窗、说明复制与报税表格包下载。

import { wb, NATIVE, icons, $, esc, today, fmt, toast, explain, modal, closeModal, rpc } from './wb-state.mjs';
import { getUiLang } from './i18n.mjs';
import { buildAccountantNote as buildNote, gstSummaryLine } from './cpa-note.mjs';
export function buildAccountantNote(summary, formatAmt = fmt, lang = getUiLang()) { return buildNote(summary, formatAmt, lang); }

let currentBundle = null;
let selectedYear = null;
let selectedBook = null;

function uint8ToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function fileIconSvg() {
  return icons?.render ? icons.render('download', 14) : '';
}

function defaultHandoverYear() {
  const tdy = today();
  const curYear = Number(tdy.slice(0, 4)) || 2026;
  const curMonth = Number(tdy.slice(5, 7)) || 1;
  try {
    const bk = rpc('book.get', { bookId: wb.book });
    const fyEnd = Number(bk?.fiscalYearEndMonth);
    if (String(bk?.country || '').toUpperCase() === 'CA'
      && String(bk?.legalForm || '').toLowerCase() === 'corporation'
      && Number.isInteger(fyEnd) && fyEnd >= 1 && fyEnd < 12) {
      const curFy = curMonth > fyEnd ? curYear + 1 : curYear;
      const closedFy = curFy - 1;
      const closedDueIdx = closedFy * 12 + (fyEnd - 1) + 6;
      const curIdx = curYear * 12 + (curMonth - 1);
      return curIdx <= closedDueIdx ? closedFy : curFy;
    }
  } catch { /* ignore */ }
  return curYear;
}

const FILE_TITLE_ZH = [
  [/trial_balance/i, '试算平衡表', 'CSV'],
  [/general_ledger/i, '分类总账与凭证流水', 'CSV'],
  [/t2125|schedule_c|income_tax/i, '年度经营报税汇总表', 'CSV'],
  [/gst_hst|vat|sales_tax/i, '销售税申报汇总表', 'CSV'],
  [/audit_memo|readme|handover/i, '会计师交接与审计说明', 'MD'],
];

function describeCpaFile(filename) {
  const name = String(filename || '');
  for (const [re, label, ext] of FILE_TITLE_ZH) {
    if (re.test(name)) return { label, badge: ext };
  }
  const ext = (name.split('.').pop() || 'FILE').toUpperCase().slice(0, 4);
  return { label: name, badge: ext };
}

function renderHandoverModal(bundle) {
  const s = bundle.summary || {};
  const af = s.auditFindings || {};
  const tdy = today();
  const curYear = Number(tdy.slice(0, 4)) || 2026;
  const curMonth = Number(tdy.slice(5, 7)) || 1;
  const fyEnd = Number(s.fiscalYearEndMonth) || 12;
  const isCaCorpCustom = String(s.country || '').toUpperCase() === 'CA'
    && String(s.legalForm || '').toLowerCase() === 'corporation'
    && fyEnd >= 1 && fyEnd < 12;
  const years = [];
  if (isCaCorpCustom && curMonth > fyEnd) years.push(curYear + 1);
  years.push(curYear, curYear - 1, curYear - 2);
  if (selectedYear && !years.includes(selectedYear)) years.push(selectedYear);
  if (s.year && !years.includes(s.year)) years.push(s.year);
  years.sort((a, b) => b - a);

  const yearOpts = years.map((y) => `<option value="${y}"${y === s.year ? ' selected' : ''}>${y} 年</option>`).join('');
  const balanced = !!s.trialBalance?.isBalanced;
  const issues = af.totalIssues || 0;
  const gstText = gstSummaryLine(s, fmt);
  const note = buildAccountantNote(s, fmt);
  const files = bundle.files || [];

  const fileRows = files.map((f, idx) => {
    const meta = describeCpaFile(f.filename);
    return `
    <button type="button" class="m-cell" onclick="window.OBB.app.downloadCpaFile(${idx})">
      <span class="m-cell-icon tone-tax" style="font-size:var(--fs-2xs);font-weight:800;">${esc(meta.badge)}</span>
      <div class="m-cell-body">
        <span class="m-cell-label">${esc(meta.label)}</span>
        <span class="m-cell-sub mono">${esc(f.filename)}</span>
      </div>
      <div class="m-cell-right" style="color:var(--primary);font-weight:600;">${fileIconSvg()}<span>下载</span></div>
    </button>`;
  }).join('');

  modal('obb-cpa-modal', `
    <div class="m-sheet-nav">
      <select aria-label="选择交接年份" class="jm-period-year" style="height:32px;font-size:var(--fs-sm);" onchange="window.OBB.app.changeCpaYear(this.value)">${yearOpts}</select>
      <span class="m-nav-title" style="font-size:var(--fs-md);">给会计师的报税交接包</span>
      <button type="button" class="m-nav-act is-close" aria-label="关闭" onclick="window.OBB.app.closeModal('obb-cpa-modal')">✕</button>
    </div>

    <div style="display:flex;flex-wrap:wrap;gap:6px;">
      <span class="pill ${balanced ? 'pill-income' : 'pill-expense'}">${balanced ? '借贷配平 ✓' : '待核对分录'}</span>
      <span class="pill pill-subtle">已记 ${s.transactionsCount || 0} 笔（${s.receiptsWithDriveCount || 0} 张原图）</span>
      <span class="pill ${issues > 0 ? 'pill-tax' : 'pill-subtle'}">待顺手核对 ${issues} 项</span>
      ${(af.ownerGovernanceNotesZh || []).length ? '<span class="pill pill-income">已自动附注归档说明 ✓</span>' : ''}
    </div>

    <div class="m-group" style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:var(--space-3) var(--space-2);gap:var(--space-1);text-align:center;">
      <div style="min-width:0;padding:0 var(--space-1);">
        <div style="font-size:var(--fs-2xs);color:var(--text-secondary);">不含税收入</div>
        <div class="num" style="font-size:clamp(13px,3.8vw,16px);font-weight:700;color:var(--income-text);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${fmt(s.revenueCents)}</div>
      </div>
      <div style="min-width:0;padding:0 var(--space-1);border-left:1px solid var(--border-subtle);border-right:1px solid var(--border-subtle);">
        <div style="font-size:var(--fs-2xs);color:var(--text-secondary);">不含税支出</div>
        <div class="num" style="font-size:clamp(13px,3.8vw,16px);font-weight:700;color:var(--expense-text);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${fmt(s.expenseCents)}</div>
      </div>
      <div style="min-width:0;padding:0 var(--space-1);">
        <div style="font-size:var(--fs-2xs);color:var(--text-secondary);">账面净利润</div>
        <div class="num" style="font-size:clamp(13px,3.8vw,16px);font-weight:700;color:${(s.netIncomeCents || 0) >= 0 ? 'var(--income-text)' : 'var(--expense-text)'};margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${fmt(s.netIncomeCents, { sign: true })}</div>
      </div>
    </div>
    ${gstText ? `<div style="font-size:var(--fs-xs);color:var(--tax-text);padding:0 var(--space-1);">${esc(gstText)}</div>` : ''}

    <div class="m-section">
      <div class="m-section-label">发给会计师的一段话（免打字）</div>
      <div class="m-group" style="padding:10px var(--space-3);">
        <textarea id="cpa-note-text" class="command-input-field" rows="5" readonly style="width:100%;border:none;padding:0;background:transparent;font-size:var(--fs-xs);line-height:1.55;">${esc(note)}</textarea>
      </div>
      <button type="button" class="btn btn-primary" style="width:100%;margin-top:6px;" onclick="window.OBB.app.copyCpaNote()">复制交接说明发给会计师</button>
    </div>

    <div class="m-section">
      <div class="m-section-label">会计批注与访问记录</div>
      <div class="m-group" id="cpa-notes-box" style="padding:10px var(--space-3);font-size:var(--fs-xs);line-height:1.55;">${wb.cloud?.signedIn ? '正在读取会计批注…' : '登录账号并把交接链接发给会计师后，批注会出现在这里，可直接回复。'}</div>
    </div>

    <div class="m-section">
      <div class="m-section-label">随附报税表格与底账（轻触直接下载）</div>
      <div class="m-group">
        ${fileRows}
        <button type="button" class="m-cell" onclick="window.OBB.app.exportLedger()">
          <span class="m-cell-icon tone-gray" style="font-size:var(--fs-2xs);font-weight:800;">DB</span>
          <div class="m-cell-body">
            <span class="m-cell-label">完整复式底账数据库</span>
            <span class="m-cell-sub mono">openbizbooks-${esc(today())}.sqlite</span>
          </div>
          <div class="m-cell-right" style="color:var(--primary);font-weight:600;">${fileIconSvg()}<span>导出</span></div>
        </button>
      </div>
    </div>
  `);
}

export function openCpaHandoverModal(yearArg) {
  if (selectedBook !== wb.book) {
    selectedBook = wb.book;
    selectedYear = null;
  }
  selectedYear = Number(yearArg) || selectedYear || defaultHandoverYear();
  try {
    currentBundle = rpc('cfo.cpaExport', { bookId: wb.book, asOfDate: today(), year: selectedYear });
  } catch (e) {
    toast(explain(e), 'error');
    return;
  }
  renderHandoverModal(currentBundle);
  loadCpaNotes();
}

export async function loadCpaNotes() {
  const box = $('cpa-notes-box');
  if (!box || !wb.cloud?.signedIn) return;
  try {
    const [notes, audit] = await Promise.all([wb.cloud.cpaNotes(wb.book), wb.cloud.cpaAudit(wb.book)]);
    const auditLine = audit.length ? `<div style="color:var(--text-secondary);">最近访问：${esc(audit.slice(0, 3).map((a) => `${a.action} ${new Date(a.createdAt).toLocaleDateString()}`).join(' · '))}</div>` : '';
    box.innerHTML = (notes.length ? notes.map((n) => `
      <div style="padding:6px 0;border-bottom:1px solid var(--border-subtle);">
        <strong>${esc(n.authorName)}</strong> <span style="color:var(--text-secondary);">${esc(n.status)}</span>
        <div>${esc(n.note)}</div>
        ${n.ownerReply ? `<div style="color:var(--primary);">我的回复：${esc(n.ownerReply)}</div>` : `
        <div style="display:flex;gap:6px;margin-top:4px;">
          <input id="cpa-reply-${esc(n.id)}" class="command-input-field" placeholder="回复会计师…" style="flex:1;">
          <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.replyCpaNote('${esc(n.id)}')">回复</button>
        </div>`}
      </div>`).join('') : '会计师还没有批注。') + auditLine;
  } catch { box.textContent = '批注读取失败，稍后再试。'; }
}

export async function replyCpaNote(noteId) {
  const input = $(`cpa-reply-${noteId}`);
  const reply = input?.value?.trim();
  if (!reply) return;
  try {
    await wb.cloud.cpaReply(noteId, reply);
    toast('已回复会计师，会计师在交接链接里能看到。', 'ok');
    loadCpaNotes();
  } catch (e) { toast(explain(e), 'error'); }
}

export function changeCpaYear(y) {
  openCpaHandoverModal(Number(y));
}

function legacyCopyTextarea(el) {
  if (!el) return false;
  el.focus();
  el.select();
  try { return document.execCommand('copy'); } catch { return false; }
}

export function copyCpaNote() {
  const el = $('cpa-note-text');
  const text = el?.value || '';
  if (!text) return;
  const done = () => toast('已复制交接说明，可直接粘贴发给会计师 ✓', 'ok');
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done, () => {
      if (legacyCopyTextarea(el)) done();
      else toast('请手动长按或全选复制上方说明。', 'info');
    });
    return;
  }
  if (legacyCopyTextarea(el)) done();
  else toast('请手动长按或全选复制上方说明。', 'info');
}

export function downloadCpaFile(idx) {
  const f = currentBundle?.files?.[idx];
  if (!f) return;
  const bytes = new TextEncoder().encode(f.content ?? '');
  if (NATIVE) {
    NATIVE.post({ type: 'saveFile', name: f.filename, base64: uint8ToBase64(bytes) });
    return;
  }
  const blob = new Blob([bytes], { type: f.mimeType || 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = f.filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast(`已导出 ${esc(f.filename)}`, 'ok');
}

export { closeModal };
