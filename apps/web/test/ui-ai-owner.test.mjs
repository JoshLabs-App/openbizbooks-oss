// 用途：AI 同事改账 / 计划卡、回报卡、额度 / 暂不支持 / 出错提示卡的结构回归（不测像素）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { renderAiCard } from '../src/ui-ai-cards.mjs';

// wb-state 在加载时读 window.OBB；放一个最小的壳再动态引入
globalThis.window ??= { OBB: {} };
const { isOwnerCard, proposalToCard, receiptCard, failureCard, noticeCard, undoPlan, warnTexts, matchNotSupported } = await import('../src/ui-ai-owner.mjs');

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const owner = (tool, extra = {}) => ({ proposalId: `p_${tool}`, payload: { kind: 'owner_action', tool, summary: `摘要 ${tool}`, args: {}, ...extra.payload }, ...extra.top });

test('isOwnerCard：只认 owner_action / settings_change，普通记账卡走原来的卡', () => {
  assert.equal(isOwnerCard(owner('void_entry')), true);
  assert.equal(isOwnerCard({ payload: { kind: 'settings_change' } }), true);
  assert.equal(isOwnerCard({ actionKind: 'post_journal', payload: { entryKind: 'expense' } }), false);
  assert.equal(isOwnerCard(null), false);
});

test('作废 / 恢复：现在 → 确认后 对比，驳回与确认都是 data-action', () => {
  const c = proposalToCard(owner('void_entry'));
  assert.deepEqual(c.compare, [{ label: '这笔账', before: '已入账', after: '已作废' }]);
  const html = renderAiCard(c);
  assert.match(html, /ui-aicard-cmp/);
  assert.match(html, /data-action="owner-approve"/);
  assert.match(html, /data-action="owner-reject"/);
  assert.doesNotMatch(html, /onclick=/);
  const r = proposalToCard(owner('restore_entry', { top: { preview: { before: { status: 'void' }, after: { status: 'posted' } } } }));
  assert.deepEqual(r.compare, [{ label: '这笔账', before: '已作废', after: '已入账' }]);
});

test('改一笔：原来的样子 + 改成的项，金额只显示内核给的数', () => {
  const c = proposalToCard(owner('amend_entry', { payload: { args: { tx_id: 't1', amount: '160.00', memo: '加油' } }, top: { preview: { before: '加油 $150.00', kernelPreview: { totalCents: 16000 } } } }));
  assert.equal(c.quote, '原来：加油 $150.00');
  assert.ok(c.changes.some((x) => x.label === '改成 · 金额' && x.value === '160.00'));
  assert.ok(c.changes.some((x) => x.label === '改后合计' && x.value === '$160.00'));
});

test('批量改分类：笔数 / 合计 / 目标科目 / 样例清单，样例不够时说明其余一起改', () => {
  const c = proposalToCard(owner('bulk_recategorize', { top: { totalCents: 48250, preview: { count: 12, totalCents: 48250, toAccount: '5700', sample: ['a', 'b'] } }, payload: { args: { to_account: '5700', tx_ids: [] } } }));
  assert.equal(c.actions.at(-1).label, '确认改 12 笔');
  assert.deepEqual(c.changes.slice(0, 2).map((x) => x.value), ['12 笔', '$482.50']);
  assert.deepEqual(c.list.items, ['a', 'b']);
  assert.match(c.list.more, /其余/);
});

test('计划卡：一次办 N 件事清单 + 一次确认；回报卡逐步完成；失败卡标出第几步并写「已撤回」', () => {
  const steps = [{ tool: 'propose_invoice', args: { customer_name: 'Oakville' } }, { tool: 'propose_document_transition', args: {} }, { tool: 'bulk_recategorize', args: {} }];
  const p = owner('propose_plan', { payload: { steps } });
  const c = proposalToCard(p);
  assert.equal(c.kind, 'plan');
  assert.equal(c.steps.length, 3);
  assert.match(c.steps[0].title, /起草发票：Oakville/);
  assert.match(c.sub, /共 3 步.*整套撤回/);
  assert.equal(c.title, '一次办 3 件事');
  assert.equal(proposalToCard(owner('propose_plan', { payload: { steps, summary: '补开发票：一次办 3 件事：1. a；2. b' } })).title, '补开发票（一次办 3 件事）');
  assert.equal(c.actions.at(-1).label, '好，全部照办');
  const ok = receiptCard(p, { summary: '已确认', undo: { available: true, kind: 'undo_steps', steps: [] } });
  assert.ok(ok.card.steps.every((s) => s.state === 'done'));
  const bad = failureCard(p, { message: 'step 2 (propose_document_transition): locked', recoveryHint: '先解锁' });
  assert.deepEqual(bad.steps.map((s) => s.state), ['skip', 'fail', 'skip']);
  assert.deepEqual(bad.steps.map((s) => s.note), ['已撤回', '没办成', '没执行']);
  assert.match(bad.title, /第 2 步没办成，整套已撤回/);
  assert.match(renderAiCard(bad), /ui-aicard-step is-fail/);
});

