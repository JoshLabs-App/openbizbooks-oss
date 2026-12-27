// 用途：AI 同事「改账 / 计划 / 设置变更」待确认卡（D-316 / D-317 / D-310）与回报卡、额度用完 / 暂不支持 / 出错提示卡。
// 只管长相与点击：数据全部来自内核（list_pending_proposals 的卡、resolve_proposal 的回执信封）；金额只显示内核给的数，不在前端算。
// 外壳统一用 ui-ai-cards.renderAiCard；「撤销」一律调对应工具再出一张待确认卡，不绕过确认。
import { renderAiCard } from './ui-ai-cards.mjs';
import { ERROR_ZH, wb, tool, uid, toast, persist, fmt, acctName, switchTab } from './wb-state.mjs';

const TOOL_ZH = { void_entry: '作废', restore_entry: '恢复', amend_entry: '修改一笔', bulk_recategorize: '批量改分类', manage_contact: '联系人', propose_plan: '一次办多件事', settings_change: '设置变更' };
const SEND_TOOLS = new Set(['deliver_document', 'create_cpa_link', 'export_cpa_pack']);
const TOOL_ZH2 = { create_reminder: '提醒', manage_book: '账本', close_period: '关账', merge_duplicates: '合并重复', attach_receipt: '附小票', set_goal: '目标', deliver_document: '对外发送', create_cpa_link: '对外发送', export_cpa_pack: '对外发送', settle_customer_payment: '收款核销', transfer_between_books: '挪账（股东往来）', undo_book_transfer: '撤销挪账', propose_expense_in_book: '记到另一本账' };
const OK_ZH2 = { create_reminder: '确认设提醒', manage_book: '确认', close_period: '确认关账', merge_duplicates: '确认合并', attach_receipt: '确认附上', set_goal: '确认设目标', deliver_document: '同意发送', create_cpa_link: '同意发送', export_cpa_pack: '同意发送', settle_customer_payment: '确认核销', transfer_between_books: '确认挪账', undo_book_transfer: '确认撤销', propose_expense_in_book: '确认记到那本账' };
const ARG_ZH = { title: '标题', due_date: '到期日', note: '备注', name: '名称', date: '日期', through: '锁到', through_date: '锁到', until: '锁到', year: '年度', doc_number: '单号', to_email: '发给', email: '发给', accountant_name: '会计', expires_days: '有效天数', message: '留言', goal: '目标', target: '目标', currency: '币种', country: '国家' };
const OK_ZH = { void_entry: '确认作废', restore_entry: '确认恢复', amend_entry: '确认修改', manage_contact: '确认保存', propose_plan: '好，全部照办', settings_change: '同意更改' };
const KEY_ZH = { amount: '金额', date: '日期', memo: '备注', expense_account: '支出科目', revenue_account: '收入科目', payment_account: '付款账户', entry_kind: '类型', tax_rate: '税率' };
const CONTACT_ZH = { name: '名称', role: '角色', email: '邮箱', phone: '电话', address: '地址', region: '地区', taxId: '税号' };
const STEP_ZH = {
  void_entry: '作废一笔账', restore_entry: '恢复一笔账', amend_entry: '修改一笔账', bulk_recategorize: '批量改分类', manage_contact: '整理联系人',
  propose_expense: '记一笔支出', propose_income_or_payment: '记一笔收入或收款', propose_invoice: '起草发票', propose_document_transition: '推进单据（发出、锁单等）',
  propose_contract: '起草合同', convert_contract_to_invoice: '合同转成发票', propose_mileage_trip: '记一趟里程', propose_recurring_or_bill: '设置定期账单',
  propose_pay_bill: '付一张账单', propose_employee: '登记员工', propose_pay_run: '发一次工资', propose_project: '新建项目', propose_fixed_asset: '登记固定资产',
  propose_custom_journal: '记一笔自定义分录', manage_merchant_rule: '改商家规则', manage_probe_alert: '改提醒设置',
};
Object.assign(TOOL_ZH, TOOL_ZH2); Object.assign(OK_ZH, OK_ZH2);
const WARN_ZH = { FUTURE_DATE: '日期比今天晚，请确认不是年份或月份写错。', VERY_OLD_DATE: '日期很久以前，可能落在已申报的旧年度。', PRIOR_YEAR_DATE: '日期属于上一年度，请确认该年度尚未申报。', LARGE_AMOUNT: '金额比较大，请再核对一遍。' };
const STATUS_ZH = { posted: '已入账', void: '已作废' };
const UNDO_TOOLS = new Set(['void_entry', 'restore_entry']);
const FEED_MAX = 4;

