// 用途：【工具箱】胶囊元信息、客户地图外链格式化与加美工资单 HTML 渲染。

// Pure owner-facing toolbox metadata and presentation helpers for OpenBizBooks.
// Red line 1: no money arithmetic here — every cent value comes from `obb-core` and is
// formatted via `formatCents`. Zero DOM globals so Node tests can import directly.

export const MODULE_INFO = {
  'mod-invoicing': {
    name: '发票',
    nameEn: 'Invoicing',
    icon: 'ledger',
    what: '给客户开发票、管理服务项目库与客户台账，支持多税率、三语打印、收款核销与成本毛利计算。',
    open: 'window.OBB.app.openInvoicingModal()',
    openLabel: '看发票 / 开发票',
  },
  'mod-contracts': {
    name: '合同与报价',
    nameEn: 'Contracts & Quotes',
    icon: 'ledger',
    what: '给客户出报价单与正式合同，带甲乙签字栏打印，谈妥后一键转定金发票或全额发票，兼管分包合同工。',
    open: "window.OBB.app.openContractsWorkspace('list')",
    openLabel: '签合同 / 报价单',
  },
  'mod-mileage': {
    name: '里程抵扣',
    nameEn: 'Mileage',
    icon: 'calculator',
    what: '开车办事记一笔公里数，按税务局标准自动算出可抵扣的金额。',
    open: "window.OBB.manual.open('mileage')",
    openLabel: '记里程',
  },
  'mod-recurring': {
    name: '固定收支与账单提醒',
    nameEn: 'Recurring & Bills',
    icon: 'repeat',
    what: '记每月房租水电、供应商账单和到期提醒，快到期提前喊你，付款直接核销。',
    open: 'window.OBB.app.openRecurringModal()',
    openLabel: '记固定收支 / 账单',
    secondaryAction: {
      action: 'window.OBB.app.upgradeLegacyRecurring()',
      label: '导入旧版提醒和账单',
      legacyOnly: true,
    },
  },
  'mod-payroll': {
    name: '员工发薪 · 加美',
    nameEn: 'Payroll (CA/US)',
    icon: 'users',
    what: '加美员工档案与工资表：自动算个税、CPP/EI 或 FICA 与雇主成本，发薪后生成可打印工资条。',
    open: 'window.OBB.app.openPayrollModal()',
    openLabel: '算发薪 / 员工',
  },
  'mod-clients-map': {
    name: '客户地图',
    nameEn: 'Client Map',
    icon: 'map-pin',
    what: '把有地址的客户列成地图点位，一键打开地图导航，跑完外勤顺手记一笔里程。',
    open: 'window.OBB.app.openClientsMapModal()',
    openLabel: '看客户地图',
  },
  'mod-assets': {
    name: '固定资产与折旧',
    nameEn: 'Fixed Assets & CCA',
    icon: 'shield',
    what: '登记车辆、设备与电脑等大件资产，按税局规则自动测算每年折旧抵税额与剩余账面净值。',
    open: 'window.OBB.app.openAssetsModal()',
    openLabel: '看固定资产 / 算折旧',
  },
};

export const REGION_ZH = {
  AB: '阿尔伯塔', BC: '卑诗', MB: '曼尼托巴', NB: '新不伦瑞克', NL: '纽芬兰与拉布拉多', NS: '新斯科舍',
  NT: '西北地区', NU: '努纳武特', ON: '安大略', PE: '爱德华王子岛', QC: '魁北克', SK: '萨斯喀彻温', YT: '育空',
};

export function moduleInfo(id, fallbackName = '', fallbackSummary = '') {
  const base = MODULE_INFO[id];
  if (base) return base;
  return {
    name: fallbackName || id || '',
    nameEn: fallbackName || id || '',
    icon: 'toolbox',
    what: fallbackSummary || '',
  };
}

export function isTaxPack(id) {
  return String(id || '').startsWith('taxpack');
}

