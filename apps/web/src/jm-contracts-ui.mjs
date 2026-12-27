// 用途：客户合同与报价单工作台（项目工作范围/条款模板/定金比例/甲乙双方签字打印 PDF/一键转定金或全额发票 + T5018/1099 分包合同工台账）。

import { TaxRatePrefs, fmtPct, normPct } from './jm-catalog-prefs.mjs';
import { maskTaxId } from './jm-doc-export.mjs';
import { renderContractPrintHtml, renderYearEndTaxHtml, openStandalonePrintWindow } from './jm-print-docs.mjs';
import { syncJoshMoneyModules } from './toolbox-invoicing-assets.mjs';
import { wb, $, esc, today, utcDateStr, uid, fmt, centsToArg, isCapsuleEnabled, isLegacyJoshMoneyBook, toast, explain, modal, closeModal, persist, rpc, tool, ownerDo, act } from './wb-state.mjs';

const CLAUSE_TEMPLATES = {
  reno: '1. 签约当日支付合同总额 30% 作为开工材料定金；\n2. 隐蔽工程验收合格支付进度款，整体完工验收当日结清余款；\n3. 人工施工质保 1 年，超出本合同清单的新增项目须双方确认增项单后施工。',
  service: '1. 本合同签订后 3 个工作日内支付首付款，交付验收后 14 日内结清尾款；\n2. 报价包含清单所列交付物与 2 次免费细节修改；\n3. 双方对商业资料互负保密义务。',
  quote: '1. 本报价单自签发之日起 30 日内有效；\n2. 客户签字确认或支付定金后即转为正式生效订单；\n3. 支持银行转账或 Interac e-Transfer 付款。',
};

let tab = 'contracts'; // 'contracts' | 'subcontractors'
let view = 'list'; // 'list' | 'editor' | 'detail'
let activeId = null;
let subYear = Number(today().slice(0, 4));
let form = null;
let previewCache = '';

function isContractsReady() {
  return isCapsuleEnabled('mod-contracts') || Boolean(wb.manifest?.tools?.some((t) => t.name === 'propose_contract'));
}

function bookMeta() {
  try { return rpc('book.get', { bookId: wb.book }); } catch { return { id: wb.book, name: 'OpenBizBooks', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true }; }
}

function listContracts() {
  try { return tool('query_ledger', { scope: 'documents', doc_type: 'contract', limit: 200 }).items || []; } catch { return []; }
}

function listClients() {
  try { return rpc('contact.list', { bookId: wb.book }).contacts || []; } catch { return []; }
}

function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return utcDateStr(d);
}

function initContractForm(existing = null, preset = {}) {
  const bk = bookMeta();
  const defPct = TaxRatePrefs.initialPct(bk);
  if (existing) {
    const p = existing.payload || {};
    form = {
      contractId: existing.id,
      customer: p.customerName || '',
      customerPhone: p.customerPhone || '',
      customerEmail: p.customerEmail || '',
      customerAddress: p.customerAddress || '',
      title: p.title || '',
      date: existing.docDate || today(),
      validUntil: existing.dueDate || addDays(existing.docDate || today(), 30),
      pricesIncludeTax: Boolean(p.pricesIncludeTax),
      documentLocale: p.documentLocale || 'zh',
      depositBps: Number(p.depositBps || 0),
      depositCents: Number(p.depositBps || 0) === 0 ? Number(p.depositCents || 0) : 0,
      holdbackBps: Number(p.holdbackBps || 0),
      scopeOfWork: p.scopeOfWork || '',
      terms: p.terms || CLAUSE_TEMPLATES.quote,
      lines: (Array.isArray(p.lines) && p.lines.length ? p.lines : [{ description: '', quantity: 1, unitPriceCents: 0, taxRate: defPct / 100 }]).map((l) => ({
        description: l.description || '',
        quantity: String(l.quantity ?? 1),
        unitPrice: centsToArg(l.unitPriceCents ?? 0),
        taxPct: l.taxRate !== undefined ? normPct(Number(l.taxRate) * 100) : defPct,
        lineNote: l.lineNote || '',
      })),
    };
    return;
  }
  form = {
    contractId: '',
    customer: preset.customer || '',
    customerPhone: '',
    customerEmail: '',
    customerAddress: '',
    title: preset.title || '',
    date: today(),
    validUntil: addDays(today(), 30),
    pricesIncludeTax: false,
    documentLocale: 'zh',
    depositBps: 3000,
    depositCents: 0,
    holdbackBps: 0,
    scopeOfWork: '',
    terms: CLAUSE_TEMPLATES.reno,
    lines: [{ description: '', quantity: '1', unitPrice: '', taxPct: defPct, lineNote: '' }],
  };
}