/** 回执 / 卡片里的 warnings（对象 {code,message} 或字符串）→ 提示文字。 */
export function warnTexts(list) {
  return (Array.isArray(list) ? list : []).map((w) => (typeof w === 'string' ? WARN_ZH[w] || w : (w?.message || WARN_ZH[w?.code] || ''))).filter(Boolean);
}
const youOnly = (s) => String(s || '').replace(/老板/g, '你');

export const isOwnerCard = (p) => p?.payload?.kind === 'owner_action' || p?.payload?.kind === 'settings_change';
const toolOf = (p) => (p?.payload?.kind === 'settings_change' ? 'settings_change' : p?.payload?.tool);

function stepTitle(s) {
  const base = STEP_ZH[s.tool] || (/^(get_|list_|query_)/.test(s.tool || '') ? '查一下账上的数据' : String(s.tool || '一步操作'));
  const a = s.args || {};
  const hint = a.memo || a.customer || a.customer_name || a.merchant || a.name || '';
  return hint ? `${base}：${hint}` : base;
}

/** 计划的 summary 里夹着工具英文名（「1. void_entry；…」），界面只取前面的人话标题。 */
export function planTitle(summary, n) {
  const m = /^(.*?)[：:]?\s*一次办\s*\d+\s*件事/.exec(String(summary || ''));
  const head = (m?.[1] || '').trim();
  return head ? `${head}（一次办 ${n} 件事）` : `一次办 ${n} 件事`;
}

/** 新工具没有专门长相时，把 args 里已知的单值字段列成「项目 / 值」。 */
function argRows(args = {}) {
  return Object.entries(ARG_ZH).filter(([k]) => args[k] != null && typeof args[k] !== 'object' && String(args[k]) !== '').map(([k, label]) => ({ label, value: String(args[k]) }))
    .filter((r, i, a) => a.findIndex((x) => x.label === r.label) === i);
}

function ledgerRows(p) {
  return (p.ledgerDiff || []).filter((d) => d && d.deltaCents).map((d) => ({
    label: acctName(d.code, d.name), value: fmt(d.deltaCents, { sign: true }), tone: d.deltaCents > 0 ? 'income' : 'expense',
  }));
}

