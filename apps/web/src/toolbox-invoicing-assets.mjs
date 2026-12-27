// 用途：【工具箱】固定资产折旧（CRA CCA / IRS Section 179）弹窗、JoshMoney 模块数据自动补齐与客户地图模块转发。

import {
  wb, $, esc, nowIso, today, fmt, toast, explain, modal,
  persist, rpc, tool, ownerDo, act,
} from './wb-state.mjs';

export {
  openClientsMapModal,
  setClientsMapFilter,
  filterClientsMap,
  geocodeMissingClientPins,
  mileageForClient,
} from './jm-map-ui.mjs';

// ------------------------------------------------------------------ JoshMoney module auto-upgrade & cloud backfill

let jmUpgradeBusy = false;
const jmFetchedBooks = new Set();

export async function syncJoshMoneyModules(silent = false) {
  if (!wb.k || !wb.book || jmUpgradeBusy) return null;
  jmUpgradeBusy = true;
  try {
    let rep = rpc('migrate.upgradeModules', { bookId: wb.book, dryRun: false, now: nowIso() });
    const isJmBook = String(wb.book).startsWith('jm-');
    const jmBookId = isJmBook ? String(wb.book).slice(3) : '';

    if (isJmBook && jmBookId && wb.cloud?.signedIn && (!silent || (!jmFetchedBooks.has(wb.book) && rep.totalImported === 0))) {
      try {
        const ex = await wb.cloud.jmExport(jmBookId);
        jmFetchedBooks.add(wb.book);
        if (ex?.source) {
          const cloudRep = rpc('migrate.upgradeModules', {
            bookId: wb.book,
            source: ex.source,
            dryRun: false,
            now: nowIso(),
          });
          rep = {
            ...cloudRep,
            totalImported: (rep.totalImported || 0) + (cloudRep.totalImported || 0),
            serviceItemsImported: (rep.serviceItemsImported || 0) + (cloudRep.serviceItemsImported || 0),
            contractsImported: (rep.contractsImported || 0) + (cloudRep.contractsImported || 0),
            employeesImported: (rep.employeesImported || 0) + (cloudRep.employeesImported || 0),
            payRunsImported: (rep.payRunsImported || 0) + (cloudRep.payRunsImported || 0),
            recurringImported: (rep.recurringImported || 0) + (cloudRep.recurringImported || 0),
            billsImported: (rep.billsImported || 0) + (cloudRep.billsImported || 0),
            remindersImported: (rep.remindersImported || 0) + (cloudRep.remindersImported || 0),
            fixedAssetsImported: (rep.fixedAssetsImported || 0) + (cloudRep.fixedAssetsImported || 0),
            contactsEnriched: (rep.contactsEnriched || 0) + (cloudRep.contactsEnriched || 0),
          };
        }
      } catch (err) {
        if (!silent) toast(`云端读取 JoshMoney 模块数据失败：${explain(err)}`, 'error');
      }
    }

    if ((rep.totalImported || 0) > 0 || (rep.contactsEnriched || 0) > 0) {
      persist();
      wb.onRenderAll();
      if (!silent) {
        const parts = [];
        if (rep.serviceItemsImported) parts.push(`常用项目 ${rep.serviceItemsImported}`);
        if (rep.contractsImported) parts.push(`合同报价 ${rep.contractsImported}`);
        if (rep.employeesImported) parts.push(`员工 ${rep.employeesImported}`);
        if (rep.payRunsImported) parts.push(`工资单 ${rep.payRunsImported}`);
        if (rep.recurringImported) parts.push(`固定收支 ${rep.recurringImported}`);
        if (rep.billsImported) parts.push(`账单 ${rep.billsImported}`);
        if (rep.remindersImported) parts.push(`提醒 ${rep.remindersImported}`);
        if (rep.fixedAssetsImported) parts.push(`固定资产 ${rep.fixedAssetsImported}`);
        if (rep.contactsEnriched) parts.push(`客户分类 ${rep.contactsEnriched}`);
        toast(`已从 JoshMoney 补齐：${parts.join('、')}。`, 'ok');
      }
    } else if (!silent) {
      toast(rep.skippedExisting > 0 ? 'JoshMoney 模块历史记录已经全部导入过了。' : '当前已启用模块没有更多待补齐的旧记录。', 'info');
    }
    return rep;
  } catch (e) {
    if (!silent) toast(explain(e), 'error');
    return null;
  } finally {
    jmUpgradeBusy = false;
  }
}

// ------------------------------------------------------------------ Module: Fixed Assets & Depreciation (mod-assets)

let assetsTab = 'list';
let assetPreviewTimer = null;

function assetVal(name) {
  return ($('obb-assets')?.querySelector(`[name="${name}"]`)?.value ?? '').trim();
}

