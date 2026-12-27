// 用途：对话内零 Token 规则直答卡片、统一连续聊天时间线渲染、快捷指令面板（/）与常用问法自沉淀引擎。

import { formatStatusAnswer, formatWhatIfAnswer, DEFAULT_COLLEAGUE_NAME, normalizeColleagueName } from './colleague.mjs';
import { listSavedWheels, runSavedWheelBySlug, recordAiTurn, renderRefineBoxHtml } from './ai-wheels.mjs';
import {
  syncChatTimelineBook, hydrateChatHistoryBook, appendChatExchange, unlinkAnswerExchanges,
  clearChatTimelineData, loadOlderChatHistory, toggleOlderChatHistory, clearComposerDraft, renderChatTimelineHtml, scrollLatestChatTurn,
} from './chat-history.mjs';
import {
  renderDirectCardByRef, renderOrphanDirectCardsHtml, syncDirectEntriesBook, hydrateDirectEntriesBook, clearDirectEntries,
} from './direct-entry.mjs';
import { chartBody, drawCharts, pinSpec } from './ledger-view.mjs';
import { inferStatusFocus, resolveRange, rangeLabel, BUILTIN_COMMANDS, matchCommands } from './quick-parse.mjs';
import { setAnswerSpeechText, renderSpeakBtnHtml } from './voice.mjs';
import {
  wb, icons, $, esc, today, uid, fmt, toast, idbGet, idbSet, persist, rpc, tool, acctName, switchTab, autoGrow,
} from './wb-state.mjs';

export { loadOlderChatHistory, toggleOlderChatHistory };

const TONE_COLOR = {
  tax: 'var(--tax-text)',
  income: 'var(--income-text)',
  expense: 'var(--expense-text)',
  neutral: 'var(--text-primary)',
};

const LS_ANSWERS_PREFIX = 'obb_chat_answers_v1:';
const IDB_ANSWERS_PREFIX = 'chatAnswers:';
const MAX_IDB_ANSWERS = 500;
const MAX_LS_ANSWERS = 150;

const answersByBook = new Map();
const hydratedAnswerBooks = new Map();
const clearedAnswerBooks = new Set();

let answers = [];
let answersBook = null;
let freshAnswerId = null;
let cmdPaletteOpen = false;
let cmdActiveIdx = 0;
let cmdItems = [];
var onRunQuery;

export function bindQueryRunner(fn) {
  onRunQuery = fn;
}

export function resetAnswersMemoryForTest() {
  answersByBook.clear();
  hydratedAnswerBooks.clear();
  clearedAnswerBooks.clear();
  answers = [];
  answersBook = null;
  freshAnswerId = null;
}

function mergeAnswersNewestFirst(newerList = [], olderList = []) {
  const seen = new Set();
  const out = [];
  for (const a of [...newerList, ...olderList]) {
    if (!a || typeof a !== 'object' || !a.id || seen.has(a.id)) continue;
    seen.add(a.id);
    out.push(a);
    if (out.length >= MAX_IDB_ANSWERS) break;
  }
  return out;
}

function saveAnswersForBook(bookId, list) {
  const b = String(bookId || 'default');
  const bounded = list.slice(0, MAX_IDB_ANSWERS);
  answersByBook.set(b, bounded);
  if (b === wb.book) answers = bounded;
  try { localStorage.setItem(`${LS_ANSWERS_PREFIX}${b}`, JSON.stringify(bounded.slice(0, MAX_LS_ANSWERS))); } catch { /* ignore */ }
  idbSet(`${IDB_ANSWERS_PREFIX}${b}`, bounded).catch(() => {});
}

export async function hydrateAnswersBook(bookId = wb.book) {
  const b = String(bookId || 'default');
  if (!answersByBook.has(b) && !clearedAnswerBooks.has(b)) {
    try {
      const raw = localStorage.getItem(`${LS_ANSWERS_PREFIX}${b}`);
      const parsed = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed)) answersByBook.set(b, parsed);
    } catch { /* ignore */ }
  }
  if (b === wb.book) answers = answersByBook.get(b) || [];
  const pAns = hydratedAnswerBooks.has(b)
    ? hydratedAnswerBooks.get(b)
    : (() => {
      const job = (async () => {
        try {
          const saved = await idbGet(`${IDB_ANSWERS_PREFIX}${b}`);
          if (clearedAnswerBooks.has(b) || !Array.isArray(saved) || !saved.length) return answersByBook.get(b) || [];
          const cur = answersByBook.get(b) || [];
          const merged = mergeAnswersNewestFirst(cur, saved);
          const changed = merged.length !== cur.length || merged.some((x, idx) => cur[idx]?.id !== x.id);
          answersByBook.set(b, merged);
          try { localStorage.setItem(`${LS_ANSWERS_PREFIX}${b}`, JSON.stringify(merged.slice(0, MAX_LS_ANSWERS))); } catch { /* ignore */ }
          if (wb.book === b) {
            answers = merged;
            if (changed) wb.onRenderAll?.();
          }
          return merged;
        } catch {
          return answersByBook.get(b) || [];
        }
      })();
      hydratedAnswerBooks.set(b, job);
      return job;
    })();
  await Promise.all([pAns, hydrateDirectEntriesBook(b), hydrateChatHistoryBook(b)]);
  return answersByBook.get(b) || [];
}

