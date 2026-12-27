// 用途：界面语言层回归测试（英文词典覆盖、模板短语、中文原文不被改写）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { translateText, getUiLang } from '../src/i18n.mjs';
import { DICT_1 } from '../src/i18n-dict-1.mjs';
import { DICT_2 } from '../src/i18n-dict-2.mjs';
import { DICT_3 } from '../src/i18n-dict-3.mjs';
import { DICT_4 } from '../src/i18n-dict-4.mjs';
import { DICT_5 } from '../src/i18n-dict-5.mjs';
import { DICT_6 } from '../src/i18n-dict-6.mjs';

test('core tab and settings labels translate to EN-CA', () => {
  assert.equal(translateText('今天'), 'Today');
  assert.equal(translateText('账本'), 'Books');
  assert.equal(translateText('单据'), 'Documents');
  assert.equal(translateText('报税'), 'Tax');
  assert.equal(translateText('界面语言'), 'Interface language');
  assert.equal(translateText('保存'), 'Save');
});

test('numbered phrases compose in English', () => {
  assert.equal(translateText('共 12 笔'), '12 entries in total');
  assert.equal(translateText('3 天前'), '3 days ago');
  assert.equal(translateText('2026 年'), '2026');
});

test('non-Chinese text is untouched', () => {
  assert.equal(translateText('GST/HST $124.30'), 'GST/HST $124.30');
  assert.equal(translateText(''), '');
});

test('dictionary covers extracted UI strings with no Chinese residue', () => {
  const dict = Object.assign({}, DICT_1, DICT_2, DICT_3, DICT_4, DICT_5, DICT_6);
  const keys = Object.keys(dict);
  assert.ok(keys.length > 3000, `expected >3000 entries, got ${keys.length}`);
  const residue = keys.filter((k) => /[㐀-鿿]/.test(translateText(k)));
  assert.deepEqual(residue, []);
});

test('default language follows system when nothing saved', () => {
  assert.ok(['zh', 'en'].includes(getUiLang()));
});