export const RECURRING_FREQ_LABELS = {
  once: '仅一次',
  weekly: '每周',
  biweekly: '每两周',
  monthly: '每月',
  quarterly: '每季度',
  yearly: '每年',
};

export const RECURRING_PRIORITY_LABELS = {
  urgent_important: '紧急且重要',
  important_not_urgent: '重要',
  urgent_not_important: '紧急',
  not_urgent_not_important: '一般',
};

export const PAYROLL_FREQ_LABELS = {
  weekly: '每周（52 期/年）',
  biweekly: '每两周（26 期/年）',
  semimonthly: '每半月（24 期/年）',
  monthly: '每月（12 期/年）',
};

export const US_STATES = ['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC'];

export const CONTACT_ROLE_LABELS = {
  customer: '客户',
  vendor: '供应商',
  contractor: '外包',
  contact: '联系人',
};

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

/** Builds owner-language status metadata for a client map pin from `map.contactPins`. */
export function formatPinStatus(pin) {
  const status = pin?.status || 'miss';
  const hasCoords = typeof pin?.lat === 'number' && Number.isFinite(pin.lat)
    && typeof pin?.lng === 'number' && Number.isFinite(pin.lng);
  const coordsText = hasCoords ? `${pin.lat.toFixed(4)}, ${pin.lng.toFixed(4)}` : '';
  if (status === 'ok' && hasCoords) {
    return { code: 'ok', label: '已定位', badgeClass: 'pill-income', hasCoords: true, coordsText };
  }
  if (status === 'fail') {
    return { code: 'fail', label: '地址待核对', badgeClass: 'pill-expense', hasCoords: false, coordsText: '' };
  }
  return { code: 'miss', label: '待定位', badgeClass: 'pill-subtle', hasCoords: false, coordsText: '' };
}

/** Builds Google Maps and Apple Maps navigation URLs for a contact pin. */
export function buildClientMapLinks(pin) {
  const st = formatPinStatus(pin);
  const addr = String(pin?.address || '').trim();
  const dest = addr || (st.hasCoords ? `${pin.lat},${pin.lng}` : '');
  const encodedDest = encodeURIComponent(dest);
  const googleMapsUrl = dest
    ? `https://www.google.com/maps/dir/?api=1&destination=${encodedDest}`
    : '';
  const appleMapsUrl = dest
    ? `https://maps.apple.com/?daddr=${encodedDest}${st.hasCoords ? `&ll=${encodeURIComponent(`${pin.lat},${pin.lng}`)}` : ''}`
    : '';
  return {
    ...st,
    address: addr,
    googleMapsUrl,
    appleMapsUrl,
  };
}

/** Re-exports pure A4 printable HTML payslip renderer from jm-print-docs. */
export { renderPayslipHtml } from './jm-print-docs.mjs';

