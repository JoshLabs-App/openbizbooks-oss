// 用途：「记一笔」三段式向导壳层（托管 jm-entry-wizard.mjs）与里程、自定义图表弹窗入口。

import { createEntryWizard } from './jm-entry-wizard.mjs';
import { isCapsuleEnabled } from './wb-state.mjs';
import { pickYearWarning, renderYearWarning } from './tax-year-warning.mjs';

const TOP_MODES = [
  { id: 'entry', label: '记一笔' },
  { id: 'invoice', label: '发票', module: 'mod-invoicing' },
  { id: 'contract', label: '合同报价', module: 'mod-contracts' },
  { id: 'payroll', label: '发工资', module: 'mod-payroll' },
  { id: 'mileage', label: '记里程', needs: 'propose_mileage_trip', module: 'mod-mileage', moduleName: '里程抵扣' },
];

export function createManualForms(ctx) {
  const { $, esc, fmt, tool, uid, today, modal, closeModal, explain, ownerDo, act, showAnswer, installCapsule, hasTool } = ctx;
  let mode = 'entry'; // 'entry' | 'mileage' | 'chart'
  let previewTimer = null;

  const wiz = createEntryWizard(ctx, () => render());

  function renderMileageOrChart() {
    const field = (label, html, hint = '') => `<label class="mf-field"><span class="mf-label">${label}</span>${html}${hint ? `<span class="mf-hint">${hint}</span>` : ''}</label>`;
    const input = (name, attrs = '') => `<input class="mf-input" name="${name}" ${attrs}>`;
    if (mode === 'mileage') {
      return `<div class="mf-row">${field('行驶距离 *', input('distance', 'inputmode="decimal" placeholder="例如 80"'))}${field('单位', '<select class="mf-input" name="unit"><option value="">按账本默认 (加 km / 美 mile)</option><option value="km">公里 (km)</option><option value="mile">英里 (mile)</option></select>')}</div>`
        + field('办事用途 *', input('purpose', 'placeholder="例如 拜访客户测量尺寸 / 去建材城拉料"'))
        + field('日期', input('date', `type="date" value="${esc(today())}"`))
        + '<div class="mf-preview" id="mf-preview"><span class="mf-hint">填好距离与用途后，系统自动按税务局分段标准算出抵扣额。</span></div>'
        + '<div class="mf-actions"><button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.manual.close()">取消</button><button type="submit" class="btn btn-approve btn-sm">确认记里程</button></div>';
    }
    return field('看什么指标', '<select class="mf-input" name="metric"><option value="both">收入与支出对比</option><option value="expense">支出结构</option><option value="income">收入来源</option><option value="net">净利润走势</option></select>')
      + field('分组方式', '<select class="mf-input" name="group"><option value="month">按月份</option><option value="category">按报税分类</option><option value="counterparty">按客户 / 商家</option></select>')
      + field('时间范围', '<select class="mf-input" name="range"><option value="lastMonths:6">过去 6 个月</option><option value="lastMonths:12">过去 12 个月</option><option value="thisMonth">本月</option><option value="thisQuarter">本季</option><option value="thisYear">今年</option></select>')
      + field('筛选关键词', input('text', 'placeholder="可不填，例如 Home Depot"'))
      + '<div class="mf-actions"><button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.manual.close()">取消</button><button type="submit" class="btn btn-approve btn-sm">生成图表</button></div>';
  }

  function render() {
    const k = TOP_MODES.find((x) => x.id === mode) || TOP_MODES[0];
    const visibleTabs = TOP_MODES.filter((x) => !x.module || isCapsuleEnabled(x.module) || x.id === mode);
    const missing = k.needs && !hasTool(k.needs);
    if (mode === 'entry') {
      modal('obb-manual', `
        ${visibleTabs.length > 1 && !wiz.getState?.()?.txId ? `
          <div class="mf-tabs jm-wiz-mode-tabs" role="tablist">
            ${visibleTabs.map((x) => `<button type="button" role="tab" class="seg-btn ${x.id === mode ? 'active' : ''}" onclick="window.OBB.manual.open('${x.id}')">${esc(x.label)}</button>`).join('')}
          </div>` : ''}
        ${wiz.render()}
      `, '920px');
      const card = $('obb-manual')?.querySelector('.modal-window');
      card?.classList.add('jm-wiz-modal-card');
      return;
    }
    modal('obb-manual', `
      <div class="mf-head">
        <div style="font-weight:700;font-size:var(--fs-lg);">${esc(k.label)}</div>
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.manual.close()">关闭</button>
      </div>
      ${visibleTabs.length > 1 ? `
        <div class="mf-tabs" role="tablist">
          ${visibleTabs.map((x) => `<button type="button" role="tab" class="seg-btn ${x.id === mode ? 'active' : ''}" onclick="window.OBB.manual.open('${x.id}')">${esc(x.label)}</button>`).join('')}
        </div>` : ''}
      ${missing ? `
        <div class="ch-empty">「${esc(k.label)}」需要先启用「${esc(k.moduleName)}」模块（免费离线秒装）。</div>
        <div style="text-align:right;"><button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.manual.install('${k.module}')">启用${esc(k.moduleName)}</button></div>`
      : `<form class="mf-form" onsubmit="event.preventDefault(); window.OBB.manual.submit();" oninput="window.OBB.manual.schedulePreview()">${renderMileageOrChart()}</form>`}
    `, '540px');
    const card = $('obb-manual')?.querySelector('.modal-window');
    card?.classList.remove('jm-wiz-modal-card');
  }

  function previewMileage() {
    if (mode !== 'mileage') return;
    const box = $('mf-preview');
    const root = $('obb-manual');
    if (!box || !root) return;
    const dist = (root.querySelector('[name="distance"]')?.value || '').trim();
    const purp = (root.querySelector('[name="purpose"]')?.value || '').trim();
    const date = (root.querySelector('[name="date"]')?.value || '').trim() || today();
    const unit = (root.querySelector('[name="unit"]')?.value || '').trim();
    if (!dist || !purp) return;
    try {
      const a = { distance: dist, purpose: purp, date, idempotency_key: uid(), dry_run: true };
      if (unit) a.unit = unit;
      const r = tool('propose_mileage_trip', a);
      box.innerHTML = `${renderYearWarning(pickYearWarning(r))}<div class="mf-preview-row"><span>${esc(r.card?.title || '里程抵扣')}</span><strong class="num">${fmt(r.card?.totalCents)}</strong></div>`;
    } catch (e) { box.innerHTML = `<span class="mf-error">${explain(e)}</span>`; }
  }

  function submit() {
    if (mode === 'entry') { wiz.commitEntry(false); return; }
    const root = $('obb-manual');
    const v = (n) => (root?.querySelector(`[name="${n}"]`)?.value ?? '').trim();
    if (mode === 'mileage') {
      const a = { distance: v('distance'), purpose: v('purpose'), date: v('date') || today() };
      if (v('unit')) a.unit = v('unit');
      act(() => { ownerDo('propose_mileage_trip', { ...a, reasoning: '手工记里程', source_ref: 'manual-form' }); closeModal('obb-manual'); }, '里程抵扣已入账 ✓');
      return;
    }
    if (mode === 'chart') {
      const [rk, n] = v('range').split(':');
      const range = rk === 'lastMonths' ? { kind: rk, n: Number(n) } : { kind: rk };
      const metric = v('metric');
      const group = v('group');
      const args = { group_by: group };
      if (metric === 'expense') args.entry_kind = 'expense';
      if (v('text')) args.text = v('text');
      const title = `${ctx.rangeLabel(range)}${v('text') ? `「${v('text')}」` : ''}${{ both: '收入与支出', expense: '支出', income: '收入', net: '利润' }[metric]} · ${{ month: '按月', category: '按类别', counterparty: '按客户 / 商家' }[group]}`;
      closeModal('obb-manual');
      showAnswer({ tool: 'query_ledger', args, summary: title, chart: { title, metric: group === 'month' || metric !== 'both' ? metric : 'expense', range } }, '手工新建的图表');
    }
  }

  (window.OBB ||= {}).manual = {
    open: (k = 'expense', p = {}) => {
      if (k === 'invoice' && ctx.openInvoices) { closeModal('obb-manual'); ctx.openInvoices('editor', p); return; }
      if (k === 'contract' && ctx.openContracts) { closeModal('obb-manual'); ctx.openContracts('editor', p); return; }
      if (k === 'payroll' && ctx.openPayroll) { closeModal('obb-manual'); ctx.openPayroll('pay_run'); return; }
      if (k === 'mileage' || k === 'chart') { mode = k; render(); return; }
      mode = 'entry';
      wiz.init(k === 'income' ? 'income' : 'expense', p);
      render();
    },
    close: () => closeModal('obb-manual'),
    setSide: (s) => wiz.setSide(s),
    setBookKind: (bk) => wiz.setBookKind(bk),
    focusPad: (target) => wiz.focusPad(target),
    onAmountInput: (v) => wiz.onAmountInput(v),
    onTaxInput: (v) => wiz.onTaxInput(v),
    clearManualTax: () => wiz.clearManualTax(),
    setGrossMode: (g) => wiz.setGrossMode(g),
    pickTaxPct: (pct) => wiz.pickTaxPct(pct),
    pinTaxRate: (pct) => wiz.pinTaxRate(pct),
    startTaxLongPress: (pct) => wiz.startTaxLongPress(pct),
    cancelTaxLongPress: () => wiz.cancelTaxLongPress(),
    setCustomTaxPct: (val) => wiz.setCustomTaxPct(val),
    pinTaxDefault: () => wiz.pinTaxDefault(),
    onCounterpartyInput: (v) => wiz.onCounterpartyInput(v),
    onMemoInput: (v) => wiz.onMemoInput(v),
    onDateChange: (v) => wiz.onDateChange(v),
    toggleDatePicker: () => wiz.toggleDatePicker(),
    onPaySelect: (v) => wiz.onPaySelect(v),
    onCostInvoiceChange: (v) => wiz.onCostInvoiceChange(v),
    onContractChange: (v) => wiz.onContractChange(v),
    quickAddContact: () => wiz.quickAddContact(),
    pickInvoiceToSettle: (invId) => wiz.pickInvoiceToSettle(invId),
    toggleUnpaidBill: () => wiz.toggleUnpaidBill(),
    setPayAccount: (code) => wiz.setPayAccount(code),
    enableCash: () => wiz.enableCash(),
    filterCats: (q) => wiz.filterCats(q),
    pickCategory: (code) => wiz.pickCategory(code),
    toggleNewCat: () => wiz.toggleNewCat(),
    createCategory: () => wiz.createCategory(),
    onTextFocus: () => wiz.onTextFocus(),
    onTextBlur: () => wiz.onTextBlur(),
    pickReceipt: (source) => wiz.pickReceipt(source),
    clearWizardReceipt: () => wiz.clearWizardReceipt(),
    deleteEditingTx: () => wiz.deleteEditingTx(),
    applyReceiptOcr: (parsed) => wiz.applyReceiptOcr(parsed),
    padKey: (key) => wiz.padKey(key),
    submitAndNext: () => wiz.commitEntry(true),
    submit,
    schedulePreview: () => { clearTimeout(previewTimer); previewTimer = setTimeout(previewMileage, 180); },
    install: (id) => { installCapsule(id); render(); },
  };
  return window.OBB.manual;
}