export function syncAnswersBook() {
  const b = String(wb.book || 'default');
  if (answersBook !== b) {
    answersBook = b;
    freshAnswerId = null;
    if (!answersByBook.has(b) && !clearedAnswerBooks.has(b)) {
      try {
        const raw = localStorage.getItem(`${LS_ANSWERS_PREFIX}${b}`);
        const parsed = raw ? JSON.parse(raw) : null;
        if (Array.isArray(parsed)) answersByBook.set(b, parsed);
      } catch { /* ignore */ }
    }
    answers = answersByBook.get(b) || [];
    if (!hydratedAnswerBooks.has(b) && !clearedAnswerBooks.has(b)) hydrateAnswersBook(b);
  } else {
    answers = answersByBook.get(b) || answers;
  }
  syncDirectEntriesBook(b);
  syncChatTimelineBook(b);
}

export const normQuery = (s) => String(s || '').trim().replace(/[?？!！。.，,\s]+/g, ' ').trim().toLowerCase();

function colleagueLabel() {
  try {
    const b = rpc('book.get', { bookId: wb.book });
    return normalizeColleagueName(b?.profile?.colleagueName);
  } catch {
    return DEFAULT_COLLEAGUE_NAME;
  }
}

function readWorkspace(book) {
  if (!wb.k || book !== wb.book) return null;
  try { return rpc('book.get', { bookId: book })?.workspace || null; } catch { return null; }
}

function writeWorkspacePatch(patch, book) {
  if (!wb.k || book !== wb.book) return;
  try {
    rpc('book.update', { bookId: book, changes: { workspace: patch } });
    persist();
  } catch { /* fallback localStorage below */ }
}

export function loadSavedCommands(book = wb.book) {
  let local = [];
  try { local = JSON.parse(localStorage.getItem(`obb_saved_cmds_${book}`) || '[]'); } catch { local = []; }
  const ws = readWorkspace(book);
  if (!ws) return local;
  const synced = Array.isArray(ws.savedCommands) ? ws.savedCommands : [];
  if (!synced.length && local.length) {
    writeWorkspacePatch({ savedCommands: local.slice(0, 24) }, book);
    return local;
  }
  return synced;
}

function writeSavedCommands(list, book = wb.book) {
  const bounded = list.slice(0, 24);
  try { localStorage.setItem(`obb_saved_cmds_${book}`, JSON.stringify(bounded)); } catch { /* private mode */ }
  writeWorkspacePatch({ savedCommands: bounded }, book);
}

function loadLearnedQueries(book = wb.book) {
  let local = {};
  try { local = JSON.parse(localStorage.getItem(`obb_learned_queries_${book}`) || '{}'); } catch { local = {}; }
  const ws = readWorkspace(book);
  if (!ws) return local;
  const synced = ws.learnedQueries && typeof ws.learnedQueries === 'object' ? ws.learnedQueries : {};
  if (!Object.keys(synced).length && Object.keys(local).length) {
    writeWorkspacePatch({ learnedQueries: local }, book);
    return local;
  }
  return { ...local, ...synced };
}

export function saveLearnedQuery(raw, parsed, book = wb.book) {
  const key = normQuery(raw);
  if (!key) return;
  try {
    const map = loadLearnedQueries(book);
    map[key] = { tool: parsed.tool, args: parsed.args || {}, summary: parsed.summary || raw, status: parsed.status || null, chart: parsed.chart || null };
    try { localStorage.setItem(`obb_learned_queries_${book}`, JSON.stringify(map)); } catch { /* private mode */ }
    writeWorkspacePatch({ learnedQueries: map }, book);
  } catch { /* private mode */ }
}

export function matchLearnedQuery(raw, book = wb.book) {
  const key = normQuery(raw);
  if (!key) return null;
  const saved = loadSavedCommands(book).find((c) => normQuery(c.query) === key || normQuery(c.slash) === key);
  if (saved?.parsed) return saved.parsed;
  return loadLearnedQueries(book)[key] || null;
}

