#!/usr/bin/env node
// 用途：跨四端特征图谱手术刀切片器（--index 极低熵能力路由目录 + --feature/--tool/--rpc 零无关噪音代码打包）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 正交能力域目录（< 250 Token 第一级寻址路由，防 AI 盲读全仓无关文件） */
export const CAPABILITY_DOMAINS = [
  {
    id: 'capsule-vm',
    label: '通用声明式五合一胶囊虚拟机 & 沙盒自检',
    entrypoints: ['validate_and_dry_run_capsule', 'call_declarative_capsule_tool', 'compile_declarative_posting', 'renderCapsuleFormModal'],
    rpcs: ['capsule.validateAndDryRun', 'module.install', 'module.setEnabled'],
    files: ['crates/obb-core/src/capsule_vm.rs', 'crates/obb-core/src/capsule_sandbox.rs', 'apps/web/src/capsule-views.mjs', 'workers/obb-cloud/src/evolve.js'],
  },
  {
    id: 'self-evolve',
    label: '痛觉摩擦感知、L1→L0 句式蒸馏同步 & 工作台自适应改造',
    entrypoints: ['learn_intent_rule', 'match_learned_intent', 'inspect_evolution_state', 'apply_ui_adaptation', 'renderEvolvePanel'],
    rpcs: ['evolve.learnIntent', 'evolve.matchIntent', 'evolve.recordFriction', 'evolve.inspect', 'evolve.applyAdaptation', 'evolve.exportDigest'],
    files: ['crates/obb-core/src/self_evolve.rs', 'crates/obb-core/src/rpc_evolve.rs', 'apps/web/src/self-evolve-ui.mjs', 'workers/obb-cloud/src/evolve.js'],
  },
  {
    id: 'proposals-and-guardrails',
    label: 'AI 提案收件箱、Savepoint dry_run 沙盒与老板 1 秒审批门禁',
    entrypoints: ['stage_ai_proposal', 'resolve_proposal', 'simulate_action_in_savepoint', 'openEditPopover', 'saveEditPopover'],
    rpcs: ['proposal.stage', 'proposal.list', 'proposal.resolve'],
    files: ['crates/obb-core/src/ai_proposals.rs', 'crates/obb-core/src/proposal_exec.rs', 'apps/web/src/ai-chat.mjs'],
  },
  {
    id: 'ledger-and-invariants',
    label: 'Cents(i64) 复式总账、拆税入账与借贷必平自检',
    entrypoints: ['post_journal_entry', 'verify_and_repair_book_invariants', 'evaluate_keypad_expression'],
    rpcs: ['ledger.postJournal', 'ledger.voidJournal', 'ledger.verifyInvariants', 'keypad.evaluate'],
    files: ['crates/obb-core/src/ledger_db.rs', 'crates/obb-core/src/ledger_invariants.rs', 'crates/obb-core/src/money.rs', 'apps/web/src/ledger-view.mjs'],
  },
  {
    id: 'duplicate-expenses',
    label: '疑似重复支出确定性分组、逐笔比对与一键冲销撤销',
    entrypoints: ['list_duplicate_expense_groups', 'merge_duplicate_group', 'duplicateProbeCard'],
    rpcs: ['ledger.inspectDuplicates', 'ledger.mergeDuplicates', 'ledger.dismissDuplicateGroup'],
    files: ['crates/obb-core/src/duplicate_expenses.rs', 'apps/web/src/duplicate-merge.mjs'],
  },
  {
    id: 'ai-gateway-and-mcp',
    label: '两级渐进工具路由、PII 脱敏网关与 Local/Remote MCP',
    entrypoints: ['available_tools', 'call_tool', 'selectCandidateTools', 'handleMcp', 'redact'],
    rpcs: ['tools.list', 'tools.call'],
    files: ['crates/obb-core/src/tools/mod.rs', 'crates/obb-core/src/tools/defs.rs', 'workers/obb-cloud/src/cloud.js', 'workers/obb-cloud/src/evolve.js', 'workers/obb-cloud/src/intent_router.js'],
  },
  {
    id: 'tax-and-payroll',
    label: '加美销售税、分档里程、法定工资扣缴与全球区域税包自生长',
    entrypoints: ['calculate_sales_tax', 'calc_mileage_deduction', 'calculate_payroll', 'validate_regional_pack'],
    rpcs: ['tax.salesTax', 'mileage.calculate', 'payroll.calculate', 'taxpack.validateRegional'],
    files: ['crates/obb-core/src/tax_engine.rs', 'crates/obb-core/src/payroll_engine.rs', 'crates/obb-core/src/regional_pack.rs'],
  },
  {
    id: 'oplog-and-drive',
    label: '多设备 HLC OpLog 幂等同步、整库快照与 Google Drive 小票直存',
    entrypoints: ['record_entity_mutation', 'apply_pulled_sync_batch', 'captureReceipt', 'uploadReceipt'],
    rpcs: ['sync.preparePush', 'sync.applyPull', 'sync.exportSnapshot', 'drive.recordFileId'],
    files: ['crates/obb-core/src/oplog_sync.rs', 'apps/web/src/cloud-sync.mjs', 'apps/web/src/receipt-capture.mjs'],
  },
];