/** 待确认的改账 / 计划 / 设置卡 → 卡片配置。env: { bookName, multiBook, byline }。 */
export function proposalToCard(p, env = {}) {
  const pl = p.payload || {};
  const t = toolOf(p);
  const pv = p.preview || p.details?.preview || {};
  const card = {
    kind: t === 'propose_plan' ? 'plan' : 'confirm', id: p.proposalId,
    label: t === 'propose_plan' ? '我打算一次办完' : `等你确认 · ${TOOL_ZH[t] || '改账'}`,
    book: env.multiBook ? env.bookName : '', status: { text: '确认后才生效', tone: 'wait' },
    title: youOnly(pl.summary || p.title), sub: env.byline || '', warnings: warnTexts(p.warnings || pv.warnings),
  };
  let okLabel = OK_ZH[t] || '确认';
  if (t === 'void_entry' || t === 'restore_entry') {
    const b = pv.before?.status || (t === 'void_entry' ? 'posted' : 'void');
    const a = pv.after?.status || (t === 'void_entry' ? 'void' : 'posted');
    card.compare = [{ label: '这笔账', before: STATUS_ZH[b] || b, after: STATUS_ZH[a] || a }];
    card.changes = ledgerRows(p);
  } else if (t === 'amend_entry') {
    const ch = pv.changes || Object.fromEntries(Object.entries(pl.args || {}).filter(([k]) => k !== 'tx_id'));
    if (pv.before) card.quote = `原来：${pv.before}`;
    card.changes = Object.entries(ch).map(([k, v]) => ({ label: `改成 · ${KEY_ZH[k] || k}`, value: String(v) }));
    if (pv.kernelPreview?.totalCents != null) card.changes.push({ label: '改后合计', value: fmt(pv.kernelPreview.totalCents) });
    card.changes.push(...ledgerRows(p));
  } else if (t === 'bulk_recategorize') {
    const ids = pl.args?.tx_ids || pv.txIds || [];
    const count = pv.count ?? ids.length;
    const sample = pv.sample || [];
    okLabel = `确认改 ${count} 笔`;
    card.changes = [
      { label: '涉及', value: `${count} 笔` },
      { label: '合计', value: fmt(pv.totalCents ?? p.totalCents) },
      { label: '改记到', value: acctName(pv.toAccount || pl.args?.to_account) },
    ];
    if (sample.length) card.list = { title: `涉及的账${count > sample.length ? `（先列 ${sample.length} 笔）` : ''}`, items: sample, more: count > sample.length ? '其余的确认后一起改，每一笔都在清单里。' : '' };
  } else if (t === 'settle_customer_payment') {
    const al = pv.allocations || [];
    card.changes = [{ label: '客户', value: pv.customer || pl.args?.customer || '' }, { label: '收到', value: fmt(pv.paidCents ?? p.totalCents) }, { label: '规则', value: '最老发票优先，余额进预收款' }];
    if (al.length) card.list = { title: '每张发票核销多少', items: al.map((a) => `${a.docNumber}（${a.docDate}）原欠 ${fmt(a.openBeforeCents)} → 核销 ${fmt(a.applyCents)}${a.openAfterCents > 0 ? `，还剩 ${fmt(a.openAfterCents)}` : '，结清'}`), more: '' };
    card.changes.push({ label: '预收款（客户预付，负债）', value: fmt(pv.prepaymentCents || 0) });
  } else if (t === 'transfer_between_books') {
    card.changes = [
      { label: '挪多少', value: fmt(pv.amountCents ?? p.totalCents) },
      { label: '性质', value: pv.transferKindZh || '股东往来' },
      { label: `「${pv.from?.bookName || '这本账'}」账本`, value: `借 ${pv.from?.debit || ''}；贷 ${pv.from?.credit || ''}` },
      { label: `「${pv.to?.bookName || '另一本账'}」账本`, value: `借 ${pv.to?.debit || ''}；贷 ${pv.to?.credit || ''}` },
    ];
    card.quote = '记股东往来，不记费用；两边账本各留一笔，可整笔撤销。';
    card.changes.push(...ledgerRows(p));
  } else if (t === 'propose_expense_in_book') {
    card.changes = [{ label: '写进', value: pv.targetBook?.name || '' }, { label: '当前这本', value: pv.currentBook?.name || '' }, { label: '金额', value: fmt(p.totalCents) }];
    card.quote = '只写进上面那一本账，当前这本不动。';
  } else if (t === 'undo_book_transfer') {
    card.changes = [{ label: '撤销', value: `${(pv.entries || pl.args?.entries || []).length} 笔挪账分录（两边一起作废）` }];
  } else if (t === 'manage_contact') {
    const c = pv.contact || pl.args || {};
    card.changes = Object.entries(CONTACT_ZH).filter(([k]) => c[k]).map(([k, label]) => ({ label, value: String(c[k]) }));
  } else if (t === 'propose_plan') {
    const src = p.steps || p.details?.steps || pl.steps || [];
    card.steps = src.map((s) => ({ title: stepTitle(s), state: 'todo', note: '待办' }));
    card.title = planTitle(pl.summary || p.title, src.length);
    card.sub = `${card.sub ? `${card.sub} · ` : ''}共 ${src.length} 步，你确认一次就按顺序办完；任何一步没办成，整套撤回，账不会变。`;
    card.changes = ledgerRows(p);
    card.status = { text: '你确认一次就开始', tone: 'wait' };
  } else {
    card.changes = [...argRows(pl.args), ...ledgerRows(p)];
  }
  if (SEND_TOOLS.has(t) || p.externalSend) {
    const to = pl.args?.to_email || pl.args?.email || '';
    card.label = '会发给对方 · 等你确认';
    card.status = { text: '确认后先排队', tone: 'wait' };
    card.warnings = [`${to ? `这会发给 ${to}。` : '这会发给外部。'}确认后进入待发送队列，状态是「已批准，待发送」，不是已发出。`, ...card.warnings];
  }
  card.actions = [
    { label: t === 'propose_plan' ? '先不做' : '先不改', kind: 'ghost', action: 'owner-reject', lead: true },
    { label: okLabel, kind: 'primary', action: 'owner-approve' },
  ];
  return card;
}