test('回报卡：summary、账本名（仅多账本）、warnings、撤销按钮都有位置；撤销只出确认卡', () => {
  const p = owner('void_entry');
  const multi = receiptCard(p, { summary: '已确认入账：作废', book: { name: 'Maple Inc.' }, warnings: [{ code: 'FUTURE_DATE', message: '日期比今天晚' }, 'LARGE_AMOUNT'], undo: { available: true, kind: 'restore_entry', transactionId: 'tx1' } }, { multiBook: true });
  const html = renderAiCard(multi.card);
  assert.match(html, /<h3 class="ui-aicard-title">作废/);
  assert.match(html, /ui-aicard-book">Maple Inc\./);
  assert.match(html, /日期比今天晚/);
  assert.match(html, /金额比较大/);
  assert.match(html, /data-action="owner-undo"/);
  assert.deepEqual(multi.undo, [{ tool: 'restore_entry', args: { tx_id: 'tx1' } }]);
  const single = receiptCard(p, { summary: 'x', book: { name: 'Maple Inc.' }, undo: { available: true, kind: 'void_entry', transactionId: 't' } });
  assert.doesNotMatch(renderAiCard(single.card), /ui-aicard-book/);
});

test('撤销映射：作废 / 恢复可直接出卡，多步按相反顺序合成计划，改一笔 / 未知就不给假按钮', () => {
  assert.deepEqual(undoPlan({ available: true, kind: 'void_entry', transactionId: 'a' }), [{ tool: 'void_entry', args: { tx_id: 'a' } }]);
  const two = undoPlan({ available: true, kind: 'undo_steps', steps: [{ step: 1, undo: { kind: 'void_entry', transactionId: 'a' } }, { step: 2, undo: { kind: 'void_entry', transactionId: 'b' } }] });
  assert.deepEqual(two.map((s) => s.args.tx_id), ['b', 'a']);
  assert.equal(undoPlan({ available: true, kind: 'amend_entry', transactionId: 'a' }), null);
  assert.equal(undoPlan({ available: false }), null);
  // AI 侧给了现成撤销调用（改一笔改回原值、计划每步）就直接用；取消待发送不算「撤销」
  assert.deepEqual(undoPlan({ available: true, kind: 'amend_entry', transactionId: 'a', call: { tool: 'amend_entry', args: { tx_id: 'a', amount: '25.00' } } }), [{ tool: 'amend_entry', args: { tx_id: 'a', amount: '25.00' } }]);
  assert.deepEqual(undoPlan({ available: true, kind: 'undo_steps', steps: [{ step: 1, undo: { kind: 'void_entry', transactionId: 'a', call: { tool: 'restore_entry', args: { tx_id: 'a' } } } }, { step: 2, undo: { kind: 'amend_entry', call: { tool: 'amend_entry', args: { tx_id: 'b', amount: '1.00' } } } }] }).map((x) => x.tool), ['amend_entry', 'restore_entry']);
  assert.equal(undoPlan({ available: true, kind: 'cancel_delivery', call: { tool: 'mark_delivery', args: { delivery_id: 'x', status: 'cancelled' } } }), null);
  const amend = receiptCard(owner('amend_entry', { top: { preview: { before: '旧' } } }), { summary: 's', undo: { available: true, kind: 'amend_entry', transactionId: 'a' } });
  assert.doesNotMatch(renderAiCard(amend.card), /owner-undo/);
  assert.match(amend.card.sub, /不能一键撤销/);
});

test('第三批新卡：提醒按字段列出；对外发送卡写明发给谁，回报写「已批准，待发送」而不是已发出', () => {
  const rem = proposalToCard(owner('create_reminder', { payload: { args: { title: '交 HST', due_date: '2027-01-31', note: '别忘' } } }));
  assert.equal(rem.label, '等你确认 · 提醒');
  assert.deepEqual(rem.changes.map((x) => x.label), ['标题', '到期日', '备注']);
  assert.equal(rem.actions.at(-1).label, '确认设提醒');
  const send = owner('deliver_document', { payload: { args: { doc_number: 'INV-0004', to_email: 'a@b.ca' } } });
  const c = proposalToCard(send);
  assert.match(c.warnings[0], /这会发给 a@b\.ca.*待发送.*不是已发出/);
  assert.equal(c.actions.at(-1).label, '同意发送');
  assert.ok(!/已发送/.test(JSON.stringify(c.actions)));
  const r = receiptCard(send, { summary: '已确认入账：发送 INV-0004', undo: { available: false, kind: 'none' } });
  assert.equal(r.card.label, '已批准，待发送');
  assert.match(r.card.sub, /还没有发出/);
  assert.equal(proposalToCard({ ...owner('export_cpa_pack'), externalSend: true }).status.text, '确认后先排队');
});

test('额度用完 / 暂不支持 / 出错：三种提示卡文案，不叫「老板」', () => {
  const q = renderAiCard(noticeCard('quota'));
  assert.match(q, /is-quota/);
  assert.match(q, /今天的 AI 额度用完了/);
  assert.match(q, /300 次/);
  assert.match(q, /data-action="open-manual"/);
  const u = noticeCard('unsupported', { sentence: '贷款台账：暂不支持，借还款只能记普通日记账由老板确认' });
  assert.equal(u.title, '贷款台账，我现在还办不了');
  assert.ok(!/老板/.test(JSON.stringify(u)));
  assert.match(renderAiCard(u), /is-unsupported/);
  const e = renderAiCard(noticeCard('error', { title: '没连上', detail: '稍后再试', retry: 'x-retry' }));
  assert.match(e, /is-error/);
  assert.match(e, /data-action="x-retry"/);
});

test('warnings 与「暂不支持」匹配', () => {
  assert.deepEqual(warnTexts(['PRIOR_YEAR_DATE', { code: 'X', message: '自带' }, null]), ['日期属于上一年度，请确认该年度尚未申报。', '自带']);
  const m = { notSupportedYet: ['贷款台账：暂不支持，…', '邀请会计/多人成员：暂不支持，…'] };
  assert.match(matchNotSupported('帮我建一个贷款台账', m), /^贷款台账/);
  assert.match(matchNotSupported('邀请我的会计一起用', m), /^邀请会计/);
  assert.equal(matchNotSupported('今天加油 50', m), null);
});

test('接线：ai-chat 用卡片外壳渲染 owner 卡，全部确认不含它们；样式只用令牌', () => {
  const chat = readFileSync(join(web, 'src/ai-chat.mjs'), 'utf8');
  assert.match(chat, /isOwnerCard\(p\)\) return renderAiCard\(proposalToCard/);
  assert.match(chat, /!renderSameDayProposalWarning\(p\) && !isOwnerCard\(p\)/);
  assert.match(chat, /if \(isOwnerCard\(prop\)\) \{ approveOwner\(prop\)/);
  const css = readFileSync(join(web, 'src/ui-redesign.css'), 'utf8');
  const sec = css.slice(css.indexOf('AI 同事回报卡（docs/UI-POLISH.md 第十节）'));
  assert.ok(sec.length > 200);
  assert.doesNotMatch(sec, /#[0-9a-fA-F]{3,8}\b|rgba?\(|backdrop-filter|border-left:\s*[2-9]px/);
});

test('核销 / 挪账 / 跨账本记账卡：逐张发票写明核销多少与预收款；挪账两边各自借贷；写进哪一本', () => {
  const settle = proposalToCard(owner('settle_customer_payment', { top: { preview: { customer: 'Smith', paidCents: 50000, prepaymentCents: 10000, allocations: [
    { docNumber: 'INV-1', docDate: '2026-10-01', openBeforeCents: 20000, applyCents: 20000, openAfterCents: 0 },
    { docNumber: 'INV-2', docDate: '2026-11-01', openBeforeCents: 30000, applyCents: 20000, openAfterCents: 10000 } ] } } }));
  assert.equal(settle.list.items.length, 2);
  assert.match(settle.list.items[0], /INV-1.*核销.*结清/);
  assert.match(settle.list.items[1], /INV-2.*还剩/);
  assert.ok(settle.changes.some((c) => /预收款/.test(c.label)));
  assert.equal(settle.label, '等你确认 · 收款核销');
  const move = proposalToCard(owner('transfer_between_books', { top: { preview: { amountCents: 30000, transferKindZh: '老板垫钱', from: { bookName: '个人账本', debit: '1450 股东往来（应收）', credit: '1000' }, to: { bookName: 'Acme 公司', debit: '1000', credit: '2450 股东往来（应付）' } } } }));
  assert.equal(move.changes.length >= 4, true);
  assert.match(move.changes[2].label, /个人账本/);
  assert.match(move.changes[3].value, /2450/);
  assert.match(move.quote, /不记费用/);
  const other = proposalToCard(owner('propose_expense_in_book', { top: { preview: { targetBook: { name: 'Acme 公司' }, currentBook: { name: '个人账本' } } } }));
  assert.equal(other.changes[0].value, 'Acme 公司');
  assert.match(other.quote, /当前这本不动/);
});
