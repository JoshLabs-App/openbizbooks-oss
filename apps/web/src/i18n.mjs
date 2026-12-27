// 用途：界面语言层（中文原文为真源；英文模式下运行时词典翻译 DOM 文本与属性，中文模式零改动）。
import { DICT_1} from './i18n-dict-1.mjs';
import { DICT_2} from './i18n-dict-2.mjs';
import { DICT_3} from './i18n-dict-3.mjs';
import { DICT_4} from './i18n-dict-4.mjs';
import { DICT_5} from './i18n-dict-5.mjs';
import { DICT_6} from './i18n-dict-6.mjs';
import { DICT_7} from './i18n-dict-7.mjs';
import { DICT_8} from './i18n-dict-8.mjs';

const EXTRA = { '界面语言': 'Interface language', '中文': 'Chinese', '英文': 'English', '双语': 'Bilingual', '首页': 'Home', '记账': 'Ledger', '总览': 'Overview', '此刻': 'Today', '单据': 'Documents', '账本': 'Books', '本月收入': 'Income this month', '本月支出': 'Expenses this month', '年': '', '个': '' };
const DICT = Object.assign({}, DICT_1, DICT_2, DICT_3, DICT_4, DICT_5, DICT_6, DICT_7, DICT_8, EXTRA);
const LANG_KEY = 'obb_ui_lang';
const CJK = /[㐀-鿿]/;

// 长短语优先的子串替换表（只用 ≥4 个汉字的短语，避免误伤用户数据里的短词）
const PHRASES = Object.keys(DICT)
.filter((k) => (k.match(/[㐀-鿿]/g) || []).length >= 4)
.sort((a, b) => b.length - a.length);

const PATTERNS = [
[/(\d+)\s*天前/g, '$1 days ago'],
[/(\d+)\s*小时前/g, '$1 hours ago'],
[/(\d+)\s*分钟前/g, '$1 minutes ago'],
[/(\d{4})年(\d{1,2})月(\d{1,2})日/g, '$1-$2-$3'],
[/(\d{4})年(\d{1,2})月/g, '$1-$2'],
[/(\d{1,2})月(\d{1,2})日/g, '$1/$2'],
[/第\s*(\d+)\s*页/g, 'Page $1'],
[/共\s*(\d+)\s*笔/g, '$1 entries in total'],
[/共\s*(\d+)\s*条/g, '$1 items in total'],
[/共\s*(\d+)\s*张/g, '$1 in total'],
[/(\d+)\s*笔/g, '$1 entries'],
[/(\d+)\s*条/g, '$1 items'],
[/(\d+)\s*天/g, '$1 days'],
[/(\d+)\s*个月/g, '$1 months'],
[/(\d{4})\s*年/g, '$1'],
  [/(\d+)\s*年/g, '$1 years'],
[/(\d+)\s*人/g, '$1 people'],
[/(\d+)\s*个/g, '$1'],
[/(\d+)\s*次/g, '$1 times'],
];

export function getUiLang() {
try {
const saved = localStorage.getItem(LANG_KEY);
if (saved === 'zh' || saved === 'en') return saved;
} catch { /* 私密模式 */}
const nav = (typeof navigator!== 'undefined' && (navigator.language || '')) || '';
return /^zh/i.test(nav)? 'zh': 'en';
}

export function translateText(s) {
if (!s ||!CJK.test(s)) return s;
const trimmed = s.trim();
if (trimmed in DICT) return s.replace(trimmed, DICT[trimmed]);
let out = s;
for (const phrase of PHRASES) {
if (out.includes(phrase)) out = out.split(phrase).join(DICT[phrase]);
}
for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
// 残留的短标签精确片段（标点分隔）
out = out.replace(/[㐀-鿿][㐀-鿿A-Za-z0-9 /·、，：；。！？…—\-()（）「」『』%]*/g, (seg) => {
const t = seg.trim();
return t in DICT ? seg.replace(t, DICT[t]): seg;
});
return out;
}

