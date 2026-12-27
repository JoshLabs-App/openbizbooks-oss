#!/usr/bin/env node
// 用途：0.1 秒四端契约对账与架构红线门禁（Rust 真源同步、onclick 断链、SW 缓存、RPC/工具名、Swift/Kotlin 原生桥、文档死链、文件体积与算钱红线）。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const warnings = [];

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

function walk(rel, exts) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return [];
  const st = fs.statSync(full);
  if (st.isFile()) return exts.has(path.extname(rel)) ? [rel] : [];
  const out = [];
  for (const ent of fs.readdirSync(full, { withFileTypes: true })) {
    if (['vendor', 'target', 'node_modules', 'build', '.gradle', 'Web', 'kernel', 'dist'].includes(ent.name)) continue;
    out.push(...walk(path.posix.join(rel, ent.name), exts));
  }
  return out.sort();
}

function lineOf(text, idx) {
  return text.slice(0, idx).split('\n').length;
}

// ---------------------------------------------------------------------------
// 0. Rust 单点真源 ↔ obb-kernel.mjs / types/obb-contracts.d.ts 自动同步校验
// ---------------------------------------------------------------------------
const syncCheck = spawnSync(process.execPath, [path.join(ROOT, 'scripts/sync-contracts.mjs'), '--check'], { encoding: 'utf8' });
if (syncCheck.status !== 0) {
  errors.push((syncCheck.stderr || syncCheck.stdout || 'contracts:sync --check failed').trim());
}

// 云端意图目录（工具清单单一真源）：定义/语义层变了但没重新生成 -> 失败
const intentCheck = spawnSync(process.execPath, [path.join(ROOT, 'scripts/gen-intent-catalog.mjs'), '--check'], { encoding: 'utf8' });
if (intentCheck.status !== 0) {
  errors.push((intentCheck.stderr || intentCheck.stdout || 'intent catalog check failed').trim());
}

// ---------------------------------------------------------------------------
// 1. HTML & JS 模板字符串 window.OBB.app.* / window.OBB.manual.* 存在性对账
// ---------------------------------------------------------------------------
const wbEntry = read('apps/web/src/workbench.mjs');
const appBlock = wbEntry.slice(wbEntry.indexOf('window.OBB.app = {'));
const appMethods = new Set([...appBlock.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*(?::|,|\n)/g)].map((m) => m[1]));
appMethods.delete('window');
appMethods.delete('OBB');
appMethods.delete('app');

const manualEntry = read('apps/web/src/manual-forms.mjs');
const manualBlock = manualEntry.slice(manualEntry.indexOf('.manual = {'));
const manualMethods = new Set([...manualBlock.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*(?::|,|\n)/g)].map((m) => m[1]));