export function renderCmdPalette(filterText = '') {
  const box = $('wb-cmd-palette');
  if (!box) return;
  if (!cmdPaletteOpen) { box.hidden = true; box.innerHTML = ''; return; }
  const saved = loadSavedCommands();
  const wheelCmds = listSavedWheels(true).map((w) => ({
    id: w.id,
    slash: `/${w.slug}`,
    label: w.title,
    desc: '我的小工具',
    wheelSlug: w.slug,
    customWheel: true,
  }));
  cmdItems = [...wheelCmds.filter((w) => {
    const f = String(filterText || '').replace(/^\//, '').trim().toLowerCase();
    return !f || w.slash.toLowerCase().includes(f) || w.label.toLowerCase().includes(f);
  }), ...matchCommands(filterText, saved)];
  if (!cmdItems.length) {
    box.hidden = false;
    box.innerHTML = `<div class="cmd-palette-head"><span>没有匹配的指令（直接按回车查账或记账）</span><button class="cmd-del" onclick="window.OBB.app.closeCmdPalette()">✕</button></div>`;
    return;
  }
  cmdActiveIdx = Math.max(0, Math.min(cmdActiveIdx, cmdItems.length - 1));
  box.hidden = false;
  box.innerHTML = `
    <div class="cmd-palette-head">
      <span>快捷查账</span>
      <button class="cmd-del" onclick="window.OBB.app.closeCmdPalette()" aria-label="关闭指令面板">✕</button>
    </div>` + cmdItems.map((it, idx) => `
    <div class="cmd-item${idx === cmdActiveIdx ? ' is-active' : ''}" role="option" aria-selected="${idx === cmdActiveIdx}" onclick="window.OBB.app.runCmdPaletteItem(${idx})">
      <div class="cmd-item-main">
        <span class="cmd-slash">${esc(it.slash)}</span>
        <span class="cmd-label">${esc(it.label)}</span>
        <span class="cmd-desc">${esc(it.desc || '')}</span>
      </div>
      ${it.custom ? `<button type="button" class="cmd-del" title="移除常用指令" onclick="event.stopPropagation(); window.OBB.app.removeSavedCommand(${esc(JSON.stringify(it.id))})">删除</button>` : ''}
    </div>`).join('');
}

export function toggleCmdPalette() {
  cmdPaletteOpen = !cmdPaletteOpen;
  cmdActiveIdx = 0;
  renderCmdPalette($('wb-command-input')?.value.startsWith('/') ? $('wb-command-input').value : '');
}

export function closeCmdPalette() {
  if (!cmdPaletteOpen) return;
  cmdPaletteOpen = false;
  renderCmdPalette('');
}

export function handleCommandInputChange(val) {
  const s = String(val || '');
  if (s.startsWith('/') && !/\s/.test(s)) {
    cmdPaletteOpen = true;
    cmdActiveIdx = 0;
    renderCmdPalette(s);
  } else if (cmdPaletteOpen && !s.startsWith('/')) {
    closeCmdPalette();
  }
}

export function handleCommandKeydown(e) {
  if (cmdPaletteOpen && cmdItems.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); cmdActiveIdx = (cmdActiveIdx + 1) % cmdItems.length; renderCmdPalette($('wb-command-input')?.value || ''); return true; }
    if (e.key === 'ArrowUp') { e.preventDefault(); cmdActiveIdx = (cmdActiveIdx - 1 + cmdItems.length) % cmdItems.length; renderCmdPalette($('wb-command-input')?.value || ''); return true; }
    if (e.key === 'Escape') { e.preventDefault(); closeCmdPalette(); return true; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); runCmdPaletteItem(cmdActiveIdx); return true; }
  }
  return false;
}

export function runCmdPaletteItem(idx) {
  const it = cmdItems[idx];
  closeCmdPalette();
  if (!it) return;
  if (it.customWheel && it.wheelSlug) {
    runSavedWheelBySlug(it.wheelSlug, it.label);
    return;
  }
  if (it.custom && it.parsed) {
    showAnswer(it.parsed, `快捷指令：「${it.label}」`, it.query);
    return;
  }
  onRunQuery?.(it.query);
}

export function saveAnswerCommand(idx) {
  syncAnswersBook();
  const a = answers[idx];
  if (!a) return;
  const query = (a.rawQuery || a.spec.title || '').trim();
  if (!query) return;
  const list = loadSavedCommands();
  if (list.some((c) => normQuery(c.query) === normQuery(query))) { toast('这条指令已经在 `/ 指令` 清单里了。'); return; }
  const nextNum = list.length + 1;
  list.unshift({
    id: `cmd-${uid()}`,
    slash: `/常用${nextNum}`,
    label: query.length > 22 ? `${query.slice(0, 22)}…` : query,
    desc: a.spec.title || '常用查账',
    query,
    parsed: a.parsed || null,
    custom: true,
  });
  writeSavedCommands(list);
  wb.onRenderAll();
  toast(`已存为快捷指令：「${esc(query)}」 ✓ 以后点「/ 指令」就能直接看。`, 'ok');
}

