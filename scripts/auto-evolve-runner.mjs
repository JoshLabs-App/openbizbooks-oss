#!/usr/bin/env node
// 用途：L4 代码级 AI 自升级无人值守调度器（拉取 D1 evolution_issues -> 隔离 worktree -> 白名单路径审计 -> 全量门禁 -> 无感热更上线 -> 结单闭环）。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const getFlag = (f, def = '') => {
  const i = argv.indexOf(f);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};

const DRY_RUN = hasFlag('--dry-run');
const AGENT_CMD = getFlag('--agent-cmd', process.env.OBB_EVOLVE_AGENT_CMD || '');
const MIN_HITS = Number(getFlag('--min-hits', '1')) || 1;
const SKIP_DEPLOY = hasFlag('--no-deploy');

// Physical security boundary: files outside these prefixes NEVER auto-ship without human PR approval.
const SAFE_AUTO_SHIP_PREFIXES = [
  'apps/web/src/',
  'apps/web/test/',
  'modules/',
  'fixtures/',
  'scripts/',
];
const SAFE_CLOUD_FILES = new Set([
  'workers/obb-cloud/src/cloud.js',
  'workers/obb-cloud/src/evolve.js',
  'workers/obb-cloud/src/ai_solver.js',
  'workers/obb-cloud/src/ai_provider.js',
  'workers/obb-cloud/src/ai_receipt.js',
  'workers/obb-cloud/src/ai_voice.js',
  'workers/obb-cloud/test/cloud.test.mjs',
]);

export function classifyChangedPaths(files) {
  const blocked = [];
  const allowed = [];
  for (const raw of files) {
    const f = String(raw || '').trim();
    if (!f) continue;
    const isSafe = SAFE_AUTO_SHIP_PREFIXES.some((p) => f.startsWith(p)) || SAFE_CLOUD_FILES.has(f);
    if (isSafe) allowed.push(f);
    else blocked.push(f);
  }
  return {
    allowed,
    blocked,
    canAutoShip: allowed.length > 0 && blocked.length === 0,
  };
}

