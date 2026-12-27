#!/usr/bin/env node
// 用途：扫描全仓手写源码文件首行「用途：…」与导出符号/RPC/工具契约，同步生成并校验 docs/CODE_MAP.md 与 docs/CODEMAP.md。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = ['docs/CODEMAP.md', 'docs/CODE_MAP.md'];

/** 高频修改任务 → 第一站文件与核心函数（保持精炼直观） */
const TASK_ROUTES = [
  ['改待确认卡片 / 1 秒改数 / 审批入账', '`apps/web/src/ai-chat.mjs` (`renderColleague`, `openEditPopover`, `saveEditPopover`) ↔ `crates/obb-core/src/ai_proposals.rs` (`stage_ai_proposal`, `resolve_proposal`)'],
  ['改分类记忆（「记住了」+ 撤销）', '`apps/web/src/ai-chat.mjs` (`learnMerchant`, `undoLearn`) ↔ `crates/obb-core/src/merchant_rules.rs` (`upsert_merchant_rule`, `delete_merchant_rule`, `match_merchant_rule`)'],
  ['改 AI 同事开场白 / 首次见面 5 题 / 情境问题与零 Token 对话直答', '`apps/web/src/colleague.mjs` (`buildGreeting`, `formatStatusAnswer`) + `apps/web/src/ai-answers.mjs` (`showAnswer`, `renderCmdPalette`, `saveAnswerCommand`)'],
  ['改顶栏同步状态 / 左上角「我的账本」切换', '`apps/web/src/sync-bar.mjs` (`syncStatusText`, `renderHeader`, `openBookSwitcher`, `switchBook`) ↔ `apps/web/src/cloud-sync.mjs` (`syncOnce`)'],
  ['改账本四格看板 / 现金走势 / 下钻筛选', '`apps/web/src/ledger-view.mjs` (`renderDashboard`, `renderCharts`, `drill`) ↔ `crates/obb-core/src/tools/read.rs` (`get_tax_and_cashflow_status`, `query_ledger`)'],
  ['改 5 列闪电键盘 / 算式求值', '`apps/web/src/ledger-view.mjs` (`pressKey`, `commitKeypad`) ↔ `crates/obb-core/src/money.rs` (`evaluate_keypad_expression`)'],
  ['改手工记账弹窗（支出/收款/发票/里程/图表）', '`apps/web/src/manual-forms.mjs` (`createManualForms`)'],
  ['改拍小票暂存 / 直存老板 Google Drive', '`apps/web/src/receipt-capture.mjs` (`captureReceipt`, `uploadReceipt`) + `apps/web/src/google-drive.mjs` (`GoogleDrive`)'],
  ['改小票 OCR 文字提取 / 商户词典 / 倾斜拼行', '`apps/web/src/receipt-parse.mjs` (`parseReceiptText`) + `receipt-merchants.mjs` + `receipt-rows.mjs` (`mergeReceiptRows`)'],
  ['改底部一句话离线速记与查账指令解析', '`apps/web/src/quick-parse.mjs` (`parseCommand`, `inferStatusFocus`, `resolveRange`)'],
  ['改工具箱胶囊开关 / 区域税包自生长', '`apps/web/src/toolbox-view.mjs` (`renderToolbox`, `activateTaxPack`) ↔ `crates/obb-core/src/module_registry.rs` + `regional_pack.rs`'],
  ['改通用声明式胶囊 VM / 对话即造模块 / AI 自进化与句式蒸馏', '`crates/obb-core/src/capsule_vm.rs` + `self_evolve.rs` ↔ `apps/web/src/self-evolve-ui.mjs` + `capsule-views.mjs` ↔ `workers/obb-cloud/src/evolve.js`'],
  ['改账本资料 / 报税频率 / 联系人 / 导出备份', '`apps/web/src/book-settings.mjs` (`openSettings`, `saveBookProfile`, `saveContact`) ↔ `crates/obb-core/src/book_admin.rs`'],
  ['改发票/单据状态机与 ISSUED_DOCUMENT_LOCKED 硬锁', '`crates/obb-core/src/module_docs.rs` (`transition_module_doc_status`, `record_module_doc_payment`) + `ledger_schema.rs` + `modules/mod-invoicing/`'],
  ['改销售税 / 里程抵扣 / 报税截止日计算', '`crates/obb-core/src/tax_engine.rs` (`calculate_sales_tax`, `calc_mileage_deduction`) + `tax_calendar.rs`'],
  ['改加拿大 / 美国法定工资扣缴', '`crates/obb-core/src/payroll_engine.rs` → 加拿大 `payroll_ca.rs` / 美国 `payroll_us.rs`'],
  ['改主动简报巡检探针与重复支出一键合并', '`crates/obb-core/src/cfo_probes.rs` + `duplicate_expenses.rs` (`list_duplicate_expense_groups`, `merge_duplicate_group`, `dismiss_duplicate_group`) ↔ `apps/web/src/duplicate-merge.mjs` (`duplicateProbeCard`, `mergeDuplicates`, `openDuplicateModal`)'],
  ['改 MCP 能力清单与语义工具契约', '`crates/obb-core/src/tools/defs.rs` + `tools/mod.rs` + `tools/propose.rs` + `tools/capsule_tools.rs`'],
  ['改第一性原理自解与现场造轮子（只读 SQL / 算式表 / 固化小工具）', '`apps/web/src/ai-wheels.mjs` + `ai-wheels-local.mjs` ↔ `workers/obb-cloud/src/ai_solver.js` ↔ `crates/obb-core/src/wheel_sandbox.rs` + `custom_tools.rs`'],
  ['改云端验证码登录 / OpLog 多设备同步', '`workers/obb-cloud/src/index.js` + `workers/obb-cloud/src/auth.js` + `workers/obb-cloud/src/sync.js` ↔ `crates/obb-core/src/oplog_sync.rs`'],
  ['改云端 Remote MCP `/mcp` / 脱敏 AI 网关', '`workers/obb-cloud/src/cloud.js` (`handleMcp`, `redact`, `handleCloudRoutes`)'],
  ['改 JoshMoney 历史账本关联与导入迁移', '`apps/web/src/sync-bar.mjs` (`openJoshMoneyImport`) ↔ `workers/obb-cloud/src/joshmoney.js` ↔ `crates/obb-core/src/migrate_joshmoney.rs`'],
  ['改单一色彩总表', '`apps/web/src/theme-palette.mjs` ↔ `apps/web/src/tokens.css` (`scripts/sync-theme-tokens.mjs`, `scripts/check-hardcoded-colors.mjs`)'],
];