export function removeSavedCommand(id) {
  const list = loadSavedCommands().filter((c) => c.id !== id);
  writeSavedCommands(list);
  renderCmdPalette($('wb-command-input')?.value.startsWith('/') ? $('wb-command-input').value : '');
  wb.onRenderAll();
  toast('已从快捷指令移除。', 'info');
}

export function showAnswer(parsed, source, rawQuery = '') {
  syncAnswersBook();
  closeCmdPalette();
  clearedAnswerBooks.delete(String(wb.book || 'default'));
  let kind = 'list';
  let spec;
  const promptText = rawQuery || String(source || '').replace(/^你问：「|」.*$/g, '').trim();
  if (parsed.tool === 'get_tax_and_cashflow_status') {
    kind = 'status';
    const focus = parsed.status?.focus || inferStatusFocus(promptText || source || '');
    const taxRange = parsed.status?.taxRange || null;
    spec = { title: parsed.summary || '财务同事回答', args: parsed.args || {}, focus, taxRange };
  } else if (parsed.tool === 'apply_industry_pack') {
    kind = 'industry';
    spec = { title: parsed.summary || '千人千面专属工作台', res: parsed.industryResult || {} };
  } else if (parsed.tool === 'run_what_if') {
    kind = 'whatif';
    spec = { title: parsed.summary || '事前参谋推演', args: parsed.args || {} };
  } else if (parsed.chart) {
    kind = 'chart';
    spec = { title: parsed.chart.title, args: parsed.args, metric: parsed.chart.metric, range: parsed.chart.range };
  } else if (parsed.args?.group_by) {
    kind = 'chart';
    spec = { title: parsed.summary || '图表', args: parsed.args, metric: parsed.args.entry_kind === 'expense' ? 'expense' : 'both', range: { kind: 'thisYear' } };
  } else {
    spec = { title: parsed.summary || '查账结果', args: parsed.args || {} };
  }
  const id = uid();
  freshAnswerId = id;
  const record = { id, kind, spec, source, rawQuery: promptText, parsed };
  const next = [record, ...answers];
  saveAnswersForBook(wb.book, next);
  appendChatExchange({
    bookId: wb.book,
    userText: promptText || spec.title,
    aiText: '',
    kind: 'answer',
    answerId: id,
    answerSnapshot: { id, answerKind: kind, kind, spec, source, rawQuery: promptText, parsed },
    turnMeta: { mode: parsed.tool || kind, summary: spec.title || promptText },
  });
  recordAiTurn(promptText, parsed.tool || kind, spec.title || promptText);
  const input = $('wb-command-input');
  if (input) { input.value = ''; autoGrow(input); }
  clearComposerDraft(wb.book);
  switchTab('colleague');
  renderAnswers();
  $('wb-answers')?.scrollIntoView({ behavior: 'smooth', block: 'end' });
}

function renderFollowUps(list = []) {
  if (!list.length) return '';
  return `<div class="ans-followups"><span class="ans-followup-label">接着问：</span>${list.map((q) =>
    `<span class="suggestion-chip" role="button" tabindex="0" onclick="window.OBB.app.askChip(${esc(JSON.stringify(q))})">${esc(q)}</span>`).join('')}</div>`;
}