function run(cmd, args, cwd = ROOT, timeout = 300_000) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  return {
    ok: res.status === 0,
    status: res.status ?? 1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

function pullOpenIssues() {
  const r = run('node', ['scripts/pull-open-issues.mjs', '--status', 'open', '--json']);
  if (!r.ok) throw new Error(`pull-open-issues failed: ${r.stderr || r.stdout}`);
  const parsed = JSON.parse(r.stdout);
  return Array.isArray(parsed.issues) ? parsed.issues : [];
}

function buildAgentPrompt(issue) {
  return [
    `[OpenBizBooks L4 自愈任务] 工单 ${issue.issue_hash} (hits=${issue.hit_count}, domain=${issue.target_domain})`,
    `用户脱敏诉求: ${issue.redacted_request}`,
    `触发探针: ${issue.active_probes_json || '[]'}`,
    `严格约束:`,
    `1. 仅修改安全白名单内的文件（apps/web/src/, apps/web/test/, modules/, fixtures/, workers/obb-cloud/src/{cloud,evolve,ai_*}.js）。`,
    `2. 严禁修改 crates/obb-core/、workers/obb-cloud/src/auth.js、workers/obb-cloud/schema.sql。`,
    `3. 严禁在前端引入硬编码颜色、幽灵 CSS 变量或工程黑话。`,
    `4. 修复后必须补充针对性自动化测试，确保 npm run test:ai 全绿。`,
  ].join('\n');
}

function currentBundleId(worktreeDir) {
  try {
    const m = JSON.parse(readFileSync(join(worktreeDir, 'apps/web/pack-manifest.json'), 'utf8'));
    return String(m.bundleId || '').slice(0, 64);
  } catch {
    return '';
  }
}

async function main() {
  const issues = pullOpenIssues().filter((it) => Number(it.hit_count || 0) >= MIN_HITS);
  if (!issues.length) {
    console.log('[auto-evolve] 0 eligible open issues — 线上零待自愈工单。');
    return;
  }

  const target = issues[0];
  console.log(`[auto-evolve] 选中高优工单: ${target.issue_hash} (hits=${target.hit_count}, policy=${target.risk_policy}, domain=${target.target_domain})`);
  console.log(`[auto-evolve] 脱敏诉求: ${target.redacted_request}`);

  if (DRY_RUN) {
    console.log('[auto-evolve] --dry-run 模式：跳过锁单、改码与部署。');
    console.log('[auto-evolve] 生成的 Agent Prompt:\n' + buildAgentPrompt(target));
    return;
  }

  if (target.risk_policy !== 'auto_ship') {
    console.log(`[auto-evolve] 工单 ${target.issue_hash} 属于高风险域 (${target.target_domain})，策略=pr_only，跳过无人值守自动上线。`);
    return;
  }

  if (!AGENT_CMD) {
    console.error('[auto-evolve] 未指定 --agent-cmd 或 OBB_EVOLVE_AGENT_CMD（例如: --agent-cmd "claude -p" 或 "codex exec"）。');
    process.exit(2);
  }

  // 1. Atomic claim to prevent concurrent duplicate fixes
  const claimed = run('node', ['scripts/pull-open-issues.mjs', '--claim', target.issue_hash, '--json']);
  if (!claimed.ok) throw new Error(`claim failed: ${claimed.stderr || claimed.stdout}`);

  const wtRoot = join(ROOT, '.evolve-worktrees');
  mkdirSync(wtRoot, { recursive: true });
  const branch = `auto-evolve/${target.issue_hash}-${Date.now().toString(36)}`;
  const wtDir = join(wtRoot, target.issue_hash);
  if (existsSync(wtDir)) rmSync(wtDir, { recursive: true, force: true });

  const addWt = run('git', ['worktree', 'add', '-b', branch, wtDir, 'HEAD']);
  if (!addWt.ok) {
    run('node', ['scripts/pull-open-issues.mjs', '--reopen', target.issue_hash, '--note', 'worktree 创建失败']);
    throw new Error(`git worktree add failed: ${addWt.stderr}`);
  }

  try {
    // 2. Execute external coding agent in isolated worktree
    const prompt = buildAgentPrompt(target);
    const agentRun = run('zsh', ['-c', AGENT_CMD], wtDir, 600_000);
    if (!agentRun.ok) {
      throw new Error(`agent exited ${agentRun.status}: ${(agentRun.stderr || agentRun.stdout).slice(-300)}`);
    }

    // 3. Enforce physical path whitelist gate
    const diff = run('git', ['status', '--porcelain'], wtDir);
    const changedFiles = diff.stdout
      .split('\n')
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
    const audit = classifyChangedPaths(changedFiles);
    if (!audit.canAutoShip) {
      throw new Error(`whitelist gate blocked: allowed=${audit.allowed.length}, blocked=${audit.blocked.join(',')}`);
    }

    // 4. Full deterministic verification gate
    const gate = run('npm', ['run', 'test:ai'], wtDir, 600_000);
    if (!gate.ok) {
      throw new Error(`test:ai gate failed: ${(gate.stderr || gate.stdout).slice(-300)}`);
    }

    // 5. Commit inside worktree & fast-forward/deploy
    run('git', ['add', '--', ...audit.allowed], wtDir);
    const commitMsg = `auto-evolve(${target.issue_hash}): ${target.redacted_request.slice(0, 60)}`;
    const ci = run('git', ['commit', '-m', commitMsg], wtDir);
    if (!ci.ok) throw new Error(`git commit failed: ${ci.stderr}`);

    let packId = currentBundleId(wtDir);
    if (!SKIP_DEPLOY) {
      const touchesCloud = audit.allowed.some((f) => f.startsWith('workers/obb-cloud/'));
      if (touchesCloud) {
        const depCloud = run('zsh', ['-c', 'zsh scripts/build-cloud.sh && WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy -c workers/obb-cloud/wrangler.toml'], wtDir, 180_000);
        if (!depCloud.ok) throw new Error(`cloud deploy failed: ${depCloud.stderr.slice(-240)}`);
      }
      const depSite = run('zsh', ['scripts/deploy-site.sh'], wtDir, 180_000);
      if (!depSite.ok) throw new Error(`site deploy failed: ${depSite.stderr.slice(-240)}`);
      packId = currentBundleId(wtDir) || packId;
    }

    // 6. Mark issue shipped so user devices pop "后台自愈已升级 ✓"
    run('node', [
      'scripts/pull-open-issues.mjs',
      '--resolve', target.issue_hash,
      '--pack', packId,
      '--note', `AI 自愈已修复并通过全量门禁热更上线 (${branch})`,
    ]);
    console.log(`[auto-evolve] PASS ✓ 工单 ${target.issue_hash} 已完成自愈并标记 shipped (pack=${packId || 'local'})。`);
  } catch (err) {
    console.error(`[auto-evolve] FAIL ✗ ${err.message}`);
    run('node', ['scripts/pull-open-issues.mjs', '--reopen', target.issue_hash, '--note', `自动门禁未通过已回退: ${err.message.slice(0, 160)}`]);
    process.exitCode = 1;
  } finally {
    run('git', ['worktree', 'remove', '--force', wtDir]);
    run('git', ['branch', '-D', branch]);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(`[auto-evolve] fatal: ${e.message}`);
    process.exit(1);
  });
}