const GROUPS = [
  { title: '一、`crates/obb-core`（Rust 确定性微内核 + WASM 加载器）', roots: ['crates/obb-core/src', 'crates/obb-core/js'], exts: new Set(['.rs', '.mjs']) },
  { title: '二、`apps/web/src`（离线优先网页工作台 + 官网）', roots: ['apps/web/src', 'apps/web/sw.js'], exts: new Set(['.mjs', '.js', '.css']) },
  { title: '三、`workers/obb-cloud/src`（Cloudflare 同步 + Remote MCP + AI 网关）', roots: ['workers/obb-cloud/src'], exts: new Set(['.js', '.mjs']) },
  { title: '四、`apps/ios` & `apps/android` & `scripts`（10% 薄原生壳与构建切包脚本）', roots: ['apps/ios/OpenBizBooks', 'apps/android/app/src/main/java', 'scripts'], exts: new Set(['.swift', '.kt', '.mjs', '.sh']) },
];

function walk(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return [];
  const st = fs.statSync(full);
  if (st.isFile()) return [rel];
  const out = [];
  for (const ent of fs.readdirSync(full, { withFileTypes: true })) {
    if (['vendor', 'target', 'node_modules', 'build', '.gradle', 'Web', 'test', 'kernel'].includes(ent.name)) continue;
    out.push(...walk(path.posix.join(rel, ent.name)));
  }
  return out.sort();
}

function extractPurpose(lines) {
  for (const raw of lines.slice(0, 5)) {
    const t = raw.trim();
    if (!t || t.startsWith('#!')) continue;
    const cleaned = t
      .replace(/^\/\/!?\s*/, '')
      .replace(/^\/\*+\s*/, '')
      .replace(/\*\/$/, '')
      .replace(/^#\s*/, '')
      .replace(/^用途[：:]\s*/, '')
      .trim();
    if (cleaned) return cleaned;
  }
  return '';
}

function lineOf(text, idx) {
  return text.slice(0, idx).split('\n').length;
}

function extractExports(rel, text) {
  const ext = path.extname(rel);
  const items = [];
  const seen = new Set();
  const push = (name, idx) => {
    if (seen.has(name)) return;
    seen.add(name);
    items.push({ name, line: lineOf(text, idx) });
  };
  if (ext === '.rs') {
    for (const m of text.matchAll(/^\s*pub\s+(?:async\s+)?(?:fn|struct|enum)\s+([A-Za-z0-9_]+)/gm)) {
      push(m[1], m.index);
    }
  } else if (ext === '.mjs' || ext === '.js') {
    for (const m of text.matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const)\s+([A-Za-z0-9_$]+)/gm)) {
      push(m[1], m.index);
    }
  } else if (ext === '.swift' || ext === '.kt') {
    for (const m of text.matchAll(/^\s*(?:final\s+|public\s+)?(?:class|struct|enum|object)\s+([A-Za-z0-9_]+)/gm)) {
      push(m[1], m.index);
    }
  }
  return items.slice(0, 6);
}