function listFixedAssets() {
  try {
    return tool('query_ledger', { scope: 'documents', module_id: 'mod-assets', doc_type: 'fixed_asset', limit: 100 }).items || [];
  } catch { return []; }
}

export function openAssetsModal(tab) {
  const items = listFixedAssets();
  assetsTab = tab || (items.length ? 'list' : 'create');
  renderAssetsModal();
}

export function switchAssetsTab(tab) {
  assetsTab = tab;
  renderAssetsModal();
}

export function scheduleAssetPreview() {
  clearTimeout(assetPreviewTimer);
  assetPreviewTimer = setTimeout(previewAssetDepreciation, 180);
}

function previewAssetDepreciation() {
  const box = $('ast-preview');
  if (!box || assetsTab !== 'create') return;
  const cost = assetVal('cost').replace(/[$,\s]/g, '');
  if (!cost) {
    box.innerHTML = '<span class="mf-hint">输入资产购置原值后，系统会自动测算年度折旧与抵税额。</span>';
    return;
  }
  const method = assetVal('method') || ((wb.manifest?.book?.country || 'CA') === 'US' ? 'section179' : 'cca');
  const pdate = assetVal('purchase_date') || today();
  try {
    const r = tool('calculate_asset_depreciation', {
      cost,
      method,
      cca_class: assetVal('cca_class') || '8',
      purchase_year: Number(pdate.slice(0, 4)) || 2026,
      years: 5,
    });
    const rows = r.schedule?.schedule || [];
    box.innerHTML = `
      <div class="mf-preview-row"><span>首年可抵折旧 (${esc(r.method === 'cca' ? `CRA Class ${r.schedule?.ccaClass || ''}` : 'Section 179')})</span><strong class="num" style="color:var(--income-text);">${fmt(r.year1DeductionCents)}</strong></div>
      <div class="mf-preview-row mf-sub"><span>首年预计节税盾 (按 25% 边际税率估)</span><span class="num" style="color:var(--tax-text);">${fmt(r.year1TaxShieldCents)}</span></div>
      ${rows.length ? `<div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:6px;">5 年累计折旧 ${fmt(r.totalDeductedCents)} · 第 5 年末账面净值 (UCC) ${fmt(r.endingUccCents)}</div>` : ''}`;
  } catch (e) {
    box.innerHTML = `<span class="mf-error">${explain(e)}</span>`;
  }
}

export function submitFixedAsset() {
  const name = assetVal('name');
  const cost = assetVal('cost').replace(/[$,\s]/g, '');
  const purchaseDate = assetVal('purchase_date') || today();
  const method = assetVal('method') || ((wb.manifest?.book?.country || 'CA') === 'US' ? 'section179' : 'cca');
  const ccaClass = assetVal('cca_class') || '8';
  const memo = assetVal('memo');
  act(() => {
    ownerDo('propose_fixed_asset', {
      name,
      cost,
      purchase_date: purchaseDate,
      method,
      cca_class: ccaClass,
      post_acquisition: false,
      ...(memo ? { memo } : {}),
      reasoning: '老板在工具箱登记固定资产台账',
      source_ref: 'toolbox-assets',
    });
    assetsTab = 'list';
    renderAssetsModal();
  }, '固定资产已登记，年度折旧表已自动生成。');
}