const originals = new WeakMap(); // node -> 原文（切回中文时恢复）
const attrOriginals = new WeakMap(); // el -> {attr: 原文}
const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
let observer = null;
let applying = false;

function skipNode(node) {
const el = node.nodeType === 1? node: node.parentElement;
if (!el) return true;
if (el.closest('script, style, textarea, [data-no-i18n], [contenteditable="true"]')) return true;
return false;
}

function translateNode(node) {
if (node.nodeType === 3) {
if (!CJK.test(node.nodeValue || '') || skipNode(node)) return;
if (!originals.has(node)) originals.set(node, node.nodeValue);
const next = translateText(originals.get(node));
if (next!== node.nodeValue) node.nodeValue = next;
return;
}
if (node.nodeType!== 1 || skipNode(node)) return;
for (const attr of ATTRS) {
const val = node.getAttribute?.(attr);
if (val && CJK.test(val)) {
const store = attrOriginals.get(node) || {};
if (!(attr in store)) { store[attr] = val; attrOriginals.set(node, store);}
const next = translateText(store[attr]);
if (next!== val) node.setAttribute(attr, next);
}
}
const walker = document.createTreeWalker(node, 5 /* SHOW_TEXT|SHOW_ELEMENT */);
let cur;
while ((cur = walker.nextNode())) {
if (cur!== node) translateNodeShallow(cur);
}
}

function translateNodeShallow(node) {
if (node.nodeType === 3) {
if (!CJK.test(node.nodeValue || '') || skipNode(node)) return;
if (!originals.has(node)) originals.set(node, node.nodeValue);
const next = translateText(originals.get(node));
if (next!== node.nodeValue) node.nodeValue = next;
return;
}
if (node.nodeType === 1 &&!skipNode(node)) {
for (const attr of ATTRS) {
const val = node.getAttribute?.(attr);
if (val && CJK.test(val)) {
const store = attrOriginals.get(node) || {};
if (!(attr in store)) { store[attr] = val; attrOriginals.set(node, store);}
const next = translateText(store[attr]);
if (next!== val) node.setAttribute(attr, next);
}
}
}
}

function restoreAll(root) {
  if (!root || typeof document.createTreeWalker !== 'function') return;
const walker = document.createTreeWalker(root, 5 /* SHOW_TEXT|SHOW_ELEMENT */);
let cur;
while ((cur = walker.nextNode())) {
if (cur.nodeType === 3 && originals.has(cur)) cur.nodeValue = originals.get(cur);
if (cur.nodeType === 1 && attrOriginals.has(cur)) {
for (const [attr, val] of Object.entries(attrOriginals.get(cur))) cur.setAttribute(attr, val);
}
}
}

export function applyUiLang(lang) {
if (typeof document === 'undefined') return lang;
document.documentElement.lang = lang === 'en'? 'en-CA': 'zh-CN';
if (lang!== 'en') {
observer?.disconnect();
observer = null;
if (document.body) restoreAll(document.body);
return lang;
}
const run = () => {
if (applying ||!document.body) return;
applying = true;
try {
translateNode(document.body);
if (document.title && CJK.test(document.title)) document.title = translateText(document.title);
} finally { applying = false;}
};
run();
if (!observer && typeof MutationObserver!== 'undefined') {
let queued = false;
observer = new MutationObserver((mutations) => {
if (applying || queued) return;
const relevant = mutations.some((m) => m.type === 'childList' || m.type === 'characterData'
|| (m.type === 'attributes' && ATTRS.includes(m.attributeName)));
if (!relevant) return;
queued = true;
requestAnimationFrame(() => { queued = false; run();});
});
observer.observe(document.body, {
childList: true, subtree: true, characterData: true,
attributes: true, attributeFilter: ATTRS,
});
}
return lang;
}

export function setUiLang(lang) {
const val = lang === 'en'? 'en': 'zh';
try { localStorage.setItem(LANG_KEY, val);} catch { /* 私密模式 */}
return applyUiLang(val);
}

export function initI18n() {
return applyUiLang(getUiLang());
}
