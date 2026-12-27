// 用途：通用五合一声明式胶囊视图插槽（ViewCardSchema/v1 分项金额渲染、工具箱动态按钮与沙盒实时试算录入弹窗）。

import { wb, $, esc, today, uid, fmt, toast, modal, closeModal, rpc, OWNER, act, switchTab, persist } from './wb-state.mjs';

const MODAL_ID = 'obb-capsule-modal';
let activeCapsuleModal = null;

function pillClass(role) {
  if (role === 'income_green') return 'pill-income';
  if (role === 'expense_red') return 'pill-expense';
  if (role === 'tax_blue') return 'pill-tax';
  return 'pill-subtle';
}

function resolveDocField(proposal, pathStr) {
  if (!pathStr) return null;
  if (pathStr === 'subtotalCents') return proposal.subtotalCents;
  if (pathStr === 'taxCents') return proposal.taxCents;
  if (pathStr === 'totalCents') return proposal.totalCents;
  const p = proposal.payload || {};
  if (pathStr.startsWith('payload.')) {
    const sub = pathStr.slice('payload.'.length);
    return p.payload?.[sub] ?? p[sub] ?? null;
  }
  return p[pathStr] ?? p.payload?.[pathStr] ?? null;
}

/** Returns dynamic toolbox button metadata for any declarative capsule (`capsule.propose_doc`). */
export function getDeclarativeCapsuleAction(mod) {
  const tools = Array.isArray(mod?.tools) ? mod.tools : [];
  const writeTool = tools.find((t) => t.handler === 'capsule.propose_doc');
  if (!writeTool) return null;
  const docSchemas = mod.manifest?.docSchema || {};
  const docType = writeTool.docType || Object.keys(docSchemas)[0] || '';
  const cardView = mod.views?.cards?.[docType] || {};
  return {
    icon: 'sparkles',
    what: mod.manifest?.summary || writeTool.description || '',
    open: `window.OBB.app.openCapsuleDocModal('${mod.moduleId}')`,
    openLabel: cardView.openLabel || '记一笔',
  };
}

/** Renders `ViewCardSchema/v1` line-item / computed-cents badges on pending proposal cards. */
export function renderProposalCapsuleBreakdown(proposal) {
  if (proposal?.actionKind !== 'upsert_module_doc') return '';
  const modId = proposal.payload?.moduleId;
  const docType = proposal.payload?.docType;
  if (!modId || !docType || modId === 'mod-invoicing' || modId === 'mod-mileage') return '';
  try {
    const mods = rpc('module.list', { bookId: wb.book, enabledOnly: false }).modules || [];
    const mod = mods.find((m) => m.moduleId === modId);
    const amounts = mod?.views?.cards?.[docType]?.amounts;
    if (!Array.isArray(amounts) || !amounts.length) return '';
    const badges = amounts
      .map((a) => {
        const val = resolveDocField(proposal, a.field);
        if (typeof val !== 'number') return '';
        return `<span class="pill ${pillClass(a.role)}">${esc(a.label)} ${fmt(val)}</span>`;
      })
      .filter(Boolean)
      .join('');
    return badges ? `<div class="proposal-meta-row" style="margin-top:6px;">${badges}</div>` : '';
  } catch {
    return '';
  }
}

export function closeCapsuleModal() {
  activeCapsuleModal = null;
  closeModal(MODAL_ID);
}