/** Renders a standalone, printable HTML invoice view from kernel document data. */
export function renderInvoiceHtml({ invoice, book = {}, formatCents }) {
  const fmt = typeof formatCents === 'function'
    ? formatCents
    : (c) => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const p = invoice?.payload || {};
  const lines = Array.isArray(p.lines) ? p.lines : [];
  const docNumber = invoice?.docNumber || 'INV-DRAFT';
  const bizName = book?.legalName || book?.name || 'OpenBizBooks';
  const customer = p.customerName || '客户';
  const currency = invoice?.currency || book?.currency || 'CAD';
  const openCents = Math.max(0, (invoice?.totalCents || 0) - (invoice?.paidCents || 0));

  const lineRows = lines.map((l) => `
    <tr>
      <td>${escHtml(l.description || '服务项目')}</td>
      <td class="num">${escHtml(l.quantity ?? 1)}</td>
      <td class="num">${escHtml(fmt(l.unitPriceCents || 0))}</td>
      <td class="num">${escHtml(fmt(l.amountCents || 0))}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escHtml(docNumber)} 发票 · ${escHtml(bizName)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; background: #f8fafc; margin: 0; padding: var(--space-6); line-height: 1.5; }
  .sheet { max-width: 780px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: var(--radius-lg); padding: 28px; }
  .top { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--space-4); border-bottom: 2px solid #0f172a; padding-bottom: var(--space-4); margin-bottom: var(--space-5); }
  h1 { margin: 0; font-size: var(--fs-2xl); }
  .meta { color: #475569; font-size: var(--fs-sm); margin-top: var(--space-1); }
  table { width: 100%; border-collapse: collapse; font-size: var(--fs-sm); margin-top: var(--space-3); }
  th, td { padding: var(--space-2) 6px; border-bottom: 1px solid #e2e8f0; text-align: left; }
  .num { font-variant-numeric: tabular-nums; text-align: right; }
  .totals { max-width: 280px; margin-left: auto; margin-top: var(--space-4); }
  .totals div { display: flex; justify-content: space-between; padding: var(--space-1) 0; font-size: var(--fs-sm); }
  .totals .grand { font-weight: 800; font-size: var(--fs-lg); border-top: 1px solid #0f172a; padding-top: var(--space-2); margin-top: var(--space-1); }
  .print-bar { display: flex; justify-content: flex-end; margin-bottom: var(--space-3); }
  .print-btn { border: 1px solid #0f766e; background: #0f766e; color: #fff; border-radius: var(--radius-sm); padding: var(--space-2) 14px; font: inherit; font-weight: 600; cursor: pointer; }
  .memo { margin-top: 18px; padding: var(--space-3); background: #f8fafc; border-radius: var(--radius-sm); font-size: var(--fs-sm); color: #334155; white-space: pre-wrap; }
  @media print { body { background: #fff; padding: 0; } .sheet { border: 0; padding: 0; } .print-bar { display: none; } }
</style>
</head>
<body>
  <div class="sheet">
    <div class="print-bar"><button class="print-btn" onclick="window.print()">打印 / 存为 PDF</button></div>
    <div class="top">
      <div>
        <h1>${escHtml(bizName)} · INVOICE</h1>
        <div class="meta">客户：${escHtml(customer)}${book?.taxRegistrationNumber ? ` · 税号 ${escHtml(book.taxRegistrationNumber)}` : ''}</div>
      </div>
      <div style="text-align:right;">
        <div style="font-weight:700;font-size:var(--fs-lg);">${escHtml(docNumber)}</div>
        <div class="meta">开票日 ${escHtml(invoice?.docDate || '')}${invoice?.dueDate ? ` · 到期 ${escHtml(invoice.dueDate)}` : ''}</div>
      </div>
    </div>
    <table>
      <thead><tr><th>项目说明</th><th class="num">数量</th><th class="num">单价</th><th class="num">金额 (${escHtml(currency)})</th></tr></thead>
      <tbody>${lineRows || `<tr><td>${escHtml(invoice?.summary || '发票项目')}</td><td class="num">1</td><td class="num">${escHtml(fmt(invoice?.subtotalCents || 0))}</td><td class="num">${escHtml(fmt(invoice?.subtotalCents || 0))}</td></tr>`}</tbody>
    </table>
    <div class="totals">
      <div><span>小计 Subtotal</span><span class="num">${escHtml(fmt(invoice?.subtotalCents || 0))}</span></div>
      <div><span>销售税 Tax</span><span class="num">${escHtml(fmt(invoice?.taxCents || 0))}</span></div>
      <div class="grand"><span>合计 Total</span><span class="num">${escHtml(fmt(invoice?.totalCents || 0))}</span></div>
      <div><span>已收 Paid</span><span class="num">${escHtml(fmt(invoice?.paidCents || 0))}</span></div>
      <div class="grand"><span>待收余额 Balance Due</span><span class="num">${escHtml(fmt(openCents))}</span></div>
    </div>
    ${p.memo ? `<div class="memo">备注：${escHtml(p.memo)}</div>` : ''}
  </div>
</body>
</html>`;
}
