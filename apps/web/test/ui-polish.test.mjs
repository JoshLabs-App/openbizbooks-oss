// 用途：界面精修的结构回归：AI 卡片外壳 / 空状态的输出、令牌与样式层约束（不测像素）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { renderAiCard, envelopeToCard, planToCard } from '../src/ui-ai-cards.mjs';
import { emptyHtml } from '../src/ui-empty.mjs';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(web, p), 'utf8');

test('AI 卡片外壳：四种卡片都有统一结构，用户文字被转义，动作不写内联 onclick', () => {
  for (const kind of ['plan', 'confirm', 'result', 'error']) {
    const html = renderAiCard({ kind, title: '<b>x</b>', actions: [{ label: '好', kind: 'primary', action: 'go' }] });
    assert.match(html, new RegExp(`class="ui-aicard is-${kind}"`));
    assert.match(html, /ui-aicard-head/);
    assert.doesNotMatch(html, /<b>x<\/b>/);
    assert.match(html, /data-action="go"/);
    assert.doesNotMatch(html, /onclick=/);
    assert.match(html, /btn-primary/);
  }
});

test('计划卡：按步骤状态给出整体状态与动作', () => {
  const todo = planToCard({ title: 't', steps: [{ title: 'a', state: 'todo' }, { title: 'b', state: 'todo' }] });
  assert.equal(todo.kind, 'plan');
  assert.deepEqual(todo.actions.map((a) => a.action), ['plan-cancel', 'plan-approve']);
  const done = planToCard({ steps: [{ title: 'a', state: 'done' }, { title: 'b', state: 'skip' }] });
  assert.equal(done.kind, 'result'); assert.equal(done.actions.length, 0);
  const bad = planToCard({ steps: [{ title: 'a', state: 'done' }, { title: 'b', state: 'fail' }] });
  assert.equal(bad.kind, 'error'); assert.equal(bad.status.text, '已回滚');
  const html = renderAiCard(todo);
  assert.equal((html.match(/ui-aicard-step /g) || []).length, 2);
});

test('返回信封 → 卡片：待确认 / 已完成 / 出错，缺字段不报错', () => {
  assert.equal(envelopeToCard({ ok: true, needsConfirmation: true, summary: 's', proposalId: 'p1' }).kind, 'confirm');
  assert.deepEqual(envelopeToCard({ ok: true, needsConfirmation: true }).actions.map((a) => a.action), ['reject', 'approve']);
  const done = envelopeToCard({ ok: true, summary: 's', undo: { tool: 'x' }, changes: ['a', { label: 'b', value: '$1' }] });
  assert.equal(done.kind, 'result'); assert.equal(done.actions[0].action, 'undo'); assert.equal(done.changes.length, 2);
  assert.equal(envelopeToCard({ ok: false, summary: 'e' }).kind, 'error');
  assert.doesNotThrow(() => renderAiCard(envelopeToCard({})));
});

test('空状态唯一写法：标题与说明转义，动作至多一个', () => {
  const html = emptyHtml({ title: '<i>空</i>', hint: 'h', action: { label: '去', onclick: 'window.OBB.app.openAssist()' } });
  assert.match(html, /class="ui-empty"/);
  assert.doesNotMatch(html, /<i>空<\/i>/);
  assert.equal((html.match(/<button/g) || []).length, 1);
  assert.equal((emptyHtml({ title: 't' }).match(/<button/g) || []).length, 0);
});

test('令牌与样式层：页面底色令牌浅深都有；精修层不写裸色值，不用侧边色条', () => {
  const tokens = read('src/tokens.css');
  assert.equal((tokens.match(/--bg-page:/g) || []).length, 2);
  const css = read('src/ui-redesign.css');
  const polish = css.slice(css.indexOf('界面精修（docs/UI-POLISH.md）'));
  assert.ok(polish.length > 2000);
  assert.doesNotMatch(polish, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(polish, /rgba?\(/);
  assert.doesNotMatch(polish, /border-left\s*:\s*[2-9]px/);
  assert.doesNotMatch(polish, /backdrop-filter/);
  assert.match(polish, /\.ui-aicard-step\.is-fail/);
  assert.match(polish, /prefers-reduced-motion/);
});