function syncFormDom() {
  const root = $('obb-jm-contracts');
  if (!root || !form || view !== 'editor') return;
  const g = (n) => root.querySelector(`[name="${n}"]`);
  for (const k of ['customer', 'customerPhone', 'customerEmail', 'customerAddress', 'title', 'date', 'validUntil', 'documentLocale', 'scopeOfWork', 'terms']) {
    if (g(k)) form[k] = g(k).value;
  }
  if (g('depositBps')) form.depositBps = Number(g('depositBps').value || 0);
  if (g('holdbackBps')) form.holdbackBps = Number(g('holdbackBps').value || 0);
  const rows = [...root.querySelectorAll('.jm-ctr-line')];
  if (rows.length) {
    form.lines = rows.map((r) => ({
      description: r.querySelector('[name="ldesc"]')?.value ?? '',
      quantity: r.querySelector('[name="lqty"]')?.value ?? '1',
      unitPrice: r.querySelector('[name="lprice"]')?.value ?? '',
      taxPct: normPct(r.querySelector('[name="ltax"]')?.value ?? 0),
      lineNote: r.querySelector('[name="lnote"]')?.value ?? '',
    }));
  }
}

function buildContractArgs() {
  const clean = (s) => String(s ?? '').replace(/[$,\s]/g, '').trim();
  const lines = form.lines.map((l) => ({
    description: l.description.trim() || '合同项目',
    quantity: clean(l.quantity) || '1',
    unit_price: clean(l.unitPrice),
    tax_rate: normPct(l.taxPct) / 100,
    line_note: l.lineNote.trim(),
  })).filter((l) => l.unit_price && Number(l.unit_price) > 0);
  const a = {
    customer: form.customer.trim(),
    customer_phone: form.customerPhone.trim(),
    customer_email: form.customerEmail.trim(),
    customer_address: form.customerAddress.trim(),
    title: form.title.trim() || `${form.customer.trim() || '客户'} 服务合同与报价`,
    date: form.date || today(),
    valid_until: form.validUntil || undefined,
    prices_include_tax: form.pricesIncludeTax,
    document_locale: form.documentLocale || 'zh',
    deposit_bps: Number(form.depositBps || 0),
    holdback_bps: Number(form.holdbackBps || 0),
    scope_of_work: form.scopeOfWork.trim(),
    terms: form.terms.trim(),
    lines,
  };
  if (Number(form.depositBps || 0) === 0 && Number(form.depositCents || 0) > 0) {
    a.deposit_cents = Number(form.depositCents);
  }
  if (form.contractId) a.contract_id = form.contractId;
  return a;
}

function renderContractDryRun() {
  const box = $('jm-ctr-dryrun');
  if (!box || !form) return;
  const args = buildContractArgs();
  if (!args.customer || !args.lines.length) {
    box.innerHTML = '<span class="mf-hint">填写客户与报价项目后，系统自动算出合同税前小计、销售税与签约应付定金。</span>';
    return;
  }
  try {
    const r = tool('propose_contract', { ...args, idempotency_key: uid(), dry_run: true });
    const c = r.card || {};
    const depCents = Math.round((Number(c.totalCents || 0) * Number(form.depositBps || 0)) / 10000);
    box.innerHTML = `
      <div class="mf-preview-row"><span>税前小计</span><span class="num">${fmt(c.subtotalCents)}</span></div>
      <div class="mf-preview-row mf-sub"><span>销售税</span><span class="num" style="color:var(--tax-text);">${fmt(c.taxCents)}</span></div>
      <div class="mf-preview-row"><strong>合同含税总额</strong><strong class="num" style="color:var(--income-text);font-size:var(--fs-lg);">${fmt(c.totalCents)}</strong></div>
      ${depCents > 0 ? `<div class="mf-preview-row mf-sub"><span>其中签约首付定金 (${(form.depositBps / 100).toFixed(0)}%)</span><span class="num">${fmt(depCents)}</span></div>` : ''}`;
  } catch (e) {
    box.innerHTML = `<span class="mf-error">${explain(e)}</span>`;
  }
}

