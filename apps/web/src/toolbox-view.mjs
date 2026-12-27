// 用途：【工具箱】JoshBox 五合一模块胶囊开关与安装、加拿大各省税率速查及全球区域税包自生长安装。

import { listSavedWheels } from './ai-wheels.mjs';
import { getDeclarativeCapsuleAction } from './capsule-views.mjs';
import { renderEvolvePanel } from './self-evolve-ui.mjs';
import { syncJoshMoneyModules } from './toolbox-invoicing-assets.mjs';
import { wb, CA_REGIONS, icons, $, esc, today, toast, rpc, tool, ownerDo, act, isLegacyJoshMoneyBook } from './wb-state.mjs';
import { MODULE_INFO, REGION_ZH, moduleInfo as baseModuleInfo, isTaxPack } from './toolbox.mjs';

const resolveModuleInfo = (id, name, summary, mod) =>
  MODULE_INFO[id] || getDeclarativeCapsuleAction(mod) || baseModuleInfo(id, name, summary || mod?.manifest?.summary || '');

let taxLookRegion = null;
let taxDraft = null;

export function resetTaxLookRegion() {
  taxLookRegion = null;
  taxDraft = null;
}

export function renderToolbox() {
  const customWheels = listSavedWheels(false);
  const cwTitle = $('wb-custom-wheels-title');
  const cwList = $('wb-custom-wheels');
  if (cwTitle && cwList) {
    cwTitle.hidden = !customWheels.length;
    cwList.innerHTML = customWheels.map((w) => `
      <div class="tb-card tb-module">
        <span class="tb-icon">${icons.render('sparkles', 22)}</span>
        <div class="tb-module-text">
          <div class="tb-module-name">${esc(w.title)}${Number(w.hitCount || 0) > 0 ? ` <span class="pill pill-subtle" style="font-size:var(--fs-2xs);">用过 ${Number(w.hitCount)} 次</span>` : ''}</div>
          <div class="tb-module-what">${esc(w.description || `快捷指令 /${w.slug}`)}</div>
        </div>
        <div class="tb-actions">
          <button class="btn btn-primary btn-sm" onclick="window.OBB.app.runSavedWheelBySlug(${esc(JSON.stringify(w.slug))})">打开</button>
          <button class="btn btn-ghost btn-sm" onclick="window.OBB.app.deleteSavedWheel(${esc(JSON.stringify(w.slug))})">移除</button>
        </div>
      </div>`).join('');
  }

  const installed = rpc('module.list', { bookId: wb.book, enabledOnly: false }).modules.filter((m) => !isTaxPack(m.moduleId));
  const ids = new Set(installed.map((m) => m.moduleId));
  const card = (m, id, actions, muted) => {
    const info = resolveModuleInfo(id, m.name, m.summary, m);
    return `
      <div class="tb-card tb-module ${muted ? 'is-off' : ''}">
        <span class="tb-icon">${icons.render(info.icon, 22)}</span>
        <div class="tb-module-text">
          <div class="tb-module-name">${esc(info.name || m.name)}${muted ? ' <span class="pill pill-subtle">已收起</span>' : ''}</div>
          <div class="tb-module-what">${esc(info.what)}</div>
        </div>
        <div class="tb-actions">${actions}</div>
      </div>`;
  };
  $('wb-active-capsules').innerHTML = installed.length
    ? installed.map((m) => {
      const info = resolveModuleInfo(m.moduleId, m.name, m.summary, m);
      const secondary = info.secondaryAction && (!info.secondaryAction.legacyOnly || isLegacyJoshMoneyBook())
        ? `<button class="btn btn-secondary btn-sm" onclick="${info.secondaryAction.action}">${esc(info.secondaryAction.label)}</button>`
        : '';
      const actions = m.enabled
        ? `${info.open ? `<button class="btn btn-primary btn-sm" onclick="${info.open}">${esc(info.openLabel)}</button>` : ''}
           ${secondary}
           <button class="btn btn-ghost btn-sm" onclick="window.OBB.app.toggleCapsule('${esc(m.moduleId)}', false)">收起</button>`
        : `<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.toggleCapsule('${esc(m.moduleId)}', true)">重新打开</button>`;
      return card(m, m.moduleId, actions, !m.enabled);
    }).join('')
    : '<div class="tb-empty">还没加功能。记支出、记收入、看报表一直都能用。</div>';

  const shelf = (wb.manifest.modules.installable || []).filter((m) => !ids.has(m.id) && !isTaxPack(m.id));
  $('wb-shelf-title').hidden = !shelf.length;
  $('wb-shelf-capsules').innerHTML = shelf.map((m) =>
    card(m, m.id, `<button class="btn btn-primary btn-sm" onclick="window.OBB.app.installCapsule('${esc(m.id)}')">${icons.render('download', 14)} 添加</button>`, false)).join('');

  renderTaxCard();
  renderEvolvePanel();
}