function renderStatusCardBody(spec) {
  const t = today();
  let st = tool('get_tax_and_cashflow_status', { as_of: t, ...spec.args });
  let rangeName = spec.taxRange && spec.taxRange.kind !== 'thisQuarterFull' ? rangeLabel(spec.taxRange) : null;
  if (spec.focus === 'tax' && spec.taxRange?.kind === 'thisQuarterFull' && st.salesTax?.filingFrequency !== 'quarterly') {
    const q = resolveRange({ kind: 'thisQuarterFull' }, t);
    st = tool('get_tax_and_cashflow_status', { as_of: t, period_start: q.date_from, period_end: q.date_to });
    rangeName = '本季';
  }
  if (spec.focus === 'safe_spend') {
    try {
      const safe = rpc('cfo.safeToSpend', { bookId: wb.book, asOfDate: t });
      st = { ...st, cashflow: { ...st.cashflow, safeToSpendCents: safe.safeToSpendCents, taxSetAsideCents: safe.totalTaxReserveCents } };
    } catch { /* fallback to status cashflow */ }
  }
  const view = formatStatusAnswer(st, { focus: spec.focus, rangeName }, fmt, acctName);
  const rowsHtml = (view.rows || []).map((r) => `
    <div class="ans-formula-row${r.bold ? ' is-total' : ''}">
      <span>${esc(r.label)}</span>
      <span class="num"${r.tone ? ` style="color:${TONE_COLOR[r.tone]};"` : ''}>${esc(r.value)}</span>
    </div>`).join('');
  const firstDup = spec.focus === 'duplicates' ? st.duplicateSuspects?.groups?.[0] : null;
  const drillBtn = firstDup
    ? `<button class="btn btn-primary btn-xs" onclick="window.OBB.app.openDuplicateModal(${esc(JSON.stringify(firstDup.date))},${Number(firstDup.eachCents)})">核对合并</button>`
    : view.drillKind
      ? `<button class="btn btn-secondary btn-xs" onclick="window.OBB.app.drill('${view.drillKind}')">${esc(view.drillLabel || '查分录')}</button>`
      : '';
  return {
    title: view.title,
    drillBtn,
    html: `
      <div class="ans-hero tone-${view.tone || 'neutral'}">
        <div class="ans-hero-label">${esc(view.heroLabel)}</div>
        <div class="ans-hero-val num" style="color:${TONE_COLOR[view.tone || 'neutral']};">${esc(view.heroValue)}</div>
        <div class="ans-verdict">${esc(view.verdict)}</div>
      </div>
      ${rowsHtml ? `<div class="ans-formula">${rowsHtml}</div>` : ''}
      ${view.footnote ? `<div class="ans-footnote">${esc(view.footnote)}</div>` : ''}
      ${renderFollowUps(view.followUps)}`,
  };
}

function renderWhatIfCardBody(spec) {
  const args = spec.args || {};
  let req = { scenario: args.scenario };
  if (args.scenario === 'equipment_purchase' || args.scenario === 'hire_employee') {
    const ev = rpc('keypad.evaluate', { expression: String(args.amount || '0') });
    const cents = ev.valid ? ev.cents : 0;
    req = args.scenario === 'equipment_purchase'
      ? { scenario: 'equipment_purchase', purchaseCents: cents, amountIsGross: !!args.amount_is_gross }
      : (args.is_annual
        ? { scenario: 'hire_employee', annualSalaryCents: cents }
        : { scenario: 'hire_employee', monthlyGrossCents: cents });
  }
  let res;
  try {
    res = rpc('cfo.whatIf', { bookId: wb.book, asOfDate: today(), req });
  } catch (e) {
    return {
      title: spec.title || '事前参谋推演',
      drillBtn: '',
      html: `<div class="ans-verdict">${esc(e?.code === 'UNSUPPORTED_COUNTRY' ? '简易计税法（Quick Method）是加拿大 GST/HST 政策，当前账本地区不适用。' : (e?.message || String(e)))}</div>${renderFollowUps(['现在能放心花多少？', '这季要交多少税？'])}`,
    };
  }
  const view = formatWhatIfAnswer(res, fmt);
  const rowsHtml = (view.rows || []).map((r) => `
    <div class="ans-formula-row${r.bold ? ' is-total' : ''}">
      <span>${esc(r.label)}</span>
      <span class="num"${r.tone ? ` style="color:${TONE_COLOR[r.tone]};"` : ''}>${esc(r.value)}</span>
    </div>`).join('');
  return {
    title: view.title,
    drillBtn: `<button class="btn btn-secondary btn-xs" onclick="window.OBB.app.drill('cash')">查现金流水</button>`,
    html: `
      <div class="ans-hero tone-${view.tone || 'neutral'}">
        <div class="ans-hero-label">${esc(view.heroLabel)}</div>
        <div class="ans-hero-val num" style="color:${TONE_COLOR[view.tone || 'neutral']};">${esc(view.heroValue)}</div>
        <div class="ans-verdict">${esc(view.verdict)}</div>
      </div>
      ${rowsHtml ? `<div class="ans-formula">${rowsHtml}</div>` : ''}
      ${view.footnote ? `<div class="ans-footnote">${esc(view.footnote)}</div>` : ''}
      ${renderFollowUps(view.followUps)}`,
  };
}

