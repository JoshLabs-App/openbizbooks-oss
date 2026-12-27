// 用途：发票真发送 UI 状态文案诚实（sent=服务商已接受）+ 无收款链接红线。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

if (typeof globalThis.window === 'undefined') {
  globalThis.window = globalThis;
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.addEventListener = () => {};
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
}
const { deliveryStateText } = await import('../src/invoice-send.mjs');

test('发送状态文案如实分层，不把排队/交接说成已送达', () => {
  assert.match(deliveryStateText('sent'), /服务商已接受/);
  assert.equal(deliveryStateText('delivered'), '已送达');
  assert.equal(deliveryStateText('bounced'), '退信');
  assert.equal(deliveryStateText('failed'), '发送失败');
});

test('发票发送相关源码不含收款链接（用户决定：不做收款连接）', () => {
  for (const f of ['../src/invoice-send.mjs', '../src/delivery-outbox.mjs']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /stripe|payment.?link|pay now|收款链接/i, f);
  }
  const cloud = fs.readFileSync(new URL('../../../workers/obb-cloud/src/invoice_delivery.js', import.meta.url), 'utf8');
  assert.doesNotMatch(cloud, /stripe\.com|checkout\.|payment_link/i);
});