/** 回执里的 undo → 能调的工具；不能就返回 null（只写一句话）。 */
export function undoPlan(undo) {
  if (!undo || undo.available === false) return null;
  const one = (u) => {
    if (u?.call?.tool && u.call.tool !== 'mark_delivery' && u.call.args) return { tool: u.call.tool, args: u.call.args }; // AI 侧给的现成撤销调用（D-325 起：改一笔、计划每步）
    if (UNDO_TOOLS.has(u?.kind) && u.transactionId) return { tool: u.kind, args: { tx_id: u.transactionId } };
    return null;
  };
  if (undo.kind === 'undo_steps' && Array.isArray(undo.steps) && undo.steps.length) {
    const out = [];
    for (const s of [...undo.steps].reverse()) {
      const c = one(s.undo || {});
      if (!c) return null;
      out.push(c);
    }
    return out;
  }
  const c = one(undo);
  return c ? [c] : null;
}

const feed = [];
function push(item) {
  const i = feed.findIndex((x) => x.id === item.id);
  if (i >= 0) feed.splice(i, 1);
  feed.unshift(item);
  feed.length = Math.min(feed.length, FEED_MAX);
}
export const feedCount = () => feed.length;
export function clearFeed() { feed.length = 0; }

/** 批准成功 → 回报卡（summary、book、warnings、撤销都有位置）。 */
export function receiptCard(p, res = {}, env = {}) {
  const t = toolOf(p);
  const pv = p.preview || p.details?.preview || {};
  const plan = undoPlan(res.undo);
  const card = {
    kind: 'result', id: `r_${p.proposalId}`, label: t === 'propose_plan' ? '全部办好了' : '办好了',
    book: env.multiBook ? (res.book?.name || env.bookName) : '', status: { text: '已完成', tone: 'ok' },
    title: youOnly(String(res.summary || p.title).replace(/^已确认入账：/, '')), warnings: warnTexts(res.warnings), changes: ledgerRows(p), actions: [],
  };
  if (SEND_TOOLS.has(t) || p.externalSend) { card.label = '已批准，待发送'; card.status = { text: '待发送', tone: 'wait' }; card.sub = '已进入待发送队列，还没有发出；发出后这里会更新状态。'; }
  if (t === 'propose_plan') {
    const src = p.steps || p.details?.steps || p.payload?.steps || [];
    card.steps = src.map((s) => ({ title: stepTitle(s), state: 'done', note: '完成' }));
    card.title = planTitle(p.payload?.summary || p.title, src.length);
    card.sub = `共 ${src.length} 步，一次确认，已按顺序办完。`;
  } else if (t === 'amend_entry' && pv.before) {
    card.sub = `原来：${pv.before}`;
  }
  if (!plan && res.undo && res.undo.available !== false) card.sub = `${card.sub ? `${card.sub} · ` : ''}这一步不能一键撤销；要改回去，告诉我原来的样子，我再出一张确认卡。`;
  card.actions.push({ label: '知道了', kind: 'ghost', action: 'owner-dismiss', lead: true });
  if (plan) card.actions.push({ label: '撤销', kind: 'secondary', action: 'owner-undo', icon: 'refresh' });
  return { card, undo: plan };
}