function renderListCardBody(spec, index) {
  const { limit, ...q } = spec.args || {};
  const res = tool('query_ledger', { ...q, limit: 8 });
  const t = today();
  if (res.scope === 'documents') {
    const overdueCount = res.items.filter((it) => it.dueDate && it.dueDate < t && it.openCents > 0).length;
    const tone = overdueCount > 0 ? 'expense' : (res.totals.openCents > 0 ? 'income' : 'neutral');
    const heroVal = fmt(q.open_only ? res.totals.openCents : res.totals.totalCents);
    const heroLabel = q.open_only ? (q.text ? `「${q.text}」未收欠款` : '客户未收发票总额') : '单据查询合计';
    const verdict = res.count
      ? `共 ${res.count} 张发票${q.open_only ? `未收清${overdueCount ? `（其中 ${overdueCount} 张已逾期）` : '，都在账期内'}` : `，合计 ${fmt(res.totals.totalCents)}`}。`
      : (q.text ? `没有找到「${q.text}」的未结清发票（欠款 ${fmt(0)}）。` : `目前没有客户欠你钱，已发出的发票都结清了（未收 ${fmt(0)}）。`);
    const rows = res.items.map((it) => {
      const isOver = it.dueDate && it.dueDate < t && it.openCents > 0;
      return `<div class="ans-row">
        <span><strong>${esc(it.payload?.customerName || it.summary)}</strong> · <span class="mono">${esc(it.docNumber)}</span>${it.dueDate ? ` · <span style="color:${isOver ? 'var(--expense-text)' : 'var(--text-tertiary)'};">${isOver ? '逾期（到期 ' : '到期 '}${esc(it.dueDate)}${isOver ? '）' : ''}</span>` : ''}</span>
        <span class="num" style="font-weight:700;color:${isOver ? 'var(--expense-text)' : 'var(--income-text)'};">${fmt(q.open_only ? it.openCents : it.totalCents)}</span>
      </div>`;
    }).join('');
    return {
      title: spec.title,
      drillBtn: res.count ? `<button class="btn btn-secondary btn-xs" onclick="window.OBB.app.drill('query', window.OBB.app._answerArgs(${index}))">在账本里看</button>` : '',
      html: `
        <div class="ans-hero tone-${tone}">
          <div class="ans-hero-label">${esc(heroLabel)}</div>
          <div class="ans-hero-val num" style="color:${TONE_COLOR[tone]};">${esc(heroVal)}</div>
          <div class="ans-verdict">${esc(verdict)}</div>
        </div>
        ${rows}${res.count > 8 ? `<div class="ans-footnote">共 ${res.count} 张，这里先列前 8 张。</div>` : ''}
        ${renderFollowUps(['现在能放心花多少？', '这季要交多少税？'])}`,
    };
  }
  const onlyExp = res.totals.expenseCents > 0 && res.totals.incomeCents === 0;
  const onlyInc = res.totals.incomeCents > 0 && res.totals.expenseCents === 0;
  const tone = onlyExp ? 'expense' : onlyInc ? 'income' : 'neutral';
  const heroVal = onlyExp ? fmt(res.totals.expenseCents) : onlyInc ? fmt(res.totals.incomeCents) : `收 ${fmt(res.totals.incomeCents)} / 支 ${fmt(res.totals.expenseCents)}`;
  const rangeNote = q.date_from && q.date_to ? `${q.date_from} 至 ${q.date_to}` : '全部已记流水';
  const verdict = res.count
    ? `${rangeNote}共找到 ${res.count} 笔记录（金额含税）${res.count >= 8 ? '，下方列出最近 8 笔' : ''}。`
    : `${rangeNote}里没有找到符合条件的记录。`;
  const rows = res.items.map((it) => {
    const cat = acctName(it.categoryCode, it.categoryName) || it.entryKind;
    const pay = acctName(it.accountCode, it.accountName);
    const rec = it.createdAt ? it.createdAt.slice(0, 16).replace('T', ' ') : '';
    const memo = (it.memo || '').trim();
    return `<div class="ans-row ans-row-multiline">
      <div style="flex:1;min-width:0;">
        <div class="dup-entry-line"><span class="dup-line-key">时间</span><span>${esc(it.date)}${rec ? ` <span style="color:var(--text-tertiary);">（录入 ${esc(rec)}）</span>` : ''}</span></div>
        <div class="dup-entry-line"><span class="dup-line-key">分类</span><strong>${esc(cat)}</strong></div>
        <div class="dup-entry-line"><span class="dup-line-key">备注</span><span>${memo ? esc(memo) : '<span style="color:var(--text-tertiary);">未填备注</span>'}${pay ? ` · ${esc(pay)}` : ''}</span></div>
      </div>
      <span class="num" style="font-weight:700;color:${it.colorRole === 'expense_red' ? 'var(--expense-text)' : 'var(--income-text)'};">${fmt(it.colorRole === 'expense_red' ? -it.totalCents : it.totalCents, { sign: true })}</span>
    </div>`;
  }).join('');
  return {
    title: spec.title,
    drillBtn: res.count ? `<button class="btn btn-secondary btn-xs" onclick="window.OBB.app.drill('query', window.OBB.app._answerArgs(${index}))">在账本里看</button>` : '',
    html: `
      <div class="ans-hero tone-${tone}">
        <div class="ans-hero-label">${esc(q.text ? `「${q.text}」查询合计` : '流水查询合计')}</div>
        <div class="ans-hero-val num" style="color:${TONE_COLOR[tone]};">${esc(heroVal)}</div>
        <div class="ans-verdict">${esc(verdict)}</div>
      </div>
      ${rows}
      ${renderFollowUps(['这个月钱花哪了？', '这个月赚了多少钱？'])}`,
  };
}