function renderContractsList() {
  const all = listContracts();
  let totalVal = 0, draftVal = 0, signedVal = 0;
  for (const d of all) {
    if (d.status === 'void') continue;
    totalVal += Number(d.totalCents || 0);
    if (d.status === 'draft') draftVal += Number(d.totalCents || 0);
    else signedVal += Number(d.totalCents || 0);
  }
  return `
    <div class="jm-kpi-grid3">
      <div class="jm-kpi-card"><div class="jm-kpi-k">合同报价总额 (${all.length})</div><div class="jm-kpi-v num">${fmt(totalVal)}</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">待签报价草稿</div><div class="jm-kpi-v num">${fmt(draftVal)}</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">已签约锁定</div><div class="jm-kpi-v num" style="color:var(--income-text);">${fmt(signedVal)}</div></div>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin:10px 0;">
      <span class="mf-hint">报价单谈妥签字后，点一下即可生成定金发票或全额发票，不用二次重敲明细</span>
      <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.jmCtrOpenCreate()">+ 新建合同 / 报价单</button>
    </div>
    <div class="jm-list-stack">
      ${all.length ? all.map((d) => `
        <div class="tx-item-row" onclick="window.OBB.app.jmCtrOpenDetail('${esc(d.id)}')">
          <div style="flex:1;"><div style="display:flex;align-items:center;gap:var(--space-2);">
            <span class="mono" style="font-weight:700;">${esc(d.docNumber)}</span>
            <span style="font-weight:600;">${esc(d.payload?.title || d.payload?.customerName || d.summary)}</span>
            <span class="pill ${d.status !== 'draft' ? 'pill-income' : 'pill-subtle'}">${d.status === 'draft' ? '待签报价' : '已签约锁定'}</span>
          </div>
          <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:2px;">客户：${esc(d.payload?.customerName || '')} · 日期 ${esc(d.docDate)}${d.dueDate ? ` · 有效期/完工 ${esc(d.dueDate)}` : ''}</div></div>
          <div class="num" style="font-weight:700;color:var(--income-text);">${fmt(d.totalCents)}</div>
        </div>`).join('') : '<div class="ch-empty">还没有合同或报价单。点击右上角「+ 新建合同 / 报价单」，即可生成带甲乙签字栏的正式合同。</div>'}
    </div>`;
}

