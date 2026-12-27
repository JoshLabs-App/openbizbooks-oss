import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coalesceDecision, NOTIFY_CATEGORIES } from '../src/system-notify.mjs';
import { connectGuideHtml } from '../src/connect-guide.mjs';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

test('notify categories cover confirm/bills/deadlines/sync and coalesce within 5 minutes', () => {
  assert.deepEqual(NOTIFY_CATEGORIES.map((c) => c.id), ['confirm', 'bills', 'deadlines', 'sync']);
  const now = 1_000_000;
  assert.equal(coalesceDecision({}, 'confirm', 'queued', now).send, true);
  const log = { 'confirm:queued': { at: now, count: 1 } };
  const again = coalesceDecision(log, 'confirm', 'queued', now + 60_000);
  assert.equal(again.send, false);
  assert.equal(again.count, 2);
  assert.equal(coalesceDecision(log, 'confirm', 'queued', now + 6 * 60_000).send, true);
  assert.equal(coalesceDecision(log, 'sync', 'queued', now + 60_000).send, true);
});

test('connect guide has per-platform steps, URL, first prompts, troubleshooting', () => {
  const html = connectGuideHtml(esc);
  for (const name of ['Muse', 'Claude', 'ChatGPT']) assert.match(html, new RegExp(name));
  assert.match(html, /https:\/\/cloud\.openbizbooks\.com\/mcp/);
  assert.match(html, /数字/);
  assert.match(html, /401/);
  assert.match(html, /get_proposal_status/);
  assert.match(html, /复制地址/);
});