export function printCapabilityIndex() {
  console.log('=== OpenBizBooks L0 能力寻址索引 (Progressive Code Addressing) ===');
  console.log('用法: npm run slice -- --feature <domain> | --tool <tool_name> | --rpc <rpc_name> | <symbol>');
  console.log('');
  for (const d of CAPABILITY_DOMAINS) {
    console.log(`[${d.id}] ${d.label}`);
    console.log(`  RPCs : ${d.rpcs.join(', ')}`);
    console.log(`  Syms : ${d.entrypoints.join(', ')}`);
  }
}

function findRpcWindow(rpcName, cache) {
  const rpcFiles = [...cache.keys()].filter((f) => /^crates\/obb-core\/src\/rpc.*\.rs$/.test(f));
  const needle = `"${rpcName}"`;
  const hits = [];
  for (const rel of rpcFiles) {
    const lines = cache.get(rel);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(needle)) {
        const end = Math.min(lines.length - 1, i + 28);
        hits.push({ rel, start: i + 1, end: end + 1, lines: lines.slice(i, end + 1) });
        i = end;
      }
    }
  }
  return hits;
}

function findStringRefs(str, cache) {
  const out = [];
  for (const [rel, lines] of cache.entries()) {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(str)) {
        out.push({ rel, line: i + 1, text: lines[i].trim() });
      }
    }
  }
  return out;
}

function findCapsuleJsonForTool(toolName) {
  const modRoot = path.join(ROOT, 'modules');
  if (!fs.existsSync(modRoot)) return [];
  const hits = [];
  for (const dir of fs.readdirSync(modRoot).sort()) {
    const tp = path.join(modRoot, dir, 'tools.json');
    if (!fs.existsSync(tp)) continue;
    const raw = fs.readFileSync(tp, 'utf8');
    if (raw.includes(`"${toolName}"`)) {
      hits.push({ rel: `modules/${dir}`, rawTools: raw.trim() });
    }
  }
  return hits;
}

export function runGraphSlice(mode, target, { codeFiles, refFiles, cache, sliceSymbol, printResult }) {
  if (mode === 'feature') {
    const q = target.toLowerCase();
    const dom = CAPABILITY_DOMAINS.find((d) =>
      d.id === q || d.id.includes(q) || d.label.toLowerCase().includes(q)
      || d.entrypoints.some((s) => s.toLowerCase() === q)
      || d.rpcs.some((r) => r.toLowerCase() === q));
    if (!dom) {
      console.error(`[slice --feature] 未找到匹配域 "${target}"。可用域: ${CAPABILITY_DOMAINS.map((d) => d.id).join(', ')}`);
      process.exit(1);
    }
    console.log(`=== FEATURE SLICE [${dom.id}] ${dom.label} ===`);
    console.log(`OWNING FILES: ${dom.files.join(' · ')}`);
    console.log(`RPCS        : ${dom.rpcs.join(', ')}`);
    console.log('');
    dom.entrypoints.forEach((sym, idx) => {
      const res = sliceSymbol(sym, codeFiles, refFiles, cache);
      if (res.defs.length || res.refs.length) {
        if (idx > 0) console.log('');
        printResult(sym, res, true);
      }
    });
    return;
  }

  if (mode === 'rpc') {
    const windows = findRpcWindow(target, cache);
    const refs = findStringRefs(target, cache);
    if (!windows.length && !refs.length) {
      console.error(`[slice --rpc] 未找到内核 RPC "${target}"`);
      process.exit(1);
    }
    console.log(`=== RPC SLICE ${target} ===`);
    for (const w of windows) {
      console.log(`--- HANDLER ${w.rel}:${w.start}-${w.end} ---`);
      w.lines.forEach((l, k) => console.log(`${String(w.start + k).padStart(4)}: ${l}`));
    }
    console.log(`--- CROSS-STACK CALLERS (${refs.length}) ---`);
    refs.slice(0, 30).forEach((r) => console.log(`  ${r.rel}:${r.line}: ${r.text}`));
    return;
  }

  if (mode === 'tool') {
    const caps = findCapsuleJsonForTool(target);
    const symRes = sliceSymbol(target, codeFiles, refFiles, cache);
    const refs = findStringRefs(target, cache);
    if (!caps.length && !symRes.defs.length && !refs.length) {
      console.error(`[slice --tool] 未找到语义工具 "${target}"`);
      process.exit(1);
    }
    console.log(`=== TOOL SLICE ${target} ===`);
    for (const c of caps) {
      console.log(`--- DECLARATIVE CAPSULE (${c.rel}/tools.json) ---`);
      console.log(c.rawTools);
    }
    if (symRes.defs.length) {
      printResult(target, symRes, false);
    } else if (caps.length) {
      const vmRes = sliceSymbol('call_declarative_capsule_tool', codeFiles, refFiles, cache);
      printResult('call_declarative_capsule_tool', vmRes, true);
    }
    console.log(`--- CROSS-STACK REFERENCES (${refs.length}) ---`);
    refs.slice(0, 30).forEach((r) => console.log(`  ${r.rel}:${r.line}: ${r.text}`));
  }
}
