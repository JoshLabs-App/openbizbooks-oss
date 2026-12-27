// 用途：JoshMoney 官方全量报税分类中英文映射、新建分类模板、多税率预设记忆（TaxRatePrefs）与常用账户记忆。

/** Official JoshMoney 2.x + CRA T2125 / IRS Schedule C account labels: [defaultEnglish, zhLabel]. */
export const OFFICIAL_ACCOUNT_ZH = {
  // Assets & Liabilities / Equity
  '1000': ['Operating Bank', '银行账户'],
  '1010': ['Cash on Hand', '备用现金'],
  '1100': ['Accounts Receivable', '客户欠款'],
  '1200': ['Tax Recoverable (ITC)', '可抵扣进项税'],
  '1210': ['QST Recoverable (ITR)', 'QST 可抵扣进项税'],
  '1500': ['Equipment & Fixed Assets', '设备与固定资产'],
  '2000': ['Credit Card', '信用卡'],
  '2100': ['Accounts Payable', '应付账款'],
  '2200': ['Sales Tax Payable', '应交销售税'],
  '2210': ['QST Payable', '应交 QST'],
  '2220': ['PST Payable', '应交 PST'],
  '2300': ['Payroll Liabilities', '应付工资代扣'],
  '2400': ['Loans & Credit Lines', '贷款与信用额度'],
  '3000': ['Owner Equity', '老板投入 / 提款'],
  '3100': ['Owner Contributions', '老板投入 / 股东注资'],
  '3200': ['Owner Draws', '老板提款 / 股东分红'],

  // Revenue
  '4000': ['Sales Revenue', '商品与销售收入'],
  '4020': ['Service & Contract Income', '服务与工程收入'],
  '4090': ['Other Business Income', '其他经营收入'],
  '4990': ['Non-operating Income (Off Tax Return)', '非经营收入（不进税表）'],

  // Full CRA T2125 / IRS Schedule C Expense Categories
  '8310': ['Cost of Goods Sold / Materials', '进货与原材料成本'],
  '8320': ['Materials & Supplies', '主材与工程耗材'],
  '8518': ['Subcontracts & Casual Labor', '外包与散工人工'],
  '8521': ['Advertising & Promotion', '广告与推广宣传'],
  '8523': ['Meals & Entertainment', '餐饮招待（抵50%）'],
  '8590': ['Bad Debts', '坏账损失'],
  '8690': ['Insurance', '商业保险'],
  '8710': ['Interest & Bank Charges', '银行手续费与利息'],
  '8760': ['Business Taxes, Licences & Memberships', '牌照年费与协会会费'],
  '8810': ['Office Supplies', '办公用品与文具'],
  '8811': ['Software & Subscriptions', '软件与云服务订阅'],
  '8812': ['Shop Supplies & Packaging', '门店耗材与包装'],
  '8860': ['Legal, Accounting & Professional Fees', '会计师与律师专业费'],
  '8871': ['Management & Administration Fees', '管理与平台服务费'],
  '8910': ['Rent', '房租与场地租金'],
  '8960': ['Repairs & Maintenance', '维修与保养'],
  '9060': ['Wages & Salaries', '员工工资薪金'],
  '9110': ['Subcontracts & Contract Labor', '外包分包与合同工'],
  '9130': ['Supplies, Materials & Small Tools', '材料耗材与小工具'],
  '9180': ['Property Taxes', '商业物业地税'],
  '9200': ['Travel Expenses', '差旅机酒交通'],
  '9220': ['Utilities, Telephone & Internet', '水电暖与电话网络'],
  '9224': ['Fuel & Oil (Except Motor Vehicles)', '设备燃料与油料'],
  '9270': ['Other Expenses', '其他经营支出'],
  '9275': ['Delivery, Freight & Express', '运费快递与物流'],
  '9281': ['Motor Vehicle / Mileage', '车辆油费与里程'],
  '9282': ['Vehicle Fuel & Maintenance', '营运车辆油电与保养'],
  '9936': ['Capital Cost Allowance / Depreciation', '固定资产折旧 (CCA)'],
  '9945': ['Business-use-of-home Expenses', '居家办公分摊'],
  '9990': ['Non-operating Expense (Off Tax Return)', '私人/非经营支出（不进税表）'],
};

/** Templates for `+ 新建分类` (mirrors JoshMoney `addCategory` section inheritance). */
export const EXPENSE_SECTION_TEMPLATES = [
  { code: '9130', label: '常规经营支出（100% 抵税 + 可退进项税 ITC）' },
  { code: '8523', label: '餐饮招待（税务局按 50% 折算抵扣）' },
  { code: '9110', label: '外包分包 / 合同工（计入 T5018 / 1099 汇总）' },
  { code: '8690', label: '保险 / 利息 / 牌照（100% 抵税，通常无销售税）' },
  { code: '9281', label: '车辆与交通费用' },
  { code: '9945', label: '居家办公费用' },
  { code: '9990', label: '非经营 / 个人往来（不计入报税损益表）' },
];

export const REVENUE_SECTION_TEMPLATES = [
  { code: '4000', label: '主营商品 / 销售收入（计入报税总收入）' },
  { code: '4020', label: '服务 / 工程合同收入（计入报税总收入）' },
  { code: '4090', label: '其他经营收入 / 补贴佣金' },
  { code: '4990', label: '非经营收入（退押金/私人转入，不进税表）' },
];