/** Opens an auto-generated form modal for any declarative capsule with live WASM `dry_run` preview. */
export function openCapsuleDocModal(moduleId) {
  const mods = rpc('module.list', { bookId: wb.book, enabledOnly: true }).modules || [];
  const mod = mods.find((m) => m.moduleId === moduleId);
  if (!mod) { toast('该模块尚未启用。', 'error'); return; }
  const writeTool = (mod.tools || []).find((t) => t.handler === 'capsule.propose_doc');
  const docSchemas = mod.manifest?.docSchema || {};
  const docType = writeTool?.docType || Object.keys(docSchemas)[0];
  const dtSpec = docSchemas[docType];
  if (!writeTool || !dtSpec) { toast('该胶囊未定义可录入单据结构。', 'error'); return; }

  const fields = Object.entries(dtSpec.fields || {});
  const viewAmounts = mod.views?.cards?.[docType]?.amounts || [];
  activeCapsuleModal = { moduleId, toolName: writeTool.name, docType, fields, viewAmounts };

  const inputsHtml = fields.map(([fname, fspec]) => {
    const label = fspec.label || fname;
    const req = fspec.required ? ' *' : '';
    const defVal = fspec.default != null ? String(fspec.default) : '';
    const placeholder = fspec.type === 'money' ? '0.00' : (fspec.type === 'bps' ? '1000 (=10%)' : '');
    const inputMode = (fspec.type === 'money' || fspec.type === 'bps' || fspec.type === 'integer') ? 'decimal' : 'text';
    return `
      <label class="mf-field"><span class="mf-label">${esc(label)}${req}</span>
        <input class="mf-input" id="cap-field-${esc(fname)}" inputmode="${inputMode}"
          value="${esc(defVal)}" placeholder="${esc(placeholder)}" oninput="window.OBB.app.previewCapsuleDoc()">
      </label>`;
  }).join('');

  const el = modal(MODAL_ID, `
    <div style="background:var(--bg-surface);border:1px solid var(--border-default);border-radius:var(--radius-lg);padding:var(--space-5);box-shadow:var(--shadow-popover);">
      <div class="mf-head">
        <div style="font-weight:700;font-size:var(--fs-lg);">${esc(mod.name)}</div>
        <button class="btn btn-secondary btn-xs" onclick="window.OBB.app.closeCapsuleModal()">关闭</button>
      </div>
      <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-bottom:10px;">${esc(mod.manifest?.summary || '')}</div>
      <div class="mf-form">
        ${inputsHtml}
        <label class="mf-field"><span class="mf-label">单据日期</span>
          <input class="mf-input" type="date" id="cap-field-__date" value="${esc(today())}" onchange="window.OBB.app.previewCapsuleDoc()">
        </label>
        <div class="mf-preview" id="cap-dryrun-preview" style="font-size:var(--fs-xs);color:var(--text-secondary);">
          填写必填金额后，系统会自动试算税额与分录明细…
        </div>
        <div class="mf-actions">
          <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeCapsuleModal()">取消</button>
          <button type="button" class="btn btn-approve btn-sm" onclick="window.OBB.app.submitCapsuleDoc()">生成确认卡片</button>
        </div>
      </div>
    </div>
  `);
}

function collectCapsuleFormArgs(dryRun) {
  if (!activeCapsuleModal) return null;
  const args = { idempotency_key: dryRun ? 'preview-dry-run' : uid(), dry_run: dryRun };
  const d = $('cap-field-__date')?.value;
  if (d) args.date = d;
  for (const [fname, fspec] of activeCapsuleModal.fields) {
    const raw = ($('cap-field-' + fname)?.value ?? '').trim();
    if (!raw) continue;
    if (fspec.type === 'bps' || fspec.type === 'integer') {
      const iv = parseInt(raw, 10);
      if (Number.isFinite(iv)) args[fname] = iv;
    } else {
      args[fname] = raw;
    }
  }
  return args;
}

export function previewCapsuleDoc() {
  const box = $('cap-dryrun-preview');
  if (!box || !activeCapsuleModal) return;
  try {
    const args = collectCapsuleFormArgs(true);
    const res = rpc('tools.call', {
      bookId: wb.book,
      name: activeCapsuleModal.toolName,
      arguments: args,
      callerOrigin: OWNER,
      capsules: wb.capsules,
      now: new Date().toISOString(),
      deviceId: 'web',
    });
    const c = res.card || {};
    const comp = res.details?.computed || {};
    const viewAmounts = activeCapsuleModal.viewAmounts || [];
    if (viewAmounts.length) {
      const rows = viewAmounts.map((a) => {
        const val = a.field === 'subtotalCents' ? c.subtotalCents
          : a.field === 'taxCents' ? c.taxCents
            : a.field === 'totalCents' ? c.totalCents
              : comp[String(a.field || '').replace(/^payload\./, '')];
        if (typeof val !== 'number') return '';
        return `<span class="pill ${pillClass(a.role)}">${esc(a.label)} ${fmt(val)}</span>`;
      }).filter(Boolean).join(' ');
      box.innerHTML = `<div style="display:flex;gap:var(--space-2);flex-wrap:wrap;align-items:center;">${rows}</div>`;
      return;
    }
    box.innerHTML = `
      <div style="display:flex;gap:var(--space-2);flex-wrap:wrap;align-items:center;">
        <span class="pill pill-income">净额 ${fmt(c.subtotalCents || 0)}</span>
        <span class="pill pill-tax">税额 ${fmt(c.taxCents || 0)}</span>
        <strong class="num" style="color:var(--text-primary);">合计 ${fmt(c.totalCents || 0)}</strong>
      </div>`;
  } catch (e) {
    box.textContent = `待补全：${e.message || '请填写必填字段'}`;
  }
}

export function submitCapsuleDoc() {
  if (!activeCapsuleModal) return;
  const toolName = activeCapsuleModal.toolName;
  const args = collectCapsuleFormArgs(false);
  const ok = act(() => {
    rpc('tools.call', {
      bookId: wb.book,
      name: toolName,
      arguments: args,
      callerOrigin: OWNER,
      capsules: wb.capsules,
      now: new Date().toISOString(),
      deviceId: 'web',
    });
    persist();
    return true;
  }, '已生成确认卡片，点确认后入账。');
  if (ok) {
    closeCapsuleModal();
    switchTab('colleague');
  }
}
