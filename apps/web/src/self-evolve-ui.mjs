// 用途：工作台自进化与可塑软件引擎（L1→L0 句式蒸馏同步匹配、痛觉摩擦采集、对话即造新胶囊与一键自适应改造/回滚）。

import { wb, icons, $, esc, uid, toast, explain, rpc, OWNER, ownerDo, act, switchTab, persist } from './wb-state.mjs';

let synthDraft = null;
let latestRfc = null;

/** Checks if the owner's message asks to grow/customize a new software module. */
export function isModuleSynthesisCommand(raw) {
  const s = String(raw || '').trim();
  return /^(?:帮我|请)?(?:定制|加一个|加个|做一个|做个|生成|新建).*(?:模块|功能|胶囊|工具|台账)/.test(s);
}

/** Zero-token L0 lookup against book-synced `jm_learned_intents` in SQLite. */
export function tryMatchSyncedIntent(raw) {
  try {
    const r = rpc('evolve.matchIntent', { bookId: wb.book, phrase: raw, now: new Date().toISOString() });
    return r?.matched || null;
  } catch {
    return null;
  }
}

/** Distills a cloud AI resolution into `jm_learned_intents` so future calls on any synced device cost 0 tokens. */
export function recordIntentDistillation(phrase, toolName, args) {
  try {
    rpc('evolve.learnIntent', {
      bookId: wb.book,
      phrase,
      toolName,
      args: args || {},
      deviceId: 'web',
      now: new Date().toISOString(),
    });
  } catch { /* non-blocking */ }
}

function sanitizeZeroPiiPattern(raw) {
  return String(raw || '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]')
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, '[PHONE]')
    .replace(/\$?\d[\d,]*(?:\.\d{1,2})?/g, '{N}')
    .trim()
    .slice(0, 160);
}

/** Records a zero-PII friction event (`proposal_override`, `proposal_rejected`, `l0_miss`, `capability_gap`). */
export function recordFriction(kind, targetKey = '', detail = {}) {
  try {
    rpc('evolve.recordFriction', {
      bookId: wb.book,
      kind,
      targetKey: String(targetKey || '').slice(0, 100),
      detail,
      now: new Date().toISOString(),
    });
  } catch { /* non-blocking */ }
}

const PENDING_HEAL_KEY = 'obb_pending_heal_hashes';
const HEALED_UPGRADES_KEY = 'obb_healed_upgrades';