/** 批准失败 → 出错回报卡；计划卡标出第几步没办成，前面的步骤写「已撤回」。 */
export function failureCard(p, err = {}, env = {}) {
  const t = toolOf(p);
  const msg = String(err.message || err.error || '');
  const n = Number(err.failedStep?.step) || Number((/step\s+(\d+)/i.exec(msg) || [])[1]) || 0; // 优先用内核给的结构化 failedStep，旧内核才解析文案
  const card = {
    kind: 'error', id: `r_${p.proposalId}`, label: '没办成', book: env.multiBook ? env.bookName : '', status: { text: '账没有变化', tone: 'bad' },
    title: n && t === 'propose_plan' ? `第 ${n} 步没办成，整套已撤回` : '这一步没办成，账没有变化',
    sub: ERROR_ZH[err.code] || err.recoveryHint || msg, actions: [{ label: '知道了', kind: 'primary', action: 'owner-dismiss' }],
  };
  if (t === 'propose_plan') {
    const src = p.steps || p.details?.steps || p.payload?.steps || [];
    card.steps = src.map((s, i) => ({ title: stepTitle(s), state: !n ? 'todo' : i + 1 < n ? 'skip' : i + 1 === n ? 'fail' : 'skip', note: !n ? '未办' : i + 1 < n ? '已撤回' : i + 1 === n ? '没办成' : '没执行' }));
  }
  return card;
}

/** 提示卡：quota（额度用完）/ unsupported（暂不支持）/ error（出错）。 */
export function noticeCard(kind, o = {}) {
  if (kind === 'quota') {
    return { kind: 'quota', id: 'n_quota', status: { text: '明天恢复', tone: 'wait' }, title: '今天的 AI 额度用完了，我先不猜，也不替你记。',
      sub: '每天有 300 次 AI 问答，大家共用，明天自动恢复。你刚才的话已带进手动填表，核对后保存就行。',
      actions: [{ label: '知道了', kind: 'ghost', action: 'owner-dismiss', lead: true }, { label: '打开手动填表', kind: 'primary', action: 'open-manual' }] };
  }
  if (kind === 'unsupported') {
    const [name, ...rest] = String(o.sentence || '').split(/[：:]/);
    return { kind: 'unsupported', id: `n_un_${name}`, status: { text: '暂不支持', tone: 'wait' }, title: `${name.trim() || '这件事'}，我现在还办不了`,
      sub: youOnly(rest.join('：').replace(/^\s*暂不支持[，,]?\s*/, '')) || '我不会假装办成，也不会放一个点了没用的入口。',
      actions: [{ label: '知道了', kind: 'ghost', action: 'owner-dismiss' }] };
  }
  return { kind: 'error', id: `n_err_${o.id || 'x'}`, status: { text: '没办成', tone: 'bad' }, title: o.title || '出错了，账没有变化', sub: o.detail || '',
    actions: [{ label: '知道了', kind: 'ghost', action: 'owner-dismiss', lead: true }, ...(o.retry ? [{ label: '再试一次', kind: 'primary', action: o.retry }] : [])] };
}

export function pushNotice(kind, o) {
  const card = noticeCard(kind, o);
  push({ id: card.id, card, undo: null });
  wb.onRenderAll?.();
}

/** 用户原话碰到「暂不支持」清单（贷款台账、邀请会计等）时返回那一句，否则 null。 */
export function matchNotSupported(raw, manifest) {
  const text = String(raw || '');
  for (const sentence of manifest?.notSupportedYet || []) {
    const name = String(sentence).split(/[：:]/)[0];
    const terms = name.split(/[/、，,\s]+/).filter(Boolean).flatMap((x) => [x, x.slice(0, 2)]);
    if (terms.some((x) => x.length >= 2 && text.includes(x))) return sentence;
  }
  return null;
}