function renderAssetsModal() {
  const items = listFixedAssets().filter((d) => d.status !== 'void');
  const activeItems = items.filter((d) => !d.payload?.disposalDate && d.status !== 'archived');
  const totalCostCents = activeItems.reduce((acc, d) => acc + Number(d.totalCents || 0), 0);
  const curYear = Number(today().slice(0, 4)) || 2026;
  const curYearDedCents = activeItems.reduce((acc, d) => {
    const rows = d.payload?.schedule?.schedule || [];
    const yrRow = rows.find((r) => Number(r.year) === curYear) || rows[0];
    return acc + Number(yrRow?.ccaDeductionCents || d.payload?.year1DeductionCents || 0);
  }, 0);

  const isUs = (wb.manifest?.book?.country || 'CA').toUpperCase() === 'US';
  const tabs = [
    { id: 'list', label: `资产台账 (${items.length})` },
    { id: 'create', label: '登记新资产 / 算折旧' },
  ];

  let bodyHtml = '';
  if (assetsTab === 'create') {
    bodyHtml = `
      <form class="mf-form" onsubmit="event.preventDefault(); window.OBB.app.submitFixedAsset();" oninput="window.OBB.app.scheduleAssetPreview()" onchange="window.OBB.app.scheduleAssetPreview()">
        <div class="mf-row">
          <label class="mf-field"><span class="mf-label">资产名称 *</span><input class="mf-input" name="name" placeholder="例如 工作车 / 切割机 / MacBook" required></label>
          <label class="mf-field"><span class="mf-label">购置日期 *</span><input class="mf-input" name="purchase_date" type="date" value="${esc(today())}" required></label>
        </div>
        <div class="mf-row">
          <label class="mf-field"><span class="mf-label">购置原值（不含可退税）*</span><input class="mf-input" name="cost" inputmode="decimal" placeholder="例如 11700.00" required></label>
          <label class="mf-field"><span class="mf-label">折旧税制</span>
            <select class="mf-input" name="method">
              <option value="cca" ${!isUs ? 'selected' : ''}>加拿大 CRA CCA</option>
              <option value="section179" ${isUs ? 'selected' : ''}>美国 IRS Section 179</option>
            </select></label>
        </div>
        <label class="mf-field"><span class="mf-label">CRA 折旧类别（加拿大适用）</span>
          <select class="mf-input" name="cca_class">
            <option value="10">Class 10 (30% · 机动车辆 / 货车)</option>
            <option value="8" selected>Class 8 (20% · 通用机器设备 / 家具)</option>
            <option value="50">Class 50 (55% · 电脑与硬件)</option>
            <option value="12">Class 12 (100% · 小型工具 &lt; $500)</option>
            <option value="10.1">Class 10.1 (30% · 乘用车上限封顶)</option>
          </select></label>
        <label class="mf-field"><span class="mf-label">备注</span><input class="mf-input" name="memo" placeholder="可不填（仅登记折旧台账，不重复扣银行余额）"></label>
        <div class="mf-preview" id="ast-preview"></div>
        <div class="mf-actions">
          <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-assets')">取消</button>
          <button type="submit" class="btn btn-approve btn-sm">保存资产台账</button>
        </div>
      </form>`;
  } else {
    bodyHtml = `
      <div class="tb-map-summary">
        <span>在用资产原值 <strong>${fmt(totalCostCents)}</strong></span>
        <span class="pill pill-tax">${curYear} 年可抵折旧 ${fmt(curYearDedCents)}</span>
      </div>
      <div class="tb-sublist" style="margin-top:var(--space-2);">
        ${items.length ? items.map((d) => {
          const p = d.payload || {};
          const sched = p.schedule?.schedule || [];
          const curRow = sched.find((r) => Number(r.year) === curYear) || sched[sched.length - 1];
          const clsLabel = p.depreciationMethod === 'section179' ? 'IRS Section 179' : `CRA Class ${p.ccaClass || '8'}`;
          return `<div class="tb-subcard">
            <div class="tb-subcard-main">
              <div class="tb-subcard-title">
                <span>${esc(p.name || d.docNumber)}</span>
                <span class="pill pill-subtle">${esc(clsLabel)}</span>
                ${p.disposalDate ? `<span class="pill pill-expense">已处置 ${esc(p.disposalDate)}</span>` : ''}
              </div>
              <div class="tb-subcard-meta">购入 ${esc(p.purchaseDate || d.docDate)} · 单号 ${esc(d.docNumber)}${curRow ? ` · ${curRow.year} 年折旧 ${fmt(curRow.ccaDeductionCents)} · 期末净值 ${fmt(curRow.endingUccCents)}` : ''}</div>
              ${sched.length ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
                ${sched.slice(0, 4).map((r) => `<span class="pill pill-subtle" style="font-size:var(--fs-2xs);">${r.year}: 抵 ${fmt(r.ccaDeductionCents)}</span>`).join('')}
              </div>` : ''}
            </div>
            <div class="tb-subcard-right">
              <strong class="num">${fmt(d.totalCents)}</strong>
              ${d.status === 'draft' ? `<button class="btn btn-approve btn-xs" onclick="window.OBB.app.issueModuleDoc('${esc(d.id)}', () => window.OBB.app.openAssetsModal('list'))">确认入册</button>` : ''}
            </div>
          </div>`;
        }).join('') : '<div class="ch-empty">还没有登记固定资产。切换到「登记新资产 / 算折旧」添加车辆或设备。</div>'}
      </div>`;
  }

  modal('obb-assets', `
    <div class="mf-head"><div style="font-weight:700;font-size:var(--fs-lg);">固定资产与折旧</div>
      <button class="btn btn-secondary btn-xs" onclick="window.OBB.app.closeModal('obb-assets')">关闭</button></div>
    <div class="mf-tabs" role="tablist">${tabs.map((t) => `<button role="tab" class="seg-btn ${t.id === assetsTab ? 'active' : ''}" onclick="window.OBB.app.switchAssetsTab('${t.id}')">${t.label}</button>`).join('')}</div>
    ${bodyHtml}`);
  if (assetsTab === 'create') previewAssetDepreciation();
}
