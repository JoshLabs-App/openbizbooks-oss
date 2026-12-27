// 用途：加拿大有限公司（CA + corporation）跨年财年（Fiscal Year）报税页、默认报税季定位、年份切换与 CPA 交接包端到端测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');

function installDomEnv(appHtml) {
  const byId = new Map();
  const winListeners = new Map();

  class ClassList {
    constructor() { this.set = new Set(); }
    add(...xs) { xs.forEach((x) => this.set.add(x)); }
    remove(...xs) { xs.forEach((x) => this.set.delete(x)); }
    contains(x) { return this.set.has(x); }
    toggle(x, force) { const on = force === undefined ? !this.set.has(x) : !!force; on ? this.set.add(x) : this.set.delete(x); return on; }
  }

  function makeEl(tag = 'div', id = '') {
    const attrs = new Map();
    const styleProps = new Map();
    const el = {
      nodeType: 1, tagName: tag.toUpperCase(), id, className: '', value: '',
      checked: false, disabled: false, hidden: false, open: false, scrollTop: 0,
      _text: '', _html: '', dataset: {}, parentElement: null, children: [],
      style: { setProperty(k, v) { styleProps.set(k, String(v)); }, getPropertyValue(k) { return styleProps.get(k) || ''; } },
      classList: new ClassList(),
      clientWidth: 640, offsetWidth: 240, offsetHeight: 24, offsetParent: {}, scrollHeight: 36,
      selectedOptions: [{ textContent: '办公用品与文具' }],
      addEventListener() {},
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') { this.id = String(v); byId.set(this.id, this); }
        if (k === 'class') this.className = String(v);
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      contains(other) { return other === this || this.children.includes(other); },
      getBoundingClientRect: () => ({ top: 120, bottom: 156, left: 40, right: 200, width: 160, height: 36 }),
      focus() { globalThis.document.activeElement = this; },
      blur() { if (globalThis.document.activeElement === this) globalThis.document.activeElement = null; },
      select() {}, click() {}, remove() {}, scrollIntoView() {},
      insertAdjacentHTML(_pos, html) { this.innerHTML += html; },
      querySelector(sel) { const mId = sel.match(/^#([A-Za-z0-9_-]+)$/); return mId ? (byId.get(mId[1]) || null) : null; },
      querySelectorAll() { return []; },
      appendChild(child) { child.parentElement = this; this.children.push(child); if (child.id) byId.set(child.id, child); return child; },
    };
    Object.defineProperty(el, 'lastElementChild', { get() { return this.children.length ? this.children[this.children.length - 1] : null; } });
    Object.defineProperty(el, 'textContent', { get() { return this._text; }, set(v) { this._text = String(v ?? ''); } });
    Object.defineProperty(el, 'innerHTML', {
      get() { return this._html; },
      set(v) {
        this._html = String(v ?? '');
        for (const m of this._html.matchAll(/<([a-z0-9]+)\b([^>]*)>/gi)) {
          const a = m[2];
          const idM = a.match(/\bid=["']([^"']+)["']/);
          if (!idM) continue;
          const cid = idM[1];
          const child = byId.get(cid) || makeEl(m[1], cid);
          const clsM = a.match(/\bclass=["']([^"']*)["']/);
          if (clsM) child.className = clsM[1];
          const valM = a.match(/\bvalue=["']([^"']*)["']/);
          if (valM) child.value = valM[1];
          child.disabled = /\bdisabled\b/i.test(a);
          child.checked = /\bchecked\b/i.test(a);
          byId.set(cid, child);
        }
        const taM = this._html.match(/<textarea\b[^>]*\bid=["']([^"']+)["'][^>]*>([\s\S]*?)<\/textarea>/i);
        if (taM && byId.has(taM[1])) byId.get(taM[1]).value = taM[2];
        const selM = this._html.match(/<select\b[^>]*\bid=["']([^"']+)["'][^>]*>([\s\S]*?)<\/select>/i);
        if (selM && byId.has(selM[1])) {
          byId.get(selM[1])._html = selM[2];
          const optSel = selM[2].match(/<option\b[^>]*\bvalue=["']([^"']+)["'][^>]*\bselected\b/i);
          if (optSel) byId.get(selM[1]).value = optSel[1];
        }
      },
    });
    if (id) byId.set(id, el);
    return el;
  }

  for (const m of appHtml.matchAll(/<([a-z0-9]+)\b([^>]*\bid=["']([^"']+)["'][^>]*)>/gi)) {
    const el = makeEl(m[1], m[3]);
    const rawAttrs = m[2];
    const clsM = rawAttrs.match(/\bclass=["']([^"']*)["']/);
    if (clsM) el.className = clsM[1];
    el.hidden = /\bhidden\b/i.test(rawAttrs);
    for (const am of rawAttrs.matchAll(/\b(src|onclick|oninput|onchange|aria-label|data-[a-z-]+)=["']([^"']*)["']/gi)) {
      el.setAttribute(am[1], am[2]);
      if (am[1].startsWith('data-')) el.dataset[am[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = am[2];
    }
  }

  const kvStore = new Map();
  const makeStorage = () => {
    const s = new Map();
    return { getItem: (k) => (s.has(k) ? s.get(k) : null), setItem: (k, v) => s.set(k, String(v)), removeItem: (k) => s.delete(k) };
  };
  globalThis.localStorage = makeStorage();
  globalThis.sessionStorage = makeStorage();
  globalThis.location = { protocol: 'https:', hostname: 'openbizbooks.com', search: '', reload() {} };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.getComputedStyle = () => ({ display: 'block' });
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.setInterval = () => ({ unref() {} });
  globalThis.innerWidth = 1280;
  globalThis.innerHeight = 800;
  globalThis.addEventListener = (type, fn) => { if (!winListeners.has(type)) winListeners.set(type, []); winListeners.get(type).push(fn); };
  globalThis.dispatchEvent = (ev) => { for (const fn of winListeners.get(ev.type) || []) fn(ev); return true; };
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: false, language: 'zh-CN', clipboard: { writeText: async () => {} } },
    configurable: true,
  });

  globalThis.indexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          createObjectStore() {},
          transaction: () => {
            const tx = {
              oncomplete: null,
              objectStore: () => ({
                get(key) { const q = {}; queueMicrotask(() => { q.result = kvStore.get(key); q.onsuccess?.(); }); return q; },
                put(val, key) { kvStore.set(key, val); queueMicrotask(() => tx.oncomplete?.()); },
              }),
            };
            return tx;
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };

  const docEl = makeEl('html');
  const bodyEl = makeEl('body');
  bodyEl.dataset.activeTab = 'colleague';

  globalThis.document = {
    documentElement: docEl, body: bodyEl, head: makeEl('head'), activeElement: null,
    hidden: false, visibilityState: 'visible', hasFocus: () => true, addEventListener() {},
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeEl(tag),
    querySelector: (sel) => {
      if (sel.includes('.modal-overlay.active')) {
        for (const el of byId.values()) if (el.classList.contains('modal-overlay') && el.classList.contains('active')) return el;
      }
      return null;
    },
    querySelectorAll: () => [],
  };
  globalThis.window = globalThis;
  globalThis.OBB = { icons: { render: () => '' } };
  globalThis.fetch = async (url) => {
    const rel = String(url).split('?')[0].replace(/^\.\//, '');
    const buf = fs.readFileSync(path.join(WEB_DIR, rel));
    return {
      ok: true,
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteLength + buf.byteOffset),
      json: async () => JSON.parse(buf.toString('utf8')),
    };
  };
  return { byId };
}

test('CA 有限公司跨年财年（Fiscal Year）报税页默认定位、起止区间、2027 新财年切换与交接包对齐', async (t) => {
  const RealDate = globalThis.Date;
  const FIXED_MS = RealDate.parse('2026-11-25T15:00:00Z');
  class PinnedDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [FIXED_MS])); }
    static now() { return FIXED_MS; }
  }
  globalThis.Date = PinnedDate;
  t.after(() => { globalThis.Date = RealDate; });

  const appHtml = fs.readFileSync(path.join(WEB_DIR, 'app.html'), 'utf8');
  const { byId } = installDomEnv(appHtml);

  await import('../src/workbench.mjs');
  const { wb, fmt } = await import('../src/wb-state.mjs');
  const { periodBoundsForBookYear } = await import('../src/jm-tax-ui.mjs');
  const { buildAccountantNote } = await import('../src/cpa-handover.mjs');

  for (let i = 0; i < 50 && !wb.manifest; i += 1) await new Promise((r) => setTimeout(r, 15));
  assert.ok(wb.manifest && wb.k, 'WASM 内核已就绪');
  const k = wb.k;

  // 1) periodBoundsForBookYear 边界与闰年校验
  assert.deepEqual(periodBoundsForBookYear({ country: 'CA', legalForm: 'corporation', fiscalYearEndMonth: 10 }, 2026), { start: '2025-11-01', end: '2026-10-31' });
  assert.deepEqual(periodBoundsForBookYear({ country: 'CA', legalForm: 'corporation', fiscalYearEndMonth: 10 }, 2027), { start: '2026-11-01', end: '2027-10-31' });
  assert.deepEqual(periodBoundsForBookYear({ country: 'CA', legalForm: 'corporation', fiscalYearEndMonth: 2 }, 2024), { start: '2023-03-01', end: '2024-02-29' });
  assert.deepEqual(periodBoundsForBookYear({ country: 'CA', legalForm: 'corporation', fiscalYearEndMonth: 2 }, 2025), { start: '2024-03-01', end: '2025-02-28' });
  assert.deepEqual(periodBoundsForBookYear({ country: 'CA', legalForm: 'sole_prop', fiscalYearEndMonth: 10 }, 2026), { start: '2026-01-01', end: '2026-12-31' });
  assert.deepEqual(periodBoundsForBookYear({ country: 'US', legalForm: 'corporation', fiscalYearEndMonth: 10 }, 2026), { start: '2026-01-01', end: '2026-12-31' });

  const postTool = (name, args, targetBook) => {
    const p = k.call('tools.call', {
      bookId: targetBook, name, arguments: args,
      callerOrigin: { type: 'in_app_owner', actor_id: 'owner' }, deviceId: 'web', now: '2026-11-25T15:00:00Z',
    });
    if (p.proposalId) {
      k.call('tools.call', {
        bookId: targetBook, name: 'resolve_proposal',
        arguments: { proposal_id: p.proposalId, decision: 'approve' },
        callerOrigin: { type: 'in_app_owner', actor_id: 'owner' }, deviceId: 'web', now: '2026-11-25T15:01:00Z',
      });
    }
    return p;
  };

  // 2) 创建真实 CA + corporation + fiscalYearEndMonth=10 账本，录入 2025-11、2026-05、2026-11 三笔收支与跨财年里程
  const corp3Source = {
    schemaVersion: 2,
    bookId: 'biz_corp_3tx',
    tables: {
      businesses: [{
        id: 'biz_corp_3tx', name: 'Maple Corp', legal_name: 'Maple Corp Inc.',
        province: 'ON', country: 'CA', currency: 'CAD', gst_registered: 1,
        tax_method: 'regular', legal_form: 'corporation', gst_account: '123456789RT0001',
        fiscal_year_end_month: 10, tax_filing_month: 10, gst_reporting_period: 'annual',
      }],
      accounts: [{ id: 'acc_bank', business_id: 'biz_corp_3tx', name: 'RBC Chequing', type: 'chequing', opening_balance: 50000, balance: 50000, archived: 0 }],
      categories: [
        { id: 'cat_rev', name: 'Catering Sales', t2125_line: '8000', deductible: 0, itc_eligible: 0, meals_percent: null, is_system: 1 },
        { id: 'cat_exp', name: 'Office Supplies', t2125_line: '8810', deductible: 1, itc_eligible: 1, meals_percent: 100, is_system: 1 },
      ],
      contacts: [],
      transactions: [
        { id: 'tx_2511', account_id: 'acc_bank', type: 'income', date: '2025-11-18', memo: 'FY26 Nov Catering', review_status: 'confirmed' },
        { id: 'tx_2605', account_id: 'acc_bank', type: 'expense', date: '2026-05-12', memo: 'FY26 May Office', review_status: 'confirmed' },
        { id: 'tx_2611', account_id: 'acc_bank', type: 'income', date: '2026-11-10', memo: 'FY27 Nov Catering', review_status: 'confirmed' },
      ],
      transaction_lines: [
        { id: 'l_2511', transaction_id: 'tx_2511', category_id: 'cat_rev', amount: 12000.00, tax_amount: 1560.00, itc_amount: 0.0, book_kind: 'operating' },
        { id: 'l_2605', transaction_id: 'tx_2605', category_id: 'cat_exp', amount: 3000.00, tax_amount: 0.0, itc_amount: 390.00, book_kind: 'operating' },
        { id: 'l_2611', transaction_id: 'tx_2611', category_id: 'cat_rev', amount: 4500.00, tax_amount: 585.00, itc_amount: 0.0, book_kind: 'operating' },
      ],
      invoices: [], invoice_lines: [], merchant_rules: [],
    },
  };
  k.call('migrate.joshmoney', { bookId: 'jm-corp-3tx', source: corp3Source, dryRun: false, deviceId: 'web', now: '2026-11-25T15:00:00Z' });
  k.call('book.update', { bookId: 'jm-corp-3tx', changes: { profile: { onboarded: true } } });
  await window.OBB.app.switchBook('jm-corp-3tx');
  window.OBB.app.installCapsule('mod-mileage');
  postTool('propose_mileage_trip', { idempotency_key: 'fy26-mile-1', date: '2025-11-22', distance: 100, purpose: 'FY26 Client Delivery' }, 'jm-corp-3tx');
  postTool('propose_mileage_trip', { idempotency_key: 'fy27-mile-1', date: '2026-11-15', distance: 40, purpose: 'FY27 Supplier Visit' }, 'jm-corp-3tx');

  // 切到其他账本再切回 jm-corp-3tx，验证首次进入报税页默认定位逻辑
  await window.OBB.app.switchBook('default');
  await window.OBB.app.switchBook('jm-corp-3tx');
  window.OBB.app.switchTab('tax');

  const fy26Cpa = k.call('cfo.cpaExport', { bookId: 'jm-corp-3tx', year: 2026, asOfDate: '2026-10-31' });
  const taxHtml26 = byId.get('obb-tax-root').innerHTML;
  const plainText26 = taxHtml26.replace(/<[^>]+>/g, '');

  assert.equal(byId.get('jm-tax-year-sel').value, '2026', '2026-11-25 打开 CA corporation 报税页默认选中上一结账财年 2026');
  assert.match(byId.get('jm-tax-year-sel').innerHTML, /value="2027"/, '年份下拉必须包含 2027 新财年');
  assert.match(taxHtml26, /2025-11-01 至 2026-10-31/, '顶部期间副标题渲染真实跨年财年区间');
  assert.equal(byId.get('jm-tax-rec-from').value, '2025-11-01');
  assert.equal(byId.get('jm-tax-rec-to').value, '2026-10-31');
  assert.ok(plainText26.includes('#8000 '), 'GIFI 收入栏包含 #8000 且编号与文案间带空格');
  assert.ok(plainText26.includes('#8810 Office expenses'), '费用栏 #8810 与英文名之间不再粘连');
  assert.ok(taxHtml26.includes(fmt(fy26Cpa.summary.netIncomeCents, { sign: fy26Cpa.summary.netIncomeCents < 0 })), '净利润精确等于 FY2026 净额（不含 2026-11 收入）');
  assert.match(taxHtml26, /商务用车里程抵扣（1 次记录）/, '里程统计仅纳入 2025-11-01..2026-10-31 内单据');

  // CPA 交接包弹窗对齐财年区间与 2027 年份选项
  window.OBB.app.openCpaHandoverModal();
  const cpaModalHtml = byId.get('obb-cpa-modal').innerHTML;
  assert.match(cpaModalHtml, /<option value="2027">2027 年<\/option>/, 'CPA 交接单年份下拉包含 2027 年');
  assert.match(cpaModalHtml, /<option value="2026" selected>2026 年<\/option>/, 'CPA 交接单默认选中 2026 结账财年');
  assert.match(buildAccountantNote(fy26Cpa.summary), /· 报表核算期间：2025-11-01 至 2026-10-31/);
  assert.match(byId.get('cpa-note-text').value, /报表核算期间：2025-11-01 至 2026-10-31/);
  window.OBB.app.closeModal('obb-cpa-modal');

  // 切换下拉至 2027 新财年：渲染 2026-11-01 至 2027-10-31 与 FY2027 净额
  window.OBB.app.jmTaxSetYear(2027);
  const fy27Cpa = k.call('cfo.cpaExport', { bookId: 'jm-corp-3tx', year: 2027, asOfDate: '2026-11-25' });
  const taxHtml27 = byId.get('obb-tax-root').innerHTML;
  assert.equal(byId.get('jm-tax-year-sel').value, '2027');
  assert.match(taxHtml27, /2026-11-01 至 2027-10-31/);
  assert.equal(byId.get('jm-tax-rec-from').value, '2026-11-01');
  assert.equal(byId.get('jm-tax-rec-to').value, '2027-10-31');
  assert.ok(taxHtml27.includes(fmt(fy27Cpa.summary.netIncomeCents, { sign: fy27Cpa.summary.netIncomeCents < 0 })));
  assert.match(taxHtml27, /商务用车里程抵扣（1 次记录）/);

  // 3) Sample Kitchen Co 同构账本真值对账：默认打开报税页即精确展示 -$62,746.78
  const jkFixture = {
    schemaVersion: 2,
    bookId: 'biz_jk_corp',
    tables: {
      businesses: [{
        id: 'biz_jk_corp', name: 'Sample Kitchen Co', legal_name: 'Sample Kitchen Co Inc.',
        province: 'ON', country: 'CA', currency: 'CAD', gst_registered: 1,
        tax_method: 'regular', legal_form: 'corporation', gst_account: '888888888RT0001',
        fiscal_year_end_month: null, tax_filing_month: 10, gst_reporting_period: 'annual',
      }],
      accounts: [{ id: 'acc_td', business_id: 'biz_jk_corp', name: 'TD Chequing', type: 'chequing', opening_balance: 500000.00, balance: 184928.48, archived: 0 }],
      categories: [
        { id: 'cat_sales', name: 'Kitchen Sales', t2125_line: '8000', deductible: 0, itc_eligible: 0, meals_percent: null, is_system: 1 },
        { id: 'cat_supplies', name: 'Kitchen Supplies', t2125_line: '9130', deductible: 1, itc_eligible: 1, meals_percent: 100, is_system: 1 },
      ],
      contacts: [],
      transactions: [
        { id: 'tx_r1', account_id: 'acc_td', type: 'income', date: '2025-11-20', memo: 'Nov-Dec sales', review_status: 'confirmed' },
        { id: 'tx_e1', account_id: 'acc_td', type: 'expense', date: '2025-12-10', memo: 'Nov-Dec supplies', review_status: 'confirmed' },
        { id: 'tx_r2', account_id: 'acc_td', type: 'income', date: '2026-03-15', memo: 'Jan-Oct sales', review_status: 'confirmed' },
        { id: 'tx_e2', account_id: 'acc_td', type: 'expense', date: '2026-06-18', memo: 'Jan-Oct supplies', review_status: 'confirmed' },
        { id: 'tx_r3', account_id: 'acc_td', type: 'income', date: '2026-11-12', memo: 'Nov 2026 sales', review_status: 'confirmed' },
        { id: 'tx_e3', account_id: 'acc_td', type: 'expense', date: '2026-11-18', memo: 'Nov 2026 supplies', review_status: 'confirmed' },
      ],
      transaction_lines: [
        { id: 'l1', transaction_id: 'tx_r1', category_id: 'cat_sales', amount: 23735.00, tax_amount: 2000.00, itc_amount: 0.0, book_kind: 'operating' },
        { id: 'l2', transaction_id: 'tx_e1', category_id: 'cat_supplies', amount: 43613.16, tax_amount: 0.0, itc_amount: 2500.00, book_kind: 'operating' },
        { id: 'l3', transaction_id: 'tx_r2', category_id: 'cat_sales', amount: 48220.33, tax_amount: 4138.62, itc_amount: 0.0, book_kind: 'operating' },
        { id: 'l4', transaction_id: 'tx_e2', category_id: 'cat_supplies', amount: 91088.95, tax_amount: 0.0, itc_amount: 4860.85, book_kind: 'operating' },
        { id: 'l5', transaction_id: 'tx_r3', category_id: 'cat_sales', amount: 3451.33, tax_amount: 448.67, itc_amount: 0.0, book_kind: 'operating' },
        { id: 'l6', transaction_id: 'tx_e3', category_id: 'cat_supplies', amount: 173.41, tax_amount: 0.0, itc_amount: 22.54, book_kind: 'operating' },
      ],
      invoices: [], invoice_lines: [], merchant_rules: [],
    },
  };
  k.call('migrate.joshmoney', { bookId: 'jm-jk-parity', source: jkFixture, dryRun: false, deviceId: 'web', now: '2026-11-25T15:00:00Z' });
  k.call('book.update', { bookId: 'jm-jk-parity', changes: { profile: { onboarded: true } } });

  await window.OBB.app.switchBook('jm-jk-parity');
  window.OBB.app.switchTab('tax');
  const jkHtml26 = byId.get('obb-tax-root').innerHTML;
  assert.equal(byId.get('jm-tax-year-sel').value, '2026');
  assert.match(jkHtml26, /2025-11-01 至 2026-10-31/);
  assert.ok(jkHtml26.includes('-$62,746.78'), 'Sample Kitchen Co FY2026 税前净利润精确显示 -$62,746.78');
  assert.ok(jkHtml26.includes('$71,955.33'), '营业总收入精确显示 $71,955.33');
  assert.ok(jkHtml26.includes('$134,702.11'), '可抵扣总支出精确显示 $134,702.11');
  assert.ok(jkHtml26.includes('-$1,222.23'), 'GST/HST 净应退精确显示 -$1,222.23');

  window.OBB.app.jmTaxSetYear(2027);
  assert.ok(byId.get('obb-tax-root').innerHTML.includes('$3,277.92'), 'Sample Kitchen Co 切至 2027 新财年精确显示 $3,277.92');
});