function renderSingleAnswerCardHtml(a, i, { who, flashId, savedList }) {
  const isBuiltinQuery = (q) => BUILTIN_COMMANDS.some((c) => normQuery(c.query) === normQuery(q) || normQuery(c.slash) === normQuery(q));
  const isSavedQuery = (q) => savedList.some((c) => normQuery(c.query) === normQuery(q));
  let title = a.spec.title;
  let actionHtml = '';
  let body = '';
  if (a.kind === 'status') {
    const rendered = renderStatusCardBody(a.spec);
    title = rendered.title;
    actionHtml = rendered.drillBtn;
    body = rendered.html;
  } else if (a.kind === 'industry') {
    const r = a.spec.res || {};
    const accts = (r.accountsSeeded || []).map((x) => x.name).join('、') || '通用个体收支科目';
    const mods = (r.moduleLabels || []).join('、') || '基础收支与报表';
    const cmds = (r.slashCommands || []).join('  ') || '/税  /可支配';
    const tip = (r.tips || [])[0] || '';
    const kvRow = (k, v, mono = false) => `<div style="display:flex;gap:var(--space-3);justify-content:space-between;align-items:flex-start;padding:var(--space-1) 0;"><span style="flex-shrink:0;white-space:nowrap;color:var(--text-secondary);">${esc(k)}</span><span class="${mono ? 'mono' : ''}" style="text-align:right;font-weight:500;">${esc(v)}</span></div>`;
    title = `已按「${r.displayLabel || '你的营生'}」配好专属工作台`;
    actionHtml = `<button class="btn btn-secondary btn-xs" style="white-space:nowrap;" onclick="window.OBB.app.switchTabLedger()">看专属看板</button><button class="btn btn-secondary btn-xs" style="white-space:nowrap;" onclick="window.OBB.app.startMeet()">重新定制</button>`;
    body = `
      <div class="ans-hero tone-income">
        <div class="ans-hero-label">归属行业模板</div>
        <div class="ans-hero-val" style="color:var(--income-text);font-size:var(--fs-xl);">${esc(r.displayLabel || r.industryLabel || '')} <span class="pill pill-subtle">${esc(r.industryLabel || '')}</span></div>
        <div class="ans-verdict">账目分类、常用功能与看板已按你这行的习惯配好。</div>
      </div>
      <div class="ans-formula">
        ${kvRow('专属支出分类', accts)}
        ${kvRow('已自动开启工具', mods)}
        ${kvRow('新增快捷指令', cmds, true)}
        ${r.pinnedChartTitle ? kvRow('已钉上看板', r.pinnedChartTitle) : ''}
      </div>
      ${tip ? `<div class="ans-footnote">本行贴士：${esc(tip)}</div>` : ''}
      ${renderFollowUps(r.examples || ['现在能放心花多少？', '这季要交多少税？'])}`;
  } else if (a.kind === 'whatif') {
    const rendered = renderWhatIfCardBody(a.spec);
    title = rendered.title;
    actionHtml = rendered.drillBtn;
    body = rendered.html;
  } else if (a.kind === 'chart') {
    actionHtml = `<button class="btn btn-secondary btn-xs" onclick="window.OBB.app.pinAnswer(${i})">钉到看板</button>`;
    body = chartBody(a.spec, `ch-ans-${a.id}`);
  } else {
    const rendered = renderListCardBody(a.spec, i);
    title = rendered.title;
    actionHtml = rendered.drillBtn;
    body = rendered.html;
  }
  const canSaveCmd = a.kind !== 'industry' && a.rawQuery && !isBuiltinQuery(a.rawQuery);
  const saveBtn = canSaveCmd
    ? (isSavedQuery(a.rawQuery)
      ? `<span class="pill pill-subtle" style="font-size:var(--fs-2xs);">已存指令 ✓</span>`
      : `<button class="btn btn-secondary btn-xs" onclick="window.OBB.app.saveAnswerCommand(${i})" title="存为常用快捷指令">存为指令</button>`)
    : '';
  const heroSpoken = [
    title,
    ...[...body.matchAll(/class="ans-(?:hero-label|hero-val|verdict)[^"]*"[^>]*>([\s\S]*?)<\/div>/g)]
      .map((m) => m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()),
  ].filter(Boolean).join('。');
  setAnswerSpeechText(a.id, heroSpoken, i === 0);
  const speakBtn = heroSpoken ? renderSpeakBtnHtml(`ans:${a.id}`, `window.OBB.app.speakAnswer(${esc(JSON.stringify(a.id))})`, '听 Bibi 语音播报这条回答') : '';
  const refineBtn = a.kind === 'industry' ? '' : `<button type="button" class="btn btn-secondary btn-xs" style="white-space:nowrap;" onclick="window.OBB.app.openRefineBar('answer',${esc(JSON.stringify(a.id))},${esc(JSON.stringify(a.rawQuery || title))},${esc(JSON.stringify(a.parsed?.tool || a.kind))},${esc(JSON.stringify(title))})">换个办法</button>`;
  return `
    <div class="dash-card answer-card colleague-reply${a.id === flashId ? ' is-fresh' : ''}" id="ans-${esc(a.id)}">
      <div class="dash-card-head">
        <div>
          <div class="say-who" style="margin-bottom:2px;">${icons.render('sparkles', 13)} ${esc(who)} · ${esc(title)}</div>
          ${a.source ? `<div class="ans-source">${esc(a.source)}</div>` : ''}
        </div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
          ${speakBtn}${saveBtn}${actionHtml}${refineBtn}
        </div>
      </div>
      ${body}
      ${renderRefineBoxHtml('answer', a.id, a.rawQuery || title, a.parsed?.tool || a.kind, title)}
    </div>`;
}

export function renderAnswers() {
  const box = $('wb-answers');
  if (!box) return;
  syncAnswersBook();
  const who = colleagueLabel();
  const flashId = freshAnswerId;
  freshAnswerId = null;
  const savedList = loadSavedCommands();

  const renderAnswerById = (ansId, snapshot = null) => {
    let idx = answers.findIndex((x) => x.id === ansId);
    if (idx < 0 && snapshot?.spec) {
      const hydrated = {
        id: ansId,
        kind: snapshot.kind || snapshot.answerKind || 'list',
        spec: snapshot.spec,
        source: snapshot.source || '',
        rawQuery: snapshot.rawQuery || '',
        parsed: snapshot.parsed || null,
      };
      answers.push(hydrated);
      answersByBook.set(String(wb.book || 'default'), answers);
      idx = answers.length - 1;
    }
    if (idx < 0) return '';
    return renderSingleAnswerCardHtml(answers[idx], idx, { who, flashId, savedList });
  };

  const orphanAnswersHtml = (usedAnswerIds = new Set()) => {
    const orphans = answers
      .map((a, idx) => ({ a, idx }))
      .filter(({ a }) => !usedAnswerIds.has(a.id));
    if (!orphans.length) return '';
    return orphans.map(({ a, idx }) => renderSingleAnswerCardHtml(a, idx, { who, flashId, savedList })).join('');
  };

  const timelineHtml = renderChatTimelineHtml({
    colleagueLabel: who,
    renderCardById: (cardId, txId) => renderDirectCardByRef(cardId, txId),
    renderAnswerById,
    orphanCardsHtml: (usedCardIds) => renderOrphanDirectCardsHtml(usedCardIds),
    orphanAnswersHtml,
  });

  if (!timelineHtml && (answers.length > 0)) {
    box.innerHTML = `${renderOrphanDirectCardsHtml(new Set())}${orphanAnswersHtml(new Set())}`;
  } else if (!timelineHtml) {
    box.innerHTML = renderOrphanDirectCardsHtml(new Set());
  } else {
    box.innerHTML = timelineHtml;
  }
  drawCharts();
  scrollLatestChatTurn();
}

export function pinAnswer(i) {
  syncAnswersBook();
  const a = answers[i];
  if (!a || a.kind !== 'chart') return;
  pinSpec(a.spec);
}

export function clearAnswers() {
  const b = String(wb.book || 'default');
  clearedAnswerBooks.add(b);
  hydratedAnswerBooks.delete(b);
  answers = [];
  answersByBook.set(b, []);
  try { localStorage.removeItem(`${LS_ANSWERS_PREFIX}${b}`); } catch { /* ignore */ }
  idbSet(`${IDB_ANSWERS_PREFIX}${b}`, []).catch(() => {});
  unlinkAnswerExchanges(b);
  renderAnswers();
}

export function clearChatHistory() {
  const b = String(wb.book || 'default');
  clearChatTimelineData(b);
  clearedAnswerBooks.add(b);
  hydratedAnswerBooks.delete(b);
  answers = [];
  answersByBook.set(b, []);
  try { localStorage.removeItem(`${LS_ANSWERS_PREFIX}${b}`); } catch { /* ignore */ }
  idbSet(`${IDB_ANSWERS_PREFIX}${b}`, []).catch(() => {});
  clearDirectEntries(b);
  toast('已清空当前会话记录（账本分录与小票数据完好保留）。', 'info');
}

export function answerArgs(i) {
  syncAnswersBook();
  return answers[i]?.spec.args;
}