let envFn = null;
/** 由外层告诉我「当前是不是多账本、账本叫什么」（单账本不显示账本名）。 */
export function bindOwnerEnv(fn) { envFn = fn; }
const envOf = () => { try { return envFn ? envFn() : { multiBook: false, bookName: '' }; } catch { return { multiBook: false, bookName: '' }; } };

export function renderFeed() {
  return feed.length ? `<div class="ui-aicard-feed" id="ui-aicard-feed">${feed.map((x) => renderAiCard(x.card)).join('')}</div>` : '';
}

export function approveOwner(p, env = {}) {
  const e = { ...envOf(), ...env };
  try {
    const res = tool('resolve_proposal', { proposal_id: p.proposalId, decision: 'approve' });
    persist();
    const r = receiptCard(p, res, e);
    push({ id: r.card.id, card: r.card, undo: r.undo });
  } catch (err) {
    push({ id: `r_${p.proposalId}`, card: failureCard(p, err, e), undo: null });
  }
  wb.onRenderAll();
}

export function rejectOwner(p) {
  try {
    tool('resolve_proposal', { proposal_id: p.proposalId, decision: 'reject', reason: '老板驳回' });
    persist();
    toast(`已先不办，账本没有变化。 <button class="btn btn-secondary btn-xs" onclick="window.OBB.app.reopenRejectedProposal(${JSON.stringify(p.proposalId).replace(/"/g, '&quot;')})">撤销驳回</button>`, 'ok');
  } catch (err) {
    push({ id: `r_${p.proposalId}`, card: failureCard(p, err, envOf()), undo: null });
  }
  wb.onRenderAll();
}

/** 撤销 = 调对应工具再出一张待确认卡（一步就直接出，多步合成一张计划卡），仍要你点确认。 */
export function undoOwner(id) {
  const item = feed.find((x) => x.card.id === id);
  if (!item?.undo) return;
  try {
    const steps = item.undo;
    if (steps.length === 1) tool(steps[0].tool, { ...steps[0].args, idempotency_key: uid(), reason: '撤销上一步' });
    else tool('propose_plan', { title: '撤销上一次办的事', steps, idempotency_key: uid() });
    persist();
    feed.splice(feed.indexOf(item), 1);
    toast('已出一张撤销确认卡，你点确认才生效。', 'ok');
    switchTab('colleague');
  } catch (err) {
    push({ id: item.card.id, card: { ...item.card, kind: 'error', status: { text: '没撤成', tone: 'bad' }, title: '这一步现在撤不了，账没有变化', sub: String(err.message || ''), actions: [{ label: '知道了', kind: 'primary', action: 'owner-dismiss' }] }, undo: null });
  }
  wb.onRenderAll();
}

const find = (id) => (tool('list_pending_proposals').proposals || []).find((p) => p.proposalId === id) || null;

/** 卡片按钮统一从这里点击（委托在 document 上，卡片里不写内联 onclick）。 */
export function handleOwnerAction(action, id) {
  if (action === 'owner-dismiss') { const i = feed.findIndex((x) => x.card.id === id); if (i >= 0) feed.splice(i, 1); wb.onRenderAll(); return true; }
  if (action === 'owner-undo') { undoOwner(id); return true; }
  if (action === 'open-manual') { window.OBB?.app?.openManualFromText?.(); return true; }
  if (action === 'owner-approve' || action === 'owner-reject') {
    const p = find(id);
    if (!p) { wb.onRenderAll(); return true; }
    if (action === 'owner-approve') approveOwner(p); else rejectOwner(p);
    return true;
  }
  return false;
}

export function installOwnerCards() {
  if (typeof document === 'undefined' || !document.addEventListener || globalThis.__obbOwnerCards) return;
  globalThis.__obbOwnerCards = true;
  document.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('.ui-aicard [data-action]');
    if (!btn) return;
    const card = btn.closest('.ui-aicard');
    if (handleOwnerAction(btn.dataset.action, card?.dataset.id)) ev.preventDefault?.();
  });
}

