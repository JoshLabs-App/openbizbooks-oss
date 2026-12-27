// 用途：「AI 同事」卡片的统一外壳（计划 / 确认 / 回报 / 出错）。只负责长相，不碰数据：
// 数据由 AI 侧接口落地后填进来，字段对齐 docs/AI-NATIVE-AUDIT.md 第六节的返回信封
// { ok, summary, changes[], warnings[], undo, needsConfirmation, proposalId, next[] } 与计划 { steps[$n 引用], 逐步状态 }。
// 动作只输出 data-action，不写内联 onclick；接线方在外层委托点击即可。
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const icon = (name, size = 16) => (globalThis.window?.OBB?.icons?.render?.(name, size)) || '';

const KIND = {
  plan: { icon: 'sparkles', label: '我打算这样办' },
  confirm: { icon: 'shield', label: '等你确认' },
  result: { icon: 'check', label: '办好了' },
  error: { icon: 'close', label: '没办成' },
  quota: { icon: 'refresh', label: '今天的额度用完了' },
  unsupported: { icon: 'lock', label: '这件事我现在还办不了' },
};
const STEP_STATE = { todo: ['', '等待'], run: ['is-run', '进行中'], done: ['is-done', '完成'], fail: ['is-fail', '失败'], skip: ['is-skip', '已跳过'] };
const TONE = { ok: 'is-ok', wait: 'is-wait', bad: 'is-bad' };

function steps(list) {
  if (!list?.length) return '';
  return `<ol class="ui-aicard-steps">${list.map((s, i) => {
    const [cls, defNote] = STEP_STATE[s.state] || STEP_STATE.todo;
    const mark = s.state === 'done' ? icon('check', 12) : s.state === 'fail' ? icon('close', 12) : String(i + 1);
    return `<li class="ui-aicard-step ${cls}"><span class="ui-aicard-step-no">${mark}</span><span class="ui-aicard-step-t">${esc(s.title)}</span><span class="ui-aicard-step-s">${esc(s.note || defNote)}</span></li>`;
  }).join('')}</ol>`;
}

function changes(list) {
  if (!list?.length) return '';
  return `<ul class="ui-aicard-changes ui-aicard-block">${list.map((c) => `<li><span>${esc(c.label)}</span><span class="num ${c.tone ? `ui-amount is-${esc(c.tone)}` : ''}">${esc(c.value)}</span></li>`).join('')}</ul>`;
}

/** 前后对比：rows[{label,before,after}]，三列「项目 / 现在 / 确认后」。 */
function compare(rows) {
  if (!rows?.length) return '';
  return `<div class="ui-aicard-cmp ui-aicard-block" role="table"><div class="ui-aicard-cmp-row is-head" role="row"><span role="columnheader"></span><span role="columnheader">现在</span><span role="columnheader">确认后</span></div>${rows.map((r) => `<div class="ui-aicard-cmp-row" role="row"><span class="k" role="rowheader">${esc(r.label)}</span><span class="b" role="cell">${esc(r.before)}</span><span class="a" role="cell">${esc(r.after)}</span></div>`).join('')}</div>`;
}

/** 一段引用（改之前的原话）与清单（批量改分类的样例）。 */
function quote(q) { return q ? `<p class="ui-aicard-quote">${esc(q)}</p>` : ''; }
function list(l) {
  if (!l?.items?.length) return '';
  return `<div class="ui-aicard-block ui-aicard-listbox">${l.title ? `<div class="ui-aicard-listtitle">${esc(l.title)}</div>` : ''}<ul class="ui-aicard-list">${l.items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>${l.more ? `<div class="ui-aicard-listmore">${esc(l.more)}</div>` : ''}</div>`;
}

function actions(list) {
  if (!list?.length) return '';
  return `<div class="ui-aicard-actions">${list.map((a) => `<button type="button" class="btn btn-sm ${a.kind === 'primary' ? 'btn-primary' : a.kind === 'ghost' ? 'btn-ghost' : 'btn-secondary'} ${a.lead ? 'is-lead' : ''}" data-action="${esc(a.action)}"${a.disabled ? ' disabled' : ''}>${a.icon ? icon(a.icon, 14) : ''}${esc(a.label)}</button>`).join('')}</div>`;
}

/** 渲染一张卡。kind: plan | confirm | result | error | quota | unsupported；book 为多账本时的账本名；compare/quote/list 见上。 */
export function renderAiCard(c = {}) {
  const k = KIND[c.kind] ? c.kind : 'result';
  const status = c.status?.text ? `<span class="ui-aicard-chip ${TONE[c.status.tone] || ''}">${esc(c.status.text)}</span>` : '';
  return `<section class="ui-aicard is-${k}" data-aicard="${k}"${c.id ? ` data-id="${esc(c.id)}"` : ''}>
    <header class="ui-aicard-head"><span class="ui-aicard-ic" aria-hidden="true">${icon(KIND[k].icon, 16)}</span><span class="ui-aicard-label">${esc(c.label || KIND[k].label)}</span>${c.book ? `<span class="ui-aicard-book">${esc(c.book)}</span>` : ''}${status}</header>
    ${c.title ? `<h3 class="ui-aicard-title">${esc(c.title)}</h3>` : ''}
    ${c.sub ? `<p class="ui-aicard-sub">${esc(c.sub)}</p>` : ''}
    ${quote(c.quote)}${steps(c.steps)}${compare(c.compare)}${changes(c.changes)}${list(c.list)}
    ${(c.warnings || []).map((w) => `<div class="ui-aicard-warn">${icon('shield', 16)}<span>${esc(w)}</span></div>`).join('')}
    ${actions(c.actions)}
  </section>`;
}