function renderContractEditor() {
  const bk = bookMeta();
  const presets = TaxRatePrefs.presets(bk);
  const clients = listClients().filter((c) => c.role === 'customer' || !c.role);
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmCtrBackList()">← 返回合同列表</button>
      <span style="font-weight:700;">${form.contractId ? '编辑合同/报价草稿' : '新建正式合同 / 报价单'}</span>
    </div>
    <div class="mf-row">
      <label class="mf-field"><span class="mf-label">委托客户 (甲方) *</span>
        <input class="mf-input" name="customer" list="jm-ctr-clients" placeholder="例如 Maple Kitchens" value="${esc(form.customer)}">
        <datalist id="jm-ctr-clients">${clients.map((c) => `<option value="${esc(c.name)}"></option>`).join('')}</datalist>
      </label>
      <label class="mf-field"><span class="mf-label">合同 / 项目名称 *</span>
        <input class="mf-input" name="title" placeholder="例如 主卫与厨房整体翻新工程合同" value="${esc(form.title)}">
      </label>
    </div>
    <div class="mf-row">
      <label class="mf-field"><span class="mf-label">签订/报价日期</span><input class="mf-input" type="date" name="date" value="${esc(form.date)}"></label>
      <label class="mf-field"><span class="mf-label">报价有效期 / 预计完工日</span><input class="mf-input" type="date" name="validUntil" value="${esc(form.validUntil)}"></label>
    </div>
    <div class="mf-row">
      <label class="mf-field"><span class="mf-label">签约首付定金比例</span>
        <select class="mf-input" name="depositBps">
          ${[[0, '不设首付定金 (0%)'], [2000, '20% 定金'], [3000, '30% 定金（推荐）'], [5000, '50% 定金']].map(([v, l]) => `<option value="${v}" ${form.depositBps === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </label>
      <label class="mf-field"><span class="mf-label">质保尾款比例 / 合同语言</span>
        <div style="display:flex;gap:6px;">
          <select class="mf-input" name="holdbackBps">
            ${[[0, '无质保扣留 (0%)'], [500, '5% 质保尾款'], [1000, '10% 法定 Holdback']].map(([v, l]) => `<option value="${v}" ${form.holdbackBps === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <select class="mf-input" name="documentLocale">
            <option value="zh" ${form.documentLocale === 'zh' ? 'selected' : ''}>中文</option>
            <option value="en" ${form.documentLocale === 'en' ? 'selected' : ''}>English</option>
          </select>
        </div>
      </label>
    </div>

    <label class="mf-field"><span class="mf-label">工程 / 服务工作范围说明 (Scope of Work)</span>
      <textarea class="mf-input" rows="2" name="scopeOfWork" placeholder="例如：拆除旧橱柜及垃圾清运、水电点位改造、定制实木橱柜及石英石台面安装…">${esc(form.scopeOfWork)}</textarea>
    </label>

    <div style="display:flex;justify-content:space-between;align-items:center;margin:var(--space-2) 0 6px;">
      <span class="mf-label">报价项目清单 *</span>
      <div class="jm-seg-mini">
        <button type="button" class="${!form.pricesIncludeTax ? 'active' : ''}" onclick="window.OBB.app.jmCtrSetIncTax(false)">单价不含税</button>
        <button type="button" class="${form.pricesIncludeTax ? 'active' : ''}" onclick="window.OBB.app.jmCtrSetIncTax(true)">单价含税</button>
      </div>
    </div>
    <div class="jm-lines-box">
      ${form.lines.map((l, idx) => {
        const rateOpts = [...new Set([...presets, l.taxPct])];
        return `
          <div class="jm-ctr-line jm-doc-line">
            <div class="jm-doc-line-top">
              <input class="mf-input" style="flex:2;min-width:150px;" name="ldesc" placeholder="项目/阶段说明" value="${esc(l.description)}">
              <input class="mf-input" style="width:72px;" name="lqty" inputmode="decimal" value="${esc(l.quantity)}">
              <input class="mf-input" style="width:108px;" name="lprice" inputmode="decimal" placeholder="单价" value="${esc(l.unitPrice)}">
              <select class="mf-input" style="width:106px;" name="ltax">
                ${rateOpts.map((p) => `<option value="${p}" ${normPct(p) === normPct(l.taxPct) ? 'selected' : ''}>${p === 0 ? '免税 0%' : fmtPct(p)}</option>`).join('')}
              </select>
              ${form.lines.length > 1 ? `<button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.jmCtrRemoveLine(${idx})">✕</button>` : ''}
            </div>
            <input class="mf-input" style="margin-top:5px;font-size:var(--fs-xs);" name="lnote" placeholder="规格材质补充说明（选填）" value="${esc(l.lineNote)}">
          </div>`;
      }).join('')}
    </div>
    <button type="button" class="btn btn-secondary btn-xs" style="margin-top:6px;" onclick="window.OBB.app.jmCtrAddLine()">+ 再加一项</button>

    <div class="mf-preview" id="jm-ctr-dryrun" style="margin-top:10px;"></div>

    <div style="margin-top:var(--space-2);">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:var(--space-1);">
        <span class="mf-label">合同付款与质保条款</span>
        <div class="jm-chip-strip">
          <button type="button" class="jm-chip" onclick="window.OBB.app.jmCtrUseClause('reno')">施工工程模板</button>
          <button type="button" class="jm-chip" onclick="window.OBB.app.jmCtrUseClause('service')">咨询设计模板</button>
          <button type="button" class="jm-chip" onclick="window.OBB.app.jmCtrUseClause('quote')">通用报价模板</button>
        </div>
      </div>
      <textarea class="mf-input" rows="3" name="terms">${esc(form.terms)}</textarea>
    </div>

    <div class="mf-actions" style="margin-top:var(--space-3);">
      <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.jmCtrSubmit(false)">保存报价草稿</button>
      <button type="button" class="btn btn-approve btn-sm" onclick="window.OBB.app.jmCtrSubmit(true)">保存并标记已签约锁定</button>
    </div>`;
}

function renderContractDetail() {
  let det;
  try { det = tool('get_document_detail', { id: activeId }); } catch { view = 'list'; return renderContractsList(); }
  const doc = det.document;
  if (!doc) { view = 'list'; return renderContractsList(); }
  const p = doc.payload || {};
  const isDraft = doc.status === 'draft' && !doc.lockedReason;
  const depBps = Number(p.depositBps || 0);
  const depCents = Number(p.depositCents || 0);
  const hasDeposit = depBps > 0 || depCents > 0;
  const depBadge = depBps > 0 ? `${(depBps / 100).toFixed(0)}%` : fmt(depCents);
  const linkedInvs = (tool('query_ledger', { scope: 'documents', doc_type: 'invoice', limit: 100 }).items || [])
    .filter((x) => x.payload?.contractId === doc.id);
  const linkedCosts = (tool('query_ledger', { scope: 'transactions', contract_id: doc.id, limit: 100 }).items || [])
    .filter((t) => t.status === 'posted');
  const billedSum = linkedInvs.reduce((s, x) => s + Number(x.totalCents || 0), 0);
  const costSum = linkedCosts.reduce((s, t) => s + Math.max(0, Number(t.totalCents || 0) - Number(t.taxCents || 0)), 0);
  previewCache = renderContractPrintHtml({ doc, book: bookMeta(), formatCents: fmt });

  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:var(--space-2);">
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmCtrBackList()">← 返回列表</button>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmCtrPrint()">打印签字版 PDF</button>
        ${hasDeposit ? `<button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.jmCtrConvert('${esc(doc.id)}','deposit')">一键开定金发票 (${esc(depBadge)})</button>` : ''}
        <button type="button" class="btn btn-approve btn-xs" onclick="window.OBB.app.jmCtrConvert('${esc(doc.id)}','full')">一键转全额发票</button>
        ${isDraft ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmCtrEdit('${esc(doc.id)}')">编辑</button>` : ''}
        ${isDraft ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmCtrTransition('${esc(doc.id)}','issue')">标记已签约锁定</button>` : `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmCtrTransition('${esc(doc.id)}','revert_to_draft')">退回草稿</button>`}
      </div>
    </div>

    <div class="jm-kpi-grid3" style="margin-bottom:var(--space-3);">
      <div class="jm-kpi-card"><div class="jm-kpi-k">${esc(doc.docNumber)} · 合同总额</div><div class="jm-kpi-v num" style="color:var(--income-text);">${fmt(doc.totalCents)}</div><div class="mf-hint">${esc(p.customerName || '')}</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">已开票金额 (${linkedInvs.length} 张)</div><div class="jm-kpi-v num">${fmt(billedSum)}</div><div class="mf-hint">待开票 ${fmt(Math.max(0, doc.totalCents - billedSum))}</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">已发生合同成本 (${linkedCosts.length} 笔)</div><div class="jm-kpi-v num" style="color:var(--expense-text);">${fmt(costSum)}</div><div class="mf-hint"><button type="button" class="jm-mini-link" onclick="window.OBB.app.jmCtrAddCost('${esc(doc.id)}')">+ 记合同成本</button></div></div>
    </div>

    <details open>
      <summary style="cursor:pointer;font-weight:700;font-size:var(--fs-sm);margin-bottom:6px;">正式合同与甲乙签字栏预览</summary>
      <iframe title="合同打印预览" sandbox="allow-same-origin allow-modals allow-scripts" style="width:100%;height:350px;border:1px solid var(--border-default);border-radius:var(--radius-md);background:var(--paper-white);" srcdoc="${esc(previewCache)}"></iframe>
    </details>`;
}

function renderSubcontractorsTab() {
  if (bookMeta().isOfficialTaxpack === false) {
    return '<div class="ch-empty">当前账本使用非官方参考税包，已禁用法定分包年度申报汇总。请在账本设置切换至加拿大/美国官方税包后使用。</div>';
  }
  const s = rpc('payroll.yearEndSummary', { bookId: wb.book, year: subYear });
  const subs = s.contractors || [];
  const formName = s.contractorForm || 'T5018 / 1099-NEC';
  return `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:var(--space-2);margin-bottom:var(--space-3);">
      <div style="display:flex;align-items:center;gap:var(--space-2);">
        <select class="mf-input" style="width:auto;" onchange="window.OBB.app.jmSubSetYear(this.value)">
          ${[subYear, subYear - 1, subYear - 2].map((y) => `<option value="${y}" ${y === subYear ? 'selected' : ''}>${y} 年度</option>`).join('')}
        </select>
        <span class="mf-hint">自动汇总外包分包科目 (9110) 与分包商付款 · 达门槛自动提醒报 ${esc(formName)}</span>
      </div>
      <div style="display:flex;gap:6px;">
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmSubPrint()">打印年度申报表</button>
        <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.jmSubAddExpense()">+ 记一笔分包付款</button>
      </div>
    </div>
    <div class="jm-list-stack">
      ${subs.length ? subs.map((c) => `
        <div class="tx-item-row">
          <div style="flex:1;"><div style="font-weight:600;">${esc(c.name)} ${c.requiresFiling ? `<span class="pill pill-tax">需报 ${esc(formName)}</span>` : '<span class="pill pill-subtle">未达门槛</span>'}</div>
          <div style="font-size:var(--fs-xs);color:var(--text-secondary);">税号：${esc(maskTaxId(c.taxId) || '待补充')} ${c.address ? `· ${esc(c.address)}` : ''}</div></div>
          <div class="num" style="font-weight:700;color:var(--expense-text);">${fmt(c.paidCents)}</div>
        </div>`).join('') : '<div class="ch-empty">本年度还没有外包分包或合同工付款记录。点击右上角「+ 记一笔分包付款」即可自动归集。</div>'}
    </div>`;
}

function render() {
  const ready = isContractsReady();
  modal('obb-jm-contracts', `
    <div class="mf-head">
      <div>
        <div style="font-weight:700;font-size:var(--fs-xl);">合同报价与分包管理</div>
        <div style="font-size:var(--fs-xs);color:var(--text-secondary);">工程/服务报价单、甲乙签字合同 PDF、定金/全额一键转发票与 T5018/1099 分包台账</div>
      </div>
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.closeModal('obb-jm-contracts')">关闭</button>
    </div>
    ${!ready ? `
      <div class="ch-empty">「合同与报价」模块尚未启用（免费离线秒装，不用时可随时收起）。</div>
      <div style="text-align:right;margin-top:var(--space-3);">
        <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.installCapsule('mod-contracts'); window.OBB.app.openContractsWorkspace('list')">启用合同与报价模块</button>
      </div>` : `
      <div class="mf-tabs" role="tablist">
        <button type="button" class="seg-btn ${tab === 'contracts' ? 'active' : ''}" onclick="window.OBB.app.jmCtrSwitchTab('contracts')">客户合同与报价</button>
        <button type="button" class="seg-btn ${tab === 'subcontractors' ? 'active' : ''}" onclick="window.OBB.app.jmCtrSwitchTab('subcontractors')">分包与合同工 (T5018 / 1099)</button>
      </div>
      <div oninput="window.OBB.app.jmCtrLiveInput()" onchange="window.OBB.app.jmCtrLiveInput()">
        ${tab === 'subcontractors' ? renderSubcontractorsTab() : view === 'editor' ? renderContractEditor() : view === 'detail' ? renderContractDetail() : renderContractsList()}
      </div>`}
  `, '980px');
  if (ready && tab === 'contracts' && view === 'editor') renderContractDryRun();
}

export function openContractsWorkspace(mode = 'list', preset = {}) {
  if (isLegacyJoshMoneyBook()) Promise.resolve().then(() => syncJoshMoneyModules(true));
  if (mode === 'subcontractors') { tab = 'subcontractors'; render(); return; }
  tab = 'contracts';
  if (mode === 'editor') { view = 'editor'; initContractForm(null, preset); }
  else if (mode === 'detail' && preset.docId) { view = 'detail'; activeId = preset.docId; }
  else { view = 'list'; }
  render();
}

export const jmContractActions = {
  openContractsWorkspace,
  jmCtrSwitchTab(t) { tab = t; render(); },
  jmCtrOpenCreate() { view = 'editor'; initContractForm(null); render(); },
  jmCtrBackList() { view = 'list'; render(); },
  jmCtrOpenDetail(id) { tab = 'contracts'; view = 'detail'; activeId = id; render(); },
  jmCtrEdit(id) { const d = tool('get_document_detail', { id }).document; view = 'editor'; initContractForm(d); render(); },
  jmCtrSetIncTax(v) { syncFormDom(); form.pricesIncludeTax = Boolean(v); render(); },
  jmCtrAddLine() { syncFormDom(); form.lines.push({ description: '', quantity: '1', unitPrice: '', taxPct: TaxRatePrefs.initialPct(bookMeta()), lineNote: '' }); render(); },
  jmCtrRemoveLine(i) { syncFormDom(); form.lines.splice(i, 1); render(); },
  jmCtrUseClause(key) { syncFormDom(); form.terms = CLAUSE_TEMPLATES[key] || ''; render(); },
  jmCtrLiveInput() { if (tab === 'contracts' && view === 'editor') { syncFormDom(); renderContractDryRun(); } },
  jmCtrSubmit(lockSigned) {
    syncFormDom();
    const args = buildContractArgs();
    if (!args.customer) { toast('请填写客户名称。', 'error'); return; }
    if (!args.lines.length) { toast('请至少填写一项大于 0 的报价金额。', 'error'); return; }
    const res = act(() => ownerDo('propose_contract', { ...args, reasoning: '创建合同/报价单', source_ref: 'jm-contracts' }), lockSigned ? null : '合同报价草稿已保存 ✓');
    const docId = res?.proposal?.resolvedEntityId;
    if (docId) {
      if (lockSigned) {
        act(() => ownerDo('propose_document_transition', { doc_id: docId, action: 'issue' }), '合同已保存并签约锁定 ✓');
      }
      activeId = docId; view = 'detail'; render();
    }
  },
  jmCtrTransition(id, action) {
    act(() => ownerDo('propose_document_transition', { doc_id: id, action }), action === 'issue' ? '已标记为已签约锁定 ✓' : '已退回草稿。');
    render();
  },
  jmCtrConvert(id, mode) {
    if (!isCapsuleEnabled('mod-invoicing')) {
      toast('请先在工具箱启用「发票」模块，再将合同转为发票。', 'error');
      return;
    }
    const res = act(() => ownerDo('convert_contract_to_invoice', { contract_id: id, billing_stage: mode, date: today() }), mode === 'deposit' ? '已按合同生成定金发票草稿 ✓' : '已按合同生成全额发票草稿 ✓');
    const invId = res?.proposal?.resolvedEntityId;
    if (invId && window.OBB?.app?.openInvoicesWorkspace) {
      closeModal('obb-jm-contracts');
      window.OBB.app.openInvoicesWorkspace('detail', { docId: invId });
    } else {
      render();
    }
  },
  jmCtrPrint() { if (previewCache) openStandalonePrintWindow(previewCache); },
  jmCtrAddCost(id) { closeModal('obb-jm-contracts'); wb.manual.open('expense', { contractId: id }); },
  jmSubSetYear(y) { subYear = Number(y); render(); },
  jmSubAddExpense() { closeModal('obb-jm-contracts'); wb.manual.open('expense', { expenseAccount: '9110' }); },
  jmSubPrint() {
    const summary = rpc('payroll.yearEndSummary', { bookId: wb.book, year: subYear });
    openStandalonePrintWindow(renderYearEndTaxHtml({ summary, formatCents: fmt }));
  },
};