/** 本机预览（仅 localhost 且带 ?aicards=2）：摆出改账 / 计划 / 回报 / 额度 / 暂不支持各一张，不接任何数据。 */
export function mountOwnerPreview() {
  if (typeof location === 'undefined' || typeof document === 'undefined') return;
  const h = String(location.hostname || '');
  if ((h !== 'localhost' && h !== '127.0.0.1') || !/(?:^|[?&])aicards=2(?:&|$)/.test(String(location.search || ''))) return;
  const host = document.querySelector('#wb-colleague-layout');
  if (!host || document.getElementById('ui-aicard-preview2')) return;
  const env = { multiBook: true, bookName: 'Maple Studio Inc.', byline: 'AI 同事 · 今天 09:12' };
  const planProp = { proposalId: 'pv_plan', payload: { kind: 'owner_action', tool: 'propose_plan', summary: '补开 2 月发票并归类：一次办 3 件事', steps: [
    { tool: 'propose_invoice', args: { customer_name: 'Oakville Dental' } }, { tool: 'propose_document_transition', args: {} }, { tool: 'bulk_recategorize', args: {} }] } };
  const planSteps = planProp.payload.steps;
  const wrap = document.createElement('div');
  wrap.id = 'ui-aicard-preview2';
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:var(--space-3);margin-bottom:var(--space-3)';
  wrap.innerHTML = [
    proposalToCard(planProp, env),
    proposalToCard({ proposalId: 'pv_void', payload: { kind: 'owner_action', tool: 'void_entry', summary: '作废这笔账：2026-12-02 · 加油 · $150.00（可再用「恢复」找回）' },
      ledgerDiff: [{ code: '1000', name: 'Bank', deltaCents: 15000 }, { code: '5800', name: 'Fuel', deltaCents: -13274 }] }, env),
    proposalToCard({ proposalId: 'pv_amend', payload: { kind: 'owner_action', tool: 'amend_entry', summary: '修改这笔账：2026-12-02 · 加油 → 改 amount、memo', args: { tx_id: 't1', amount: '160.00', memo: '加油（公司车）' } },
      preview: { before: '2026-12-02 · 加油 · $150.00', kernelPreview: { totalCents: 16000 } } }, env),
    proposalToCard({ proposalId: 'pv_bulk', totalCents: 48250, payload: { kind: 'owner_action', tool: 'bulk_recategorize', summary: '把 12 笔账（合计 $482.50）改记到科目 5700', args: { to_account: '5700', tx_ids: new Array(12).fill('x') } },
      preview: { count: 12, totalCents: 48250, toAccount: '5700', sample: ['2026-12-20 · Tim Hortons · $12.40', '2026-12-18 · Starbucks · $9.85', '2026-12-15 · Tim Hortons · $14.10'] } }, { ...env, multiBook: false }),
    { ...receiptCard(planProp, { summary: '已确认入账：补开 2 月发票并归类', book: { name: 'Maple Studio Inc.' }, warnings: [{ code: 'PRIOR_YEAR_DATE', message: '日期 2025-12-28 属于上一年度，请确认该年度尚未申报。' }], undo: { available: true, kind: 'undo_steps', steps: [{ step: 1, tool: 'propose_invoice', undo: { kind: 'void_entry', transactionId: 't9' } }] } }, env).card },
    failureCard({ ...planProp, steps: planSteps }, { message: 'step 2 (propose_document_transition): invoice is locked', recoveryHint: '先解锁这张发票，再回来办。', code: 'X' }, env),
    noticeCard('quota'), noticeCard('unsupported', { sentence: '贷款台账：暂不支持，借还款只能记普通日记账由老板确认' }),
    noticeCard('error', { title: '没连上云端，账没有变化', detail: '网络恢复后再试一次就行。', retry: 'owner-retry' }),
  ].map(renderAiCard).join('');
  host.prepend(wrap);
}