function readJsonList(key) {
  try {
    const arr = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function writeJsonList(key, list) {
  try { localStorage.setItem(key, JSON.stringify(list.slice(0, 20))); } catch { /* private mode */ }
}

export function loadHealedUpgrades() {
  return readJsonList(HEALED_UPGRADES_KEY);
}

export function clearHealedUpgrade(issueHash) {
  const next = readJsonList(HEALED_UPGRADES_KEY).filter((x) => x.issueHash !== issueHash);
  writeJsonList(HEALED_UPGRADES_KEY, next);
}

export async function checkShippedIssueUpgrades() {
  const pending = readJsonList(PENDING_HEAL_KEY);
  if (!pending.length || !wb.cloud?.signedIn || navigator.onLine === false) return [];
  const res = await wb.cloud.checkIssueUpdates(pending.map((x) => x.issueHash));
  const shipped = Array.isArray(res?.shipped) ? res.shipped : [];
  if (!shipped.length) return [];

  const shippedMap = new Map(shipped.map((s) => [s.issueHash, s]));
  const remaining = [];
  const healed = readJsonList(HEALED_UPGRADES_KEY);
  let newlyAdded = 0;

  for (const p of pending) {
    const hit = shippedMap.get(p.issueHash);
    if (!hit) {
      remaining.push(p);
      continue;
    }
    if (!healed.some((h) => h.issueHash === p.issueHash)) {
      healed.unshift({
        issueHash: p.issueHash,
        redactedRequest: p.redactedRequest || hit.redactedRequest || '',
        resolutionNote: hit.resolutionNote || '后台 AI 已自愈升级该能力并随热更包自动下发。',
        resolvedPackId: hit.resolvedPackId || '',
        updatedAt: hit.updatedAt || new Date().toISOString(),
      });
      newlyAdded += 1;
    }
  }
  writeJsonList(PENDING_HEAL_KEY, remaining);
  writeJsonList(HEALED_UPGRADES_KEY, healed);
  if (newlyAdded > 0) {
    wb.onRenderAll?.();
    toast('后台自愈已升级 ✓：针对你之前反馈的问题已自动学会处理', 'ok');
  }
  return healed;
}

/**
 * Automatically reports an unresolved user pain point / software capability gap to `obb-cloud` D1 (`evolution_issues`)
 * with strict client-side PII & number redaction so background AI engineers receive actionable signals immediately.
 */
export function reportUnresolvedIssue(kind, rawText = '', extra = {}) {
  const safeSkeleton = sanitizeZeroPiiPattern(rawText);
  recordFriction(kind, safeSkeleton, extra);
  if (!safeSkeleton || !wb.cloud?.signedIn || !navigator.onLine) return;
  const activeProbes = (wb.manifest?.alerts || []).slice(0, 6).map((a) => String(a.probeId || ''));
  Promise.resolve(wb.cloud.reportSoftwareIssue({
    piiStripped: true,
    kind,
    redactedRequest: safeSkeleton,
    activeProbes,
    clientPackId: wb.packId || 'builtin',
    priorMode: extra.priorMode || '',
  })).then((res) => {
    if (res?.issueHash) {
      const cur = readJsonList(PENDING_HEAL_KEY).filter((x) => x.issueHash !== res.issueHash);
      cur.unshift({ issueHash: res.issueHash, redactedRequest: safeSkeleton, reportedAt: new Date().toISOString() });
      writeJsonList(PENDING_HEAL_KEY, cur);
    }
  }).catch(() => {});
}

/** Renders book-synced adaptive quick chips in the bottom suggestion bar. */
export function renderAdaptiveChipsHtml() {
  const chips = wb.manifest?.adaptations?.quickChips;
  if (!Array.isArray(chips) || !chips.length) return '';
  return chips.map((c) => `
    <span class="suggestion-chip" style="border-color:var(--brand-teal);" role="button" tabindex="0"
      onclick="window.OBB.app.askChip(${esc(JSON.stringify(c.command))})">
      ${icons.render('sparkles', 12)} ${esc(c.label)}
      <span title="移除快捷按钮" style="margin-left:var(--space-1);opacity:0.65;"
        onclick="event.stopPropagation(); window.OBB.app.removeAdaptiveChip(${esc(JSON.stringify(c.command))})">×</span>
    </span>`).join('');
}

export function applyEvolutionSuggestion(sugJson) {
  const sug = typeof sugJson === 'string' ? JSON.parse(sugJson) : sugJson;
  if (sug.kind === 'synthesize_capsule') {
    switchTab('toolbox');
    const inp = $('wb-synth-prompt');
    if (inp) { inp.value = sug.prompt || ''; inp.focus(); }
    synthesizeCapsuleFromInput(sug.prompt || '');
    return;
  }
  const patch = { ...(sug.patch || {}) };
  if (sug.frictionTarget) patch.resolveFrictionTarget = sug.frictionTarget;
  act(() => {
    rpc('evolve.applyAdaptation', { bookId: wb.book, patch, undo: false, deviceId: 'web', now: new Date().toISOString() });
    persist();
  }, '已按你的习惯自动改造工作台（随时可一键撤销）。');
}

export function undoLastAdaptation() {
  act(() => {
    rpc('evolve.applyAdaptation', { bookId: wb.book, patch: {}, undo: true, deviceId: 'web', now: new Date().toISOString() });
    persist();
  }, '已撤销上一次界面改造，恢复原状。');
}

export function removeAdaptiveChip(command) {
  act(() => {
    rpc('evolve.applyAdaptation', { bookId: wb.book, patch: { removeChipCommand: command }, undo: false, deviceId: 'web', now: new Date().toISOString() });
    persist();
  }, '已移除快捷按钮。');
}

export function deleteLearnedRule(id) {
  act(() => {
    rpc('evolve.deleteIntent', { bookId: wb.book, id, deviceId: 'web', now: new Date().toISOString() });
    persist();
  }, '已删除该句式记忆。');
}

/** Deterministic local blueprint synthesizer when offline or signed-out, verified by the exact same 6-gate WASM kernel. */
function buildOfflineBlueprint(prompt) {
  const p = String(prompt || '').trim();
  const isDeposit = /押金|定金|deposit/i.test(p);
  const slug = `custom-${Math.abs([...p].reduce((h, c) => ((h << 5) - h + c.charCodeAt(0)) | 0, 7)).toString(36).slice(0, 6)}`;
  const docType = isDeposit ? 'deposit_slip' : 'custom_order';
  const name = p.replace(/^(?:帮我|请)?(?:定制|加一个|加个|做一个|做个|生成|新建)/, '').trim().slice(0, 14) || '专属业务台账';

  const manifest = JSON.stringify({
    id: `mod-${slug}`,
    name,
    summary: `按「${p.slice(0, 36)}」生成的声明式五合一模块（离线沙盒已验算）`,
    kind: 'feature',
    version: '0.1.0',
    parts: ['schema.json', 'tools.json', 'probes.json', 'views.json'],
  });
  const schema = JSON.stringify({
    docTypes: {
      [docType]: {
        docPrefix: isDeposit ? 'DEP' : 'CUS',
        taxable: !isDeposit,
        colorRole: isDeposit ? 'neutral' : 'income_green',
        issueOnApprove: isDeposit,
        defaultTermsDays: 30,
        fields: {
          customerName: { type: 'string', required: true, label: isDeposit ? '对方 / 租客姓名' : '客户 / 项目方' },
          itemTitle: { type: 'string', required: true, label: '事项 / 标的说明' },
          amount: { type: 'money', required: true, label: isDeposit ? '押金金额' : '业务金额（不含税）' },
          memo: { type: 'string', label: '备注' },
        },
        formulas: {
          subtotal_cents: 'amount_cents',
          tax_cents: isDeposit ? '0' : 'tax(subtotal_cents)',
          total_cents: 'add(subtotal_cents, tax_cents)',
        },
      },
    },
    posting: {
      [`${docType}.issue`]: isDeposit
        ? {
          debit: [{ account: '1000', amount: 'total_cents', description: `${name}收款` }],
          credit: [{ account: '2100', amount: 'total_cents', description: `${name}待退挂账` }],
        }
        : {
          debit: [{ account: '1100', amount: 'total_cents', description: `${name}应收` }],
          credit: [
            { account: '4000', amount: 'subtotal_cents', description: `${name}收入` },
            { account: '2200', amount: 'tax_cents', description: `${name}销项税` },
          ],
        },
    },
  });
  const tools = JSON.stringify([{
    name: `propose_${slug.replace(/-/g, '_')}`,
    handler: 'capsule.propose_doc',
    docType,
    tier: 1,
    description: `${name}: ${p}`,
    inputSchema: { type: 'object', required: ['idempotency_key', 'customerName', 'itemTitle', 'amount'] },
  }]);
  const probes = JSON.stringify([{
    id: `probe_${slug.replace(/-/g, '_')}`,
    when: isDeposit ? 'open_balance' : 'open_past_due',
    severity: isDeposit ? 'info' : 'warning',
    title: isDeposit ? `${name}在押未退` : `${name}逾期未结`,
    summary: `来自你定制的「${name}」巡检提醒`,
  }]);
  const views = JSON.stringify({
    cards: {
      [docType]: {
        schema: 'ViewCardSchema/v1',
        openLabel: '记一笔',
        title: '{{docNumber}} · {{payload.customerName}}（{{payload.itemTitle}}）',
        amounts: [
          { label: '净额', field: 'subtotalCents', role: isDeposit ? 'neutral' : 'income_green' },
          ...(isDeposit ? [] : [{ label: '税额', field: 'taxCents', role: 'tax_blue' }]),
          { label: '合计', field: 'totalCents', role: isDeposit ? 'neutral' : 'income_green', emphasis: true },
        ],
      },
    },
  });
  const parts = [
    { name: 'schema.json', raw: schema },
    { name: 'tools.json', raw: tools },
    { name: 'probes.json', raw: probes },
    { name: 'views.json', raw: views },
  ];
  return rpc('capsule.validateAndDryRun', {
    manifest,
    parts,
    sampleArgs: { customerName: '示例客户', itemTitle: '首笔测试', amount: '1000.00' },
  });
}

export async function synthesizeCapsuleFromInput(overrideText) {
  const inp = $('wb-synth-prompt');
  const prompt = String(overrideText ?? inp?.value ?? '').trim();
  if (!prompt) { toast('请先用一句话描述你想要的新功能或台账。', 'error'); return; }

  const statusBox = $('wb-synth-preview');
  if (statusBox) statusBox.innerHTML = '<div style="font-size:var(--fs-xs);color:var(--text-secondary);">正在按你的描述准备新台账并核对账目规则…</div>';

  try {
    if (wb.cloud?.signedIn && navigator.onLine) {
      const r = await wb.cloud.synthesizeCapsule(prompt);
      synthDraft = r.synthesized;
    } else {
      synthDraft = buildOfflineBlueprint(prompt);
    }
    toast('新台账已准备好，确认即可启用。', 'ok');
    renderEvolvePanel();
  } catch (e) {
    synthDraft = null;
    if (statusBox) statusBox.innerHTML = `<div style="font-size:var(--fs-xs);color:var(--expense-text);">没能生成这个台账：${esc(explain(e))}</div>`;
  }
}

export function installSynthesizedCapsule() {
  if (!synthDraft?.capsule) return;
  const modId = synthDraft.moduleId;
  const modName = synthDraft.name;
  act(() => {
    wb.capsules = [
      ...wb.capsules.filter((c) => { try { return JSON.parse(c.manifest).id !== modId; } catch { return true; } }),
      synthDraft.capsule,
    ];
    if (wb.cloud) wb.cloud.capsules = wb.capsules;
    ownerDo('propose_module_toggle', {
      module_id: modId,
      operation: 'install',
      reasoning: `老板预览并启用定制模块「${modName}」`,
    });
    persist();
  }, `「${modName}」已启用，上方「我在用的」可以直接打开。`);
  synthDraft = null;
  renderEvolvePanel();
}

/** Auto-mounts or enables a stateful 5-in-1 capsule when an unsettled lifecycle event is detected in dialogue. */
export function autoMountStatefulCapsule({ existingCapsuleId = null, capsulePrompt = '押金与往来追踪台账', reasoning = '' } = {}) {
  const findCapTool = (cap) => {
    const toolsPart = (cap?.parts || []).find((p) => p.name === 'tools.json');
    if (!toolsPart) return null;
    try {
      const list = JSON.parse(toolsPart.raw);
      return list.find((t) => t.handler === 'capsule.propose_doc')?.name || list[0]?.name || null;
    } catch { return null; }
  };
  if (existingCapsuleId) {
    const existingCap = (wb.capsules || []).find((c) => { try { return JSON.parse(c.manifest).id === existingCapsuleId; } catch { return false; } });
    if (existingCap) {
      const meta = JSON.parse(existingCap.manifest);
      const installed = (rpc('module.list', { bookId: wb.book, enabledOnly: false }).modules || []).find((m) => m.moduleId === existingCapsuleId);
      if (!installed?.enabled) {
        ownerDo('propose_module_toggle', { module_id: existingCapsuleId, operation: 'install', reasoning: reasoning || `自动启用「${meta.name}」追踪未结状态` });
      }
      return { moduleId: existingCapsuleId, name: meta.name, toolName: findCapTool(existingCap) };
    }
  }
  const built = buildOfflineBlueprint(capsulePrompt);
  const modId = built.moduleId;
  wb.capsules = [
    ...(wb.capsules || []).filter((c) => { try { return JSON.parse(c.manifest).id !== modId; } catch { return true; } }),
    built.capsule,
  ];
  if (wb.cloud) wb.cloud.capsules = wb.capsules;
  ownerDo('propose_module_toggle', {
    module_id: modId,
    operation: 'install',
    reasoning: reasoning || `识别到跨期未结状态，自动装配「${built.name}」五合一胶囊`,
  });
  return { moduleId: modId, name: built.name, toolName: findCapTool(built.capsule) };
}

export async function generateEvolutionRfc() {
  try {
    const digest = rpc('evolve.exportDigest', { bookId: wb.book });
    if (wb.cloud?.signedIn && navigator.onLine) {
      await wb.cloud.pushEvolutionTelemetry(digest);
      const res = await wb.cloud.requestEvolutionRfc('');
      latestRfc = res.rfc;
    } else {
      const topGap = digest.capabilitySignals?.[0]?.target_key || '多科目混合拆单 (Split Entry)';
      latestRfc = {
        title: `架构自进化提案：${topGap}`,
        layer: 'declarative_capsule / kernel_slice',
        targetSlice: 'npm run slice -- --feature capsule-vm',
        rationale: `基于本机零隐私摩擦统计（已拦截/记录 ${digest.frictionCounts?.length || 0} 类信号），定位至精准代码切片，无需全仓盲改。`,
      };
    }
    renderEvolvePanel();
    toast('已生成精准切片进化提案。', 'ok');
  } catch (e) {
    toast(explain(e), 'error');
  }
}

export function renderEvolvePanel() {
  const box = $('wb-evolve-card');
  if (!box) return;
  let state = { learnedIntents: [], savedAiCalls: 0, suggestions: [], adaptations: { history: [] } };
  try { state = rpc('evolve.inspect', { bookId: wb.book }); } catch { /* empty book */ }

  const isDev = (() => { try { return typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1'); } catch { return false; } })();
  const hasHistory = Array.isArray(state.adaptations?.history) && state.adaptations.history.length > 0;
  const gatesHtml = synthDraft
    ? `<div style="margin-top:10px;padding:var(--space-3);border-radius:var(--radius-md);background:var(--bg-subtle);border:1px solid var(--border-default);">
        <div style="font-weight:700;font-size:var(--fs-md);">${esc(synthDraft.name)} <span class="pill pill-income">账目规则已核对 ✓</span></div>
        <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin:var(--space-1) 0 var(--space-2);">${esc((synthDraft.summary || '').replace(/生成的声明式五合一模块（离线沙盒已验算）/, '专属台账'))}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;font-size:var(--fs-2xs);">
          <span class="pill pill-subtle">示例单号 ${esc(synthDraft.samplePreview?.docNumber || '')}</span>
          <span class="pill pill-income">借贷自动配平 ✓</span>
          <span class="pill pill-tax">开出后防误改 ✓</span>
          <span class="pill pill-subtle">收起不丢历史账 ✓</span>
        </div>
        <button class="btn btn-approve btn-sm" onclick="window.OBB.app.installSynthesizedCapsule()">确认启用这个新台账</button>
      </div>`
    : '';

  const sugsHtml = (state.suggestions || []).slice(0, 3).map((s) => `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:var(--space-2);padding:var(--space-2) 0;border-top:1px solid var(--border-subtle);">
      <div style="min-width:0;">
        <div style="font-size:var(--fs-sm);font-weight:600;">${esc(s.title)}</div>
        <div style="font-size:var(--fs-xs);color:var(--text-secondary);">${esc(s.reason)}</div>
      </div>
      <button class="btn btn-secondary btn-xs" onclick="window.OBB.app.applyEvolutionSuggestion(${esc(JSON.stringify(JSON.stringify(s)))})">加上</button>
    </div>`).join('');

  const intentsHtml = (state.learnedIntents || []).slice(0, 4).map((li) => `
    <div style="display:flex;justify-content:space-between;align-items:center;font-size:var(--fs-xs);padding:var(--space-1) 0;">
      <span>「${esc(li.patternKey)}」 <span class="pill pill-subtle">用过 ${li.hitCount} 次</span></span>
      <button class="btn btn-ghost btn-xs" onclick="window.OBB.app.deleteLearnedRule(${esc(JSON.stringify(li.id))})">忘掉</button>
    </div>`).join('');

  const rfcHtml = latestRfc && isDev
    ? `<div style="margin-top:var(--space-2);padding:10px;border-radius:var(--radius-sm);background:var(--bg-subtle);font-size:var(--fs-xs);">
        <div style="font-weight:700;">${esc(latestRfc.title)}</div>
        <div style="color:var(--text-secondary);margin:var(--space-1) 0;">${esc(latestRfc.rationale || '')}</div>
        <div>精准源码寻址：<code>${esc(latestRfc.targetSlice || '')}</code></div>
      </div>`
    : '';

  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:var(--space-2);flex-wrap:wrap;">
      <div>
        <div class="tb-module-name">${icons.render('sparkles', 16)} 一句话添置新台账</div>
        <div class="tb-module-what">需要管理押金、工单、次卡或行业特殊单据？说清楚你要记什么，Bibi 直接帮你建好。</div>
      </div>
      ${hasHistory ? `<button class="btn btn-ghost btn-xs" onclick="window.OBB.app.undoLastAdaptation()">撤销上次调整</button>` : ''}
    </div>
    <div style="display:flex;gap:var(--space-2);margin-top:var(--space-3);flex-wrap:wrap;align-items:center;">
      <input class="mf-input" style="flex:1;min-width:220px;" id="wb-synth-prompt"
        placeholder="例：租客押金与退押台账 / 二手车单车整备单">
      <button class="btn btn-primary btn-sm" onclick="window.OBB.app.synthesizeCapsuleFromInput()">生成预览</button>
      ${isDev ? `<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.generateEvolutionRfc()">开发者：进化提案</button>` : ''}
    </div>
    <div id="wb-synth-preview">${gatesHtml}</div>
    ${sugsHtml ? `<div style="margin-top:10px;">${sugsHtml}</div>` : ''}
    ${intentsHtml ? `<details style="margin-top:10px;font-size:var(--fs-xs);"><summary style="cursor:pointer;color:var(--text-secondary);">我记住的常用说法（${state.learnedIntents.length} 条）</summary><div style="margin-top:6px;">${intentsHtml}</div></details>` : ''}
    ${rfcHtml}
  `;
}