const webUiFiles = ['apps/web/app.html', ...walk('apps/web/src', new Set(['.mjs', '.js']))];
for (const rel of webUiFiles) {
  const text = read(rel);
  for (const m of text.matchAll(/window\.OBB\.app\.([A-Za-z0-9_]+)/g)) {
    if (!appMethods.has(m[1])) {
      errors.push(`[UI 断链] ${rel}:${lineOf(text, m.index)} 调用了未挂载的 window.OBB.app.${m[1]}`);
    }
  }
  for (const m of text.matchAll(/window\.OBB\.manual\.([A-Za-z0-9_]+)/g)) {
    if (!manualMethods.has(m[1])) {
      errors.push(`[UI 断链] ${rel}:${lineOf(text, m.index)} 调用了未挂载的 window.OBB.manual.${m[1]}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Service Worker 离线预缓存完整性对账
// ---------------------------------------------------------------------------
const swText = read('apps/web/sw.js');
const swAssets = new Set([...swText.matchAll(/'(\.\/[^']+)'/g)].map((m) => m[1]));
for (const asset of swAssets) {
  const rel = asset === './' ? 'apps/web/index.html' : path.posix.join('apps/web', asset.slice(2));
  if (!exists(rel) && !asset.startsWith('./kernel/')) {
    errors.push(`[SW 404] apps/web/sw.js 预缓存了不存在的文件: ${asset}`);
  }
}
for (const rel of walk('apps/web/src', new Set(['.mjs', '.js', '.css']))) {
  const swRel = `./${rel.slice('apps/web/'.length)}`;
  if (!swAssets.has(swRel)) {
    errors.push(`[SW 漏包] ${rel} 未加入 apps/web/sw.js 的 ASSETS_TO_CACHE（跑 npm run web:build 可自动同步）`);
  }
}

// ---------------------------------------------------------------------------
// 3. 三端 RPC 方法名与 MCP 语义工具名静态对账
// ---------------------------------------------------------------------------
const rpcRust = fs.readdirSync(path.join(ROOT, 'crates/obb-core/src'))
  .filter((f) => /^rpc.*\.rs$/.test(f))
  .sort()
  .map((f) => read(`crates/obb-core/src/${f}`))
  .join('\n');
const validRpcs = new Set([...rpcRust.matchAll(/"([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)"/g)].map((m) => m[1]));

const defsRust = read('crates/obb-core/src/tools/defs.rs');
const validTools = new Set([...defsRust.matchAll(/\btool\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1]));
for (const modDir of fs.readdirSync(path.join(ROOT, 'modules'))) {
  const tp = path.posix.join('modules', modDir, 'tools.json');
  if (exists(tp)) {
    for (const t of JSON.parse(read(tp))) validTools.add(t.name);
  }
}

const jsCodeFiles = [
  ...walk('apps/web/src', new Set(['.mjs', '.js'])),
  ...walk('workers/obb-cloud/src', new Set(['.mjs', '.js'])),
  ...walk('crates/obb-core/js', new Set(['.mjs'])),
].filter((f) => !f.includes('/test/'));

for (const rel of jsCodeFiles) {
  const text = read(rel);
  for (const m of text.matchAll(/\b(?:rpc|call|invoke)\(\s*['"]([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)['"]/g)) {
    if (!validRpcs.has(m[1])) {
      errors.push(`[RPC 未注册] ${rel}:${lineOf(text, m.index)} 调用了内核不存在的 RPC 方法 "${m[1]}"`);
    }
  }
  for (const m of text.matchAll(/\btool\(\s*['"]([a-z0-9_]+)['"]/g)) {
    if (!validTools.has(m[1])) {
      errors.push(`[Tool 未注册] ${rel}:${lineOf(text, m.index)} 调用了未定义的语义工具 "${m[1]}"`);
    }
  }
}

// ---------------------------------------------------------------------------
// 4. 四端原生宿主桥（Web ↔ iOS Swift ↔ Android Kotlin）双向消息对账
// ---------------------------------------------------------------------------
const iosBridge = read('apps/ios/OpenBizBooks/WebShell.swift')
  + '\n' + read('apps/ios/OpenBizBooks/PackStore.swift');
const androidBridge = read('apps/android/app/src/main/java/com/openbizbooks/app/MainActivity.kt')
  + '\n' + read('apps/android/app/src/main/java/com/openbizbooks/app/AppUpdater.kt')
  + '\n' + read('apps/android/app/src/main/java/com/openbizbooks/app/PackStore.kt');

const iosHandled = new Set([...iosBridge.matchAll(/case\s+"([A-Za-z0-9_]+)"\s*:/g)].map((m) => m[1]));
const androidHandled = new Set([...androidBridge.matchAll(/"([A-Za-z0-9_]+)"\s*->/g)].map((m) => m[1]));
const ANDROID_ONLY_POST = new Set(); // iOS 与 Android 双端均已通过 PackStore 支持 checkUpdate 静默热更

for (const rel of walk('apps/web/src', new Set(['.mjs', '.js']))) {
  const text = read(rel);
  for (const m of text.matchAll(/NATIVE\??\.post\(\{\s*type:\s*['"]([A-Za-z0-9_]+)['"]/g)) {
    const t = m[1];
    if (!ANDROID_ONLY_POST.has(t) && !iosHandled.has(t)) {
      errors.push(`[iOS 桥未实现] ${rel}:${lineOf(text, m.index)} 发送了 "${t}"，但 WebShell.swift 未处理`);
    }
    if (!androidHandled.has(t)) {
      errors.push(`[Android 桥未实现] ${rel}:${lineOf(text, m.index)} 发送了 "${t}"，但 MainActivity.kt 未处理`);
    }
  }
}

const webDeliverBlock = wbEntry.slice(wbEntry.indexOf('window.OBB.native = {'), wbEntry.indexOf('window.OBB.app = {'));
const webHandledDeliver = new Set([...webDeliverBlock.matchAll(/msg\.type\s*===\s*['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]));
for (const m of iosBridge.matchAll(/"type"\s*:\s*"([A-Za-z0-9_]+)"/g)) {
  if (!webHandledDeliver.has(m[1])) {
    errors.push(`[Web 桥未接收] iOS WebShell.swift 回传了 type="${m[1]}"，但 workbench.mjs native.deliver 未处理`);
  }
}
for (const m of androidBridge.matchAll(/\.put\(\s*"type"\s*,\s*"([A-Za-z0-9_]+)"\s*\)/g)) {
  if (!webHandledDeliver.has(m[1])) {
    errors.push(`[Web 桥未接收] Android 宿主回传了 type="${m[1]}"，但 workbench.mjs native.deliver 未处理`);
  }
}

// ---------------------------------------------------------------------------
// 5. 文档相对路径防死链对账（防止过期说明指向已删除或改名的文件）
// ---------------------------------------------------------------------------
const docFiles = [
  'CLAUDE.md',
  'AGENTS.md',
  'crates/obb-core/CLAUDE.md',
  'apps/web/CLAUDE.md',
  'workers/obb-cloud/CLAUDE.md',
  ...walk('docs', new Set(['.md'])),
];
for (const docRel of docFiles) {
  if (!exists(docRel)) continue;
  const text = read(docRel);
  const baseDir = path.posix.dirname(docRel);
  for (const m of text.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    const href = m[1];
    if (/^(?:https?:|mailto:|conversation:|file:)/.test(href)) continue;
    const resolved = path.posix.normalize(path.posix.join(baseDir, href));
    if (!exists(resolved)) {
      errors.push(`[文档死链] ${docRel}:${lineOf(text, m.index)} 指向不存在的路径 "${href}"`);
    }
  }
}

// ---------------------------------------------------------------------------
// 6. 架构物理红线：单文件体积上限 + 首行「用途：」注释 + 前端禁止浮点算税
// ---------------------------------------------------------------------------
const WARN_LINES = 750;
const MAX_LINES = 850;

const allHandwritten = [
  ...walk('crates/obb-core/src', new Set(['.rs'])),
  ...walk('crates/obb-core/js', new Set(['.mjs'])),
  ...walk('apps/web/src', new Set(['.mjs', '.js', '.css'])),
  'apps/web/sw.js',
  ...walk('workers/obb-cloud/src', new Set(['.js', '.mjs'])),
  ...walk('apps/ios/OpenBizBooks', new Set(['.swift'])),
  ...walk('apps/android/app/src/main/java', new Set(['.kt'])),
  ...walk('scripts', new Set(['.mjs', '.sh'])),
].filter((f) => !f.includes('/test/'));

for (const rel of allHandwritten) {
  const text = read(rel);
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_LINES) {
    errors.push(`[体积超标] ${rel} 已达 ${lines.length} 行（硬上限 ${MAX_LINES} 行），请按业务职责拆分模块`);
  } else if (lines.length > WARN_LINES) {
    warnings.push(`[体积接近上限] ${rel} 为 ${lines.length} 行（建议 ≤ ${WARN_LINES} 行）`);
  }
  const head = lines.slice(0, 3).join('\n');
  if (!/用途[：:]/.test(head)) {
    errors.push(`[缺少首行用途] ${rel} 前 3 行未写「用途：…」（会导致 docs/CODEMAP.md 失真）`);
  }
}

const TAX_MATH_RE = /(?:\*|\/)\s*(?:0\.13|1\.13|0\.05|1\.05|0\.14975|1\.14975|0\.15|1\.15)\b/;
for (const rel of walk('apps/web/src', new Set(['.mjs', '.js']))) {
  if (rel.endsWith('site.js')) continue;
  const text = read(rel);
  const m = TAX_MATH_RE.exec(text);
  if (m) {
    errors.push(`[违反红线 1] ${rel}:${lineOf(text, m.index)} 疑似在前端硬编码税率乘除（${m[0]}），算钱必须走 obb-core`);
  }
}

// ---------------------------------------------------------------------------
// 7. 全局视觉风格硬代码门禁（禁止新建野生样式表、野生色值、幽灵 CSS 变量、毛玻璃与胶囊样式注入）
// ---------------------------------------------------------------------------
const stripCommentsKeepLines = (s, isCss) => {
  let out = s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  if (!isCss) out = out.replace(/(^|[^:])\/\/.*$/gm, '$1');
  return out;
};

const ALLOWED_CSS = new Set([
  'apps/web/src/tokens.css',
  'apps/web/src/workbench.css',
  'apps/web/src/workbench-views.css',
  'apps/web/src/muse-shell.css',
  'apps/web/src/muse-spaces.css',
  'apps/web/src/jm-tabs.css',
  'apps/web/src/ui-base.css',
  'apps/web/src/ui-redesign.css',
  'apps/web/src/site.css',
]);
for (const rel of walk('apps/web/src', new Set(['.css']))) {
  if (!ALLOWED_CSS.has(rel)) {
    errors.push(`[野生样式表] ${rel} 不在全局设计系统白名单中；请统一通过 tokens.css 与 workbench*.css 维护，禁止另建平行主题`);
  }
}

const tokensText = read('apps/web/src/tokens.css');
const definedCssVars = new Set([...tokensText.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));

const STYLE_EXEMPT_JS = new Set([
  'apps/web/src/theme-palette.mjs', // 单一系统色彩总表真源（与 tokens.css 双向同步）
  'apps/web/src/site.js',           // 独立产品官网脚本
  'apps/web/src/charts.mjs',        // Canvas 2D 读取 getComputedStyle 变量后的绘图兜底色
  'apps/web/src/toolbox.mjs',       // renderPayslipHtml 独立单文件离线打印工资条模板
  'apps/web/src/jm-print-docs.mjs', // 独立单文件离线打印发票/签字合同/T4·W-2 税表模板
  'apps/web/src/jm-print-ca-statement.mjs', // 加拿大表格版工资单（独立白纸打印模板，同 jm-print-docs）
]);
const workbenchStyleFiles = [
  'apps/web/src/workbench.css',
  'apps/web/src/workbench-views.css',
  'apps/web/src/muse-shell.css',
  'apps/web/src/muse-spaces.css',
  'apps/web/src/jm-tabs.css',
  ...walk('apps/web/src', new Set(['.mjs', '.js'])).filter((f) => !STYLE_EXEMPT_JS.has(f)),
];

const ROGUE_COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/g;
const ROGUE_BLUR_RE = /(?:-webkit-)?backdrop-filter\s*:\s*(?!none\b)[^;"'`]+/g;
const ROGUE_IMPORT_RE = /@import\s+/g;
const ROGUE_FONT_RE = /font-family\s*:\s*(?!var\(--font-(?:sans|num|mono)\)|inherit\b)\S[^;"'`]*/g;

for (const rel of workbenchStyleFiles) {
  const isCss = rel.endsWith('.css');
  const clean = stripCommentsKeepLines(read(rel), isCss);
  for (const m of clean.matchAll(ROGUE_COLOR_RE)) {
    errors.push(`[野生色值拦截] ${rel}:${lineOf(clean, m.index)} 硬编码了颜色 "${m[0]}"；全局色彩只准在 tokens.css 定义并通过 var(--*) 引用`);
  }
  for (const m of clean.matchAll(ROGUE_BLUR_RE)) {
    errors.push(`[野生毛玻璃拦截] ${rel}:${lineOf(clean, m.index)} 使用了 "${m[0].trim()}"；移动端与跨端统一实底表面，禁止私加毛玻璃`);
  }
  if (isCss) {
    for (const m of clean.matchAll(ROGUE_IMPORT_RE)) {
      errors.push(`[外链样式拦截] ${rel}:${lineOf(clean, m.index)} 禁止使用 @import 引入外部字体或平行样式`);
    }
  }
  for (const m of clean.matchAll(ROGUE_FONT_RE)) {
    errors.push(`[野生字体拦截] ${rel}:${lineOf(clean, m.index)} 脱离了唯一字体栈 "${m[0].trim()}"；只准使用 var(--font-sans)、var(--font-num) 或 var(--font-mono)`);
  }
  for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    if (!definedCssVars.has(m[1])) {
      errors.push(`[幽灵设计令牌] ${rel}:${lineOf(clean, m.index)} 引用了未在 tokens.css 定义的变量 "${m[1]}"`);
    }
  }
}

for (const rel of walk('modules', new Set(['.json']))) {
  if (!rel.endsWith('/views.json')) continue;
  const raw = read(rel);
  if (/<style\b|style\s*=|#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|backdrop-filter/i.test(raw)) {
    errors.push(`[胶囊样式越权] ${rel} 包含原始 CSS 或硬编码颜色；胶囊只准使用声明式语义槽位由宿主统一渲染`);
  }
}

// ---------------------------------------------------------------------------
// 8. D-48 四道治理门禁：WASM 体积/新鲜度、禁止裸 UTC 切片、零工程黑话、wb 顶层字段与 10k 导出预算测试
// ---------------------------------------------------------------------------
// 8.1 WASM gzip 体积（>1.25 MiB 预警 / >1.50 MiB 阻断）+ mtime 新鲜度
const wasmRel = 'apps/web/kernel/obb_core.wasm';
if (!exists(wasmRel)) {
  errors.push(`[WASM 缺失] ${wasmRel} 不存在，请先运行 npm run web:build`);
} else {
  const wasmPath = path.join(ROOT, wasmRel);
  const wasmRaw = fs.readFileSync(wasmPath);
  const wasmGzipBytes = zlib.gzipSync(wasmRaw, { level: 9 }).length;
  const WARN_WASM_GZIP = Math.round(1.25 * 1024 * 1024);
  const MAX_WASM_GZIP = Math.round(1.50 * 1024 * 1024);
  if (wasmGzipBytes > MAX_WASM_GZIP) {
    errors.push(`[WASM 体积超标] ${wasmRel} gzip 为 ${(wasmGzipBytes / 1048576).toFixed(2)} MiB（硬上限 1.50 MiB）`);
  } else if (wasmGzipBytes > WARN_WASM_GZIP) {
    warnings.push(`[WASM 体积预警] ${wasmRel} gzip 为 ${(wasmGzipBytes / 1048576).toFixed(2)} MiB（建议 <= 1.25 MiB）`);
  }
  const wasmMtime = fs.statSync(wasmPath).mtimeMs;
  let newestRs = { rel: '', mtime: 0 };
  for (const rsRel of walk('crates/obb-core/src', new Set(['.rs']))) {
    const mt = fs.statSync(path.join(ROOT, rsRel)).mtimeMs;
    if (mt > newestRs.mtime) newestRs = { rel: rsRel, mtime: mt };
  }
  if (newestRs.mtime > wasmMtime + 1000) {
    errors.push(`[WASM 产物过期] ${wasmRel} 旧于 Rust 源码 ${newestRs.rel}，请运行 npm run web:build 重新编译`);
  }
}

// 8.2 禁止前端裸写 .toISOString().slice(0, 10)（防北美晚间跨日错位）
for (const rel of walk('apps/web/src', new Set(['.mjs', '.js']))) {
  const clean = stripCommentsKeepLines(read(rel), false);
  const m = /\.toISOString\(\)\.slice\(\s*0\s*,\s*10\s*\)/.exec(clean);
  if (m) {
    errors.push(`[时区日期红线] ${rel}:${lineOf(clean, m.index)} 禁止裸用 .toISOString().slice(0, 10)，请改用 localDateStr / utcDateStr`);
  }
}

// 8.3 禁止面向用户的 Web UI 出现工程黑话
const JARGON_RE = /微内核|0\s*Token|128\s*位定点|沙盒探针|零浮点/i;
for (const rel of ['apps/web/app.html', ...walk('apps/web/src', new Set(['.mjs', '.js']))]) {
  const clean = rel.endsWith('.html') ? read(rel) : stripCommentsKeepLines(read(rel), false);
  const m = JARGON_RE.exec(clean);
  if (m) {
    errors.push(`[工程黑话拦截] ${rel}:${lineOf(clean, m.index)} 出现内部术语 "${m[0]}"，面向用户文案必须使用大白话`);
  }
}

// 8.4 冻结 wb-state.mjs 中 wb 顶层字段白名单 + 校验 10,000 笔交易导出 <= 15 MiB 门禁测试存在
const WB_ALLOWED_KEYS = new Set([
  'book', 'wasmBytes', 'k', 'cloud', 'capsules', 'manifest', 'persona', 'selected',
  'appLockState', 'theme', 'receipt', 'manual', 'onRenderAll', 'onRenderHeader',
  'onScheduleSync', 'onDrawCharts', 'onClearReceipt', 'onShowAnswer', 'onProposalResolved',
  'onBibiWorking', 'onBibiAsyncStart', 'onBibiAsyncEnd', 'onBibiCelebrate',
]);
const wbStateText = stripCommentsKeepLines(read('apps/web/src/wb-state.mjs'), false);
const wbMatch = /export const wb = \{([\s\S]*?)\n\};/.exec(wbStateText);
if (!wbMatch) {
  errors.push('[wb 状态冻结] 未能在 apps/web/src/wb-state.mjs 中解析 export const wb = { ... };');
} else {
  const actualKeys = [...wbMatch[1].matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*:/gm)].map((m) => m[1]);
  for (const k of actualKeys) {
    if (!WB_ALLOWED_KEYS.has(k)) {
      errors.push(`[wb 状态冻结] apps/web/src/wb-state.mjs 新增了未审批顶层字段 "wb.${k}"（D-48 冻结白名单）`);
    }
  }
}
const exportGateTest = read('crates/obb-core/tests/cfo_export_and_whatif.rs');
if (!exportGateTest.includes('fn export_10k_transactions_within_15mib_budget')) {
  errors.push('[导出体积门禁缺失] crates/obb-core/tests/cfo_export_and_whatif.rs 缺少 10,000 笔交易导出 <= 15 MiB 测试');
}

// ---------------------------------------------------------------------------
// 9. 商业包物理零研发污染门禁（D-51：公开商业包严禁出现研发指挥台路由、胶囊或私有域，守死 Apple 2.3.1 / 2.5.2）
// ---------------------------------------------------------------------------
const FORBIDDEN_DEV_SYMBOLS_RE = /\b(?:firefly-cmd|firefly-pocket|dev-commander|mod-dev-bridge|cap-dev-commander|cmd\.joshlabs\.dev)\b/i;
const publicCommercialFiles = [
  'apps/web/app.html',
  'apps/web/index.html',
  'apps/web/developers.html',
  'apps/web/privacy.html',
  'apps/web/delete-account.html',
  'apps/web/support.html',
  'apps/web/terms.html',
  ...walk('apps/web/src', new Set(['.mjs', '.js', '.css'])),
  ...walk('apps/ios/OpenBizBooks', new Set(['.swift'])),
  ...walk('apps/android/app/src/main/java', new Set(['.kt'])),
];
for (const rel of publicCommercialFiles) {
  if (!exists(rel)) continue;
  const text = read(rel);
  const m = FORBIDDEN_DEV_SYMBOLS_RE.exec(text);
  if (m) {
    errors.push(`[商业包零研发污染] ${rel}:${lineOf(text, m.index)} 检出禁止的研发指挥符号 "${m[0]}"（D-51 物理双舱红线）`);
  }
}

if (warnings.length) {
  for (const w of warnings) console.warn(`WARN ${w}`);
}
if (errors.length) {
  for (const e of errors) console.error(`FAIL ${e}`);
  process.exit(1);
}
console.log(`[contracts] OK (${allHandwritten.length} files, ${definedCssVars.size} design tokens locked, ${appMethods.size} UI actions, ${swAssets.size} SW assets, ${validRpcs.size} RPCs, ${validTools.size} tools, ${webHandledDeliver.size} bridge events)`);