function extractKernelContracts() {
  const rpcText = fs.readdirSync(path.join(ROOT, 'crates/obb-core/src'))
    .filter((f) => /^rpc.*\.rs$/.test(f))
    .sort()
    .map((f) => fs.readFileSync(path.join(ROOT, 'crates/obb-core/src', f), 'utf8'))
    .join('\n');
  const rpcs = [...new Set([...rpcText.matchAll(/"([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)"/g)].map((m) => m[1]))]
    .filter((x) => !x.endsWith('.json') && !x.endsWith('.sqlite') && !['capsule.propose_doc', 'capsule.query_docs'].includes(x));
  const errText = fs.readFileSync(path.join(ROOT, 'crates/obb-core/src/errors.rs'), 'utf8');
  const errs = [...errText.matchAll(/pub const CODE_[A-Z0-9_]+:\s*&str\s*=\s*"([A-Z0-9_]+)"/g)].map((m) => m[1]);
  const defsText = fs.readFileSync(path.join(ROOT, 'crates/obb-core/src/tools/defs.rs'), 'utf8');
  const tools = [...new Set([...defsText.matchAll(/\btool\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1]))];
  return { rpcs, errs, tools };
}

function buildMarkdown(docLabel) {
  const { rpcs, errs, tools } = extractKernelContracts();
  const out = [];
  out.push(`# OpenBizBooks 代码地图（\`${docLabel}\`）`);
  out.push('');
  out.push('> 由 `npm run map` / `npm run codemap`（[`scripts/codemap.mjs`](../scripts/codemap.mjs)）自动生成，并由 Git `pre-commit` 钩子自动同步。**AI 改代码前先看本页定位目标文件与导出符号，再用 `npm run slice -- <名>` 切出定义（地图不写行数，免并行冲突），禁止盲扫全仓或读 `vendor/`、`fixtures/golden/`。**');
  out.push('');
  out.push('## 速查：要改什么 → 去哪个文件、哪个函数');
  out.push('');
  out.push('| 要改什么 | 目标文件与核心函数 |');
  out.push('| :--- | :--- |');
  for (const [task, target] of TASK_ROUTES) {
    out.push(`| ${task} | ${target} |`);
  }
  out.push('');
  out.push('## 三端同名契约（Rust 内核 ↔ Web 工作台 ↔ Cloud Worker 用同一字符串，一搜见三端）');
  out.push('');
  out.push(`- **语义工具（\`tools.call\` / MCP）**：${tools.map((t) => `\`${t}\``).join('、')}（另含胶囊注入：\`propose_invoice\`、\`propose_mileage_trip\`）`);
  out.push(`- **内核 RPC（\`rpc.rs\` ↔ \`ObbKernel.call\`）**：${rpcs.map((r) => `\`${r}\``).join('、')}`);
  out.push(`- **统一错误码（\`errors.rs\` ↔ \`OBB_ERRORS\`）**：${errs.map((e) => `\`${e}\``).join('、')}`);
  out.push('');
  out.push('## 全仓手写文件清单（自动提取首行用途 + 导出符号）');
  out.push('');

  for (const g of GROUPS) {
    out.push(`### ${g.title}`);
    out.push('');
    out.push('| 文件 | 用途（首行注释） | 主要导出函数 / 类型 |');
    out.push('| :--- | :--- | :--- |');
    const files = g.roots.flatMap(walk).filter((f) => g.exts.has(path.extname(f)));
    for (const rel of files) {
      if (rel === 'scripts/codemap.mjs') continue;
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const lines = text.split(/\r?\n/);
      const purpose = extractPurpose(lines).replace(/\|/g, '\\|');
      const exps = extractExports(rel, text);
      const expStr = exps.length ? exps.map((x) => `\`${x.name}\``).join(', ') : '—';
      out.push(`| \`${rel}\` | ${purpose} | ${expStr} |`);
    }
    out.push('');
  }
  return out.join('\n');
}

if (process.argv.includes('--check')) {
  const stale = [];
  for (const rel of TARGETS) {
    const expected = buildMarkdown(rel);
    const full = path.join(ROOT, rel);
    const cur = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
    if (cur !== expected) stale.push(rel);
  }
  if (stale.length > 0) {
    console.error(`${stale.join(', ')} out of date. Run \`npm run map\` or \`npm run codemap\`.`);
    process.exit(1);
  }
  const lineCount = buildMarkdown(TARGETS[0]).split('\n').length;
  console.log(`${TARGETS.join(' & ')} up to date (${lineCount} lines each).`);
} else {
  let lineCount = 0;
  for (const rel of TARGETS) {
    const md = buildMarkdown(rel);
    lineCount = md.split('\n').length;
    fs.writeFileSync(path.join(ROOT, rel), md, 'utf8');
  }
  console.log(`Generated ${TARGETS.join(' & ')} (${lineCount} lines each).`);
}