export function renderTaxCard(note = '') {
  const box = $('wb-tax-card');
  if (!box) return;
  const b = wb.manifest.book;
  if (b.country !== 'CA') {
    box.innerHTML = `
      <div class="tb-tax-main"><div class="tb-tax-label">${esc(b.country)}${b.region ? '-' + esc(b.region) : ''}</div>
        <div class="tb-tax-sub">该地区当前无官方内置税包（工资代扣与年终税表申报已自动保护禁用）。可让 AI 按当地税务局官方页面起草参考销售税率，核对来源链接并经你确认后再安装（仅供参考，不作为官方报税依据）。${wb.cloud?.signedIn ? '' : '需要先登录账号。'}</div></div>
      ${note ? `<pre class="tb-tax-draft">${esc(note)}</pre>` : ''}
      <button class="btn btn-primary btn-sm" onclick="window.OBB.app.activateTaxPack()">${taxDraft ? '确认安装这个税包' : '生成本地税包草案'}</button>`;
    return;
  }
  const region = taxLookRegion || b.region || 'ON';
  let r;
  try { r = rpc('tax.salesTax', { subtotal: 100, province: region }); } catch { r = { taxes: [], total: 100 }; }
  const pct = (x) => `${(x * 100).toFixed(3).replace(/\.?0+$/, '')}%`;
  const parts = (r.taxes || []).map((t) => `<div class="tb-tax-row"><span>${esc(t.type)} ${pct(t.rate)}</span><span class="num">$${Number(t.amount).toFixed(2)}</span></div>`).join('');
  const own = region === b.region;
  box.innerHTML = `
    <div class="tb-tax-main">
      <div class="tb-tax-label">${own ? '你的账本' : '查看'}：${esc(REGION_ZH[region] || region)}</div>
      <div class="tb-tax-sub">每卖 $100.00，要另收这些税（记账时自动拆出来）：</div>
    </div>
    <div class="tb-tax-table">${parts || '<div class="tb-tax-row"><span>不收销售税</span><span class="num">$0.00</span></div>'}
      <div class="tb-tax-row tb-tax-total"><span>客户共付</span><span class="num">$${Number(r.total).toFixed(2)}</span></div></div>
    <label class="tb-tax-look">看看别的省
      <select class="command-input-field" onchange="window.OBB.app.handleTaxPackChange(this.value)">
        ${CA_REGIONS.map((x) => `<option value="${x}" ${x === region ? 'selected' : ''}>${esc(REGION_ZH[x] || x)}${x === b.region ? '（我的）' : ''}</option>`).join('')}</select></label>
    ${own ? '' : '<div class="tb-tax-sub">只是查看。要改账本所在省份，到左上角「账本资料与报税设置」里改。</div>'}`;
}

export function handleTaxPackChange(value) {
  taxLookRegion = value;
  renderTaxCard();
}

export async function activateTaxPack(onNeedAuth) {
  if (wb.manifest.book.country === 'CA') { toast('加拿大各省税率已内置，不用安装。'); return; }
  if (taxDraft) {
    act(() => {
      wb.capsules = [...wb.capsules.filter((c) => JSON.parse(c.manifest).id !== taxDraft.validated.moduleId), taxDraft.capsule];
      ownerDo('propose_module_toggle', { module_id: taxDraft.validated.moduleId, operation: 'install', reasoning: '老板预览税包草案后安装' });
    }, `税包已安装：标准税率 ${(taxDraft.validated.standardRateBps / 100).toFixed(2)}%，之后记账按它拆税。`);
    taxDraft = null;
    renderTaxCard();
    return;
  }
  if (!wb.cloud?.signedIn) { onNeedAuth?.(); toast('请先登录账号。', 'error'); return; }
  const b = wb.manifest.book;
  renderTaxCard('正在起草并校验…（约 10–30 秒）');
  try {
    taxDraft = await wb.cloud.taxpackDraft(b.country, b.region || '');
    const v = taxDraft.validated;
    renderTaxCard([
      `标准税率 ${(v.standardRateBps / 100).toFixed(2)}%`,
      ...v.pack.salesTaxes.map((t) => `· ${t.name} ${(t.rateBps / 100).toFixed(2)}%`),
      '',
      '来源核对：',
      ...taxDraft.sourceChecks.map((c) => `${c.reachable ? '✓' : '✗'} ${c.url}`),
      ...(v.warnings.length ? ['', '注意：', ...v.warnings.map((w) => `! ${w}`)] : []),
    ].join('\n'));
    toast('草案已生成，核对无误后点「确认安装这个税包」。', 'ok');
  } catch (e) {
    taxDraft = null;
    renderTaxCard(`没生成出来：${e.message}`);
  }
}

export function ensureCapsuleInstalled(id) {
  if (!id) return false;
  const mods = rpc('module.list', { bookId: wb.book, enabledOnly: false }).modules || [];
  const cur = mods.find((m) => m.moduleId === id);
  if (cur?.enabled) return false;
  ownerDo('propose_module_toggle', { module_id: id, operation: cur ? 'enable' : 'install', reasoning: '按操作意图自动启用功能' });
  wb.manifest = tool('get_system_manifest', { as_of: today() });
  Promise.resolve().then(() => syncJoshMoneyModules(true));
  return true;
}

export function ensureToolCapsuleReady(toolName) {
  if ((wb.manifest?.tools || []).some((t) => t.name === toolName)) return false;
  for (const cap of wb.capsules || []) {
    try {
      const meta = JSON.parse(cap.manifest);
      const toolsPart = (cap.parts || []).find((p) => p.name === 'tools.json');
      const defs = toolsPart ? JSON.parse(toolsPart.raw) : [];
      if (defs.some((t) => t.name === toolName)) return ensureCapsuleInstalled(meta.id);
    } catch { /* skip malformed */ }
  }
  return false;
}

export function installCapsule(id) {
  const ok = act(() => ownerDo('propose_module_toggle', { module_id: id, operation: 'install' }), '已添加，相关功能已经出现。');
  if (ok) Promise.resolve().then(() => syncJoshMoneyModules(true));
}

export function toggleCapsule(id, enable) {
  const ok = act(() => ownerDo('propose_module_toggle', { module_id: id, operation: enable ? 'enable' : 'disable' }), enable ? '已重新打开。' : '已收起，已经记的账不受影响。');
  if (ok && enable) Promise.resolve().then(() => syncJoshMoneyModules(true));
}