/** 返回信封 → 卡片（字段缺了就跳过，不报错）。 */
export function envelopeToCard(env = {}) {
  const kind = env.ok === false ? 'error' : env.needsConfirmation ? 'confirm' : 'result';
  const acts = [];
  if (kind === 'confirm') acts.push({ label: '驳回', kind: 'ghost', action: 'reject', lead: true }, { label: '确认', kind: 'primary', action: 'approve' });
  if (kind === 'result' && env.undo) acts.push({ label: '撤销', kind: 'ghost', action: 'undo' });
  for (const n of env.next || []) acts.push({ label: n.label || String(n), kind: 'secondary', action: n.action || 'next' });
  return {
    kind, id: env.proposalId, title: env.summary,
    status: kind === 'confirm' ? { text: '确认后才入账', tone: 'wait' } : kind === 'result' ? { text: '已完成', tone: 'ok' } : { text: '未完成', tone: 'bad' },
    changes: (env.changes || []).map((c) => (typeof c === 'string' ? { label: c, value: '' } : c)),
    warnings: env.warnings || [], actions: acts,
  };
}

/** 计划 → 卡片：steps[{title,state,note}]，status 为整体状态。 */
export function planToCard(plan = {}) {
  const st = plan.steps || [];
  const failed = st.some((s) => s.state === 'fail'), done = st.length > 0 && st.every((s) => s.state === 'done' || s.state === 'skip');
  return {
    kind: failed ? 'error' : done ? 'result' : 'plan', label: done ? '全部办好了' : failed ? '中途出错，已停下' : undefined,
    title: plan.title, sub: plan.sub, steps: st,
    status: { text: failed ? '已回滚' : done ? '已完成' : plan.confirmed ? '执行中' : '你回一次「好」就开始', tone: failed ? 'bad' : done ? 'ok' : 'wait' },
    actions: !plan.confirmed && !done && !failed ? [{ label: '先不做', kind: 'ghost', action: 'plan-cancel', lead: true }, { label: '好，照这个办', kind: 'primary', action: 'plan-approve' }] : [],
  };
}

/** 本机预览（仅 localhost 且带 ?aicards=1）：摆出四种卡看样子，不接任何数据。 */
export function mountAiCardPreview() {
  if (typeof location === 'undefined' || typeof document === 'undefined') return;
  const h = String(location.hostname || '');
  if ((h !== 'localhost' && h !== '127.0.0.1') || !/(?:^|[?&])aicards=1(?:&|$)/.test(String(location.search || ''))) return;
  const host = document.querySelector('#wb-colleague-layout');
  if (!host || document.getElementById('ui-aicard-preview')) return;
  const wrap = document.createElement('div');
  wrap.id = 'ui-aicard-preview';
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:var(--space-3);margin-bottom:var(--space-3)';
  wrap.innerHTML = [
    renderAiCard(planToCard({ title: '给 Oakville 开发票并发出', sub: '3 步，我先预演一遍，没问题你回「好」。', steps: [
      { title: '起草发票 INV-0004，$3,600.00 含 HST', state: 'done', note: '已起草' },
      { title: '发出并锁单', state: 'run' },
      { title: '把付款链接发给客户', state: 'todo' },
    ] })),
    renderAiCard({ kind: 'confirm', status: { text: '确认后才入账', tone: 'wait' }, title: '支出 $150.00 · 加油', sub: '其他经营支出 · 付款：银行账户', changes: [
      { label: '银行账户', value: '-$150.00', tone: 'expense' }, { label: '可抵扣进项税', value: '+$17.26', tone: 'tax' }, { label: '其他经营支出', value: '+$132.74' },
    ], warnings: ['超过你设的自动保存上限，先请你确认。'], actions: [{ label: '驳回', kind: 'ghost', action: 'reject', lead: true }, { label: '改一下', kind: 'secondary', action: 'edit' }, { label: '确认入账', kind: 'primary', action: 'approve' }] }),
    renderAiCard({ kind: 'result', status: { text: '已入账', tone: 'ok' }, title: '已记「加油」$150.00', sub: '其他经营支出 · 银行账户 · 2026-12-23', actions: [{ label: '撤销', kind: 'ghost', action: 'undo' }, { label: '改一下', kind: 'secondary', action: 'edit' }] }),
    renderAiCard({ kind: 'error', status: { text: '已回滚', tone: 'bad' }, title: '第 2 步没办成：发票已被锁定', sub: '前面的步骤已撤回，账没有变化。', actions: [{ label: '重试', kind: 'primary', action: 'retry' }] }),
  ].join('');
  host.prepend(wrap);
}