/** JoshMoney `bookKind` options on the entry form. */
export const BOOK_KINDS = [
  { id: 'operating', label: '经营收支', hintExp: '计入日常经营成本与报税抵扣', hintInc: '计入营业收入' },
  { id: 'asset', label: '购买资产', hintExp: '计入设备/固定资产 (1500)，进项税照常退回', hintInc: '资产处置收回' },
  { id: 'loan', label: '借贷往来', hintExp: '归还贷款本金 (2400)，不作费用', hintInc: '借入贷款资金 (2400)，不算收入' },
  { id: 'equity', label: '股东注资/提款', hintExp: '老板个人提款 (3000)，不进损益表', hintInc: '老板个人注资 (3000)，不算收入' },
];

/** Canonical provincial / state sales tax rates in percent (e.g. 13 = 13%). */
export const CA_PROVINCE_TAX_PCT = {
  AB: 5, BC: 12, MB: 12, NB: 15, NL: 15, NS: 14, NT: 5, NU: 5, ON: 13, PE: 15, QC: 14.975, SK: 11, YT: 5,
};

const CA_PRESET_PCTS = [5, 12, 13, 14, 14.975, 15];
const US_PRESET_PCTS = [4, 6, 6.25, 7, 7.25, 8.25, 8.875];

const readJson = (k, fb) => {
  try { return JSON.parse(localStorage.getItem(k) || 'null') ?? fb; } catch { return fb; }
};
const writeJson = (k, v) => {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ }
};

export const normPct = (pct) => Math.round(Number(pct || 0) * 1000) / 1000;
export const pctKey = (pct) => normPct(pct).toFixed(3);
export const fmtPct = (pct) => `${normPct(pct).toFixed(3).replace(/\.?0+$/, '')}%`;

/** Port of JoshMoney `TaxRatePrefs`: per-book custom rates, usage counts & pinned default rate. */
export const TaxRatePrefs = {
  bookDefaultPct(book) {
    if (!book || book.taxRegistered === false) return 0;
    if (typeof book.defaultSalesTaxRate === 'number' && book.defaultSalesTaxRate > 0) {
      return normPct(book.defaultSalesTaxRate * 100);
    }
    if (book.country === 'CA') return CA_PROVINCE_TAX_PCT[book.region] ?? 13;
    return 0;
  },

  pinnedDefaultPct(bookId) {
    const v = readJson(`obb_tax_pin:${bookId}`, null);
    return typeof v === 'number' && v >= 0 && v <= 60 ? normPct(v) : null;
  },

  setPinnedDefaultPct(bookId, pct) {
    if (pct === null || pct === undefined) {
      try { localStorage.removeItem(`obb_tax_pin:${bookId}`); } catch { /* ignore */ }
      return;
    }
    writeJson(`obb_tax_pin:${bookId}`, normPct(pct));
  },

  initialPct(book) {
    const pinned = this.pinnedDefaultPct(book?.id || 'default');
    if (pinned !== null) return pinned;
    return this.bookDefaultPct(book);
  },

  customRates(bookId) {
    const arr = readJson(`obb_tax_custom:${bookId}`, []);
    return Array.isArray(arr) ? arr.map(normPct).filter((x) => x > 0 && x <= 60) : [];
  },

  rememberCustom(bookId, pct) {
    const n = normPct(pct);
    if (!(n > 0 && n <= 60)) return;
    const base = [...CA_PRESET_PCTS, ...US_PRESET_PCTS, 0];
    if (base.some((b) => pctKey(b) === pctKey(n))) return;
    const next = [n, ...this.customRates(bookId).filter((x) => pctKey(x) !== pctKey(n))].slice(0, 5);
    writeJson(`obb_tax_custom:${bookId}`, next);
  },

  recordUse(bookId, pct) {
    const k = `obb_tax_use:${bookId}`;
    const map = readJson(k, {});
    const key = pctKey(pct);
    map[key] = Number(map[key] || 0) + 1;
    writeJson(k, map);
  },

  presets(book) {
    const bookId = book?.id || 'default';
    const defPct = this.bookDefaultPct(book);
    const pinned = this.pinnedDefaultPct(bookId);
    const uses = readJson(`obb_tax_use:${bookId}`, {});
    const regional = book?.country === 'US' ? US_PRESET_PCTS : CA_PRESET_PCTS;
    const raw = [0, ...(pinned !== null ? [pinned] : []), ...(defPct > 0 ? [defPct] : []), ...this.customRates(bookId), ...regional];
    const seen = new Set();
    const uniq = [];
    for (const r of raw) {
      const n = normPct(r);
      const k = pctKey(n);
      if (!seen.has(k)) { seen.add(k); uniq.push(n); }
    }
    const zero = uniq.filter((x) => x === 0);
    const fav = pinned !== null ? pinned : defPct;
    const primary = uniq.filter((x) => x !== 0 && pctKey(x) === pctKey(fav));
    const rest = uniq
      .filter((x) => x !== 0 && pctKey(x) !== pctKey(fav))
      .sort((a, b) => (Number(uses[pctKey(b)] || 0) - Number(uses[pctKey(a)] || 0)) || (a - b));
    return [...zero, ...primary, ...rest];
  },
};

/** Remembers last-used payment account & last-used category per book (`EntryEditorView`). */
export const EntryPrefs = {
  get(bookId) {
    return readJson(`obb_entry_prefs:${bookId}`, { payAccount: '1000', expCategory: '', incCategory: '4000', grossMode: true });
  },
  patch(bookId, changes) {
    writeJson(`obb_entry_prefs:${bookId}`, { ...this.get(bookId), ...changes });
  },
};
