// 用途：P1-2 文件收件箱 UI 纯函数（状态标签/摘要/大小）与英文词典无残留。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const { fileStateLabel, fileSizeText, fileSummary } = await import('../src/file-inbox-format.mjs');
const { fileInboxSectionHtml } = await import('../src/file-inbox.mjs').catch(() => ({ fileInboxSectionHtml: null }));
const { DICT_7: DICT_6 } = await import('../src/i18n-dict-7.mjs');
const ALL_DICT = {};
for (let i = 1; i <= 7; i++) Object.assign(ALL_DICT, (await import(`../src/i18n-dict-${i}.mjs`))[`DICT_${i}`]);

test('文件状态标签与摘要口径', () => {
  assert.equal(fileStateLabel('proposal_queued'), '已出确认卡');
  assert.equal(fileStateLabel('failed'), '处理失败');
  assert.equal(fileSizeText(512), '512 B');
  assert.equal(fileSizeText(2048), '2.0 KB');
  assert.match(fileSummary({ state: 'proposal_queued', extracted: { summary: 'Home Depot 113.00' } }), /已出确认卡 · Home Depot/);
  assert.match(fileSummary({ state: 'failed', error: { message: 'boom' } }), /处理失败 · boom/);
});

test('文件收件箱区：保留设置与清理入口齐全，新文案英文无残留', () => {
  const html = fileInboxSectionHtml ? fileInboxSectionHtml() : fs.readFileSync(new URL('../src/file-inbox.mjs', import.meta.url), 'utf8');
  assert.match(html, /文件收件箱/);
  assert.match(html, /mcp-file-retention/);
  assert.match(html, /cleanupMcpFilesUi/);
  const zhStrings = [...html.matchAll(/>([^<>]*[\u4e00-\u9fff][^<>]*)</g)].map((m) => m[1].trim()).filter(Boolean);
  for (const s of zhStrings) {
    const covered = Object.keys(ALL_DICT).some((k) => s.includes(k) || k.includes(s));
    assert.ok(covered, `英文词典缺: ${s}`);
  }
  const src = fs.readFileSync(new URL('../src/file-inbox-format.mjs', import.meta.url), 'utf8');
  for (const label of ['等待上传', '识别中', '已出确认卡', '已保存待看', '重复文件', '处理失败']) {
    assert.ok(DICT_6[label], `状态标签缺英文: ${label}`);
    assert.ok(src.includes(label));
  }
});
