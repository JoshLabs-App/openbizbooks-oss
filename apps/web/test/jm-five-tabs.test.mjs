// 用途：原版 JoshMoney 5 标签回归测试（5 Tab 切换与 D-48 零静默写库、记账 3 子页与分类下钻、单根深链、非官方税包硬阻断、CA/US 报税内核对账与全端 Bibi 品牌联动）。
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
  const idbWrites = [];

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
      selectedOptions: [{ textContent: '软件与订阅' }],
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
          const ocM = a.match(/\bonclick=["']([^"']*)["']/);
          if (ocM) child.setAttribute('onclick', ocM[1]);
          byId.set(cid, child);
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
                put(val, key) { idbWrites.push(key); kvStore.set(key, val); queueMicrotask(() => tx.oncomplete?.()); },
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
  bodyEl.dataset.activeTab = 'home';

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
  return { byId, idbWrites };
}

test('JoshMoney 5-Tab 复原端到端回归：零静默写库、记账 3 子页、单根深链、非官方税包阻断与报税内核对账', async () => {
  const appHtml = fs.readFileSync(path.join(WEB_DIR, 'app.html'), 'utf8');
  const jmTabsCss = fs.readFileSync(path.join(WEB_DIR, 'src/jm-tabs.css'), 'utf8');
  const museShellCss = fs.readFileSync(path.join(WEB_DIR, 'src/muse-shell.css'), 'utf8');
  const wbViewsCss = fs.readFileSync(path.join(WEB_DIR, 'src/workbench-views.css'), 'utf8');

  const navTabs = [...appHtml.matchAll(/class="mobile-nav-item[^"]*"[^>]*data-tab="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(navTabs, ['home', 'ledger', 'invoices', 'tax']); // 工资并入「单据」，页内分段切换
  assert.equal([...appHtml.matchAll(/id="obb-invoicing"/g)].length, 1, '全局仅允许唯一 #obb-invoicing 单根');
  assert.equal([...appHtml.matchAll(/id="obb-payroll"/g)].length, 1, '全局仅允许唯一 #obb-payroll 单根');
  assert.equal([...appHtml.matchAll(/id="obb-tax-root"/g)].length, 1, '全局仅允许唯一 #obb-tax-root 单根');
  assert.match(appHtml, /id="muse-drawer-brand-avatar"[^>]*src="\.\/assets\/muse\/skin-d-thumb\.png"/, '侧滑抽屉品牌栏默认内置白瓷机器人头像');
  assert.match(jmTabsCss, /\.mobile-nav-item\s*\{[\s\S]*?min-height:\s*48px\s*!important/, '5 栏底栏触控高度 >= 48px');
  assert.match(jmTabsCss, /\.mobile-bottom-nav\s*\{[\s\S]*?padding-bottom:\s*max\(6px,\s*env\(safe-area-inset-bottom,\s*0px\)\)\s*!important/, '底栏仅保留系统安全区与 6px 紧凑底边距，不再叠加多余空白');
  assert.doesNotMatch(jmTabsCss, /body\.obb-android\s+\.mobile-bottom-nav/, '禁止为 Android 强行叠底 36px+ 额外空白');
  assert.match(jmTabsCss, /body:not\(\[data-active-tab="home"\]\)\s+#wb-bottom-bar[\s\S]*?display:\s*none\s*!important/, '非首页必须隐藏 AI 输入底栏');
  assert.match(museShellCss, /body:not\(\.keyboard-open\)\s+\.bottom-command-bar\s*\{\s*bottom:\s*var\(--nav-h,/, '未弹软键盘时输入栏始终贴紧底栏上方（聚焦 body.typing 不可下沉被遮挡）');
  assert.doesNotMatch(museShellCss, /body:not\(\.keyboard-open\):not\(\.typing\)\s+\.bottom-command-bar/, '禁止在仅聚焦输入（无软键盘）时回退硬编码 bottom 导致被底栏遮挡');
  assert.doesNotMatch(wbViewsCss, /body\.typing\s+\.bottom-command-bar/, '未弹软键盘时 body.typing 不得将输入栏压回 bottom:0');
  assert.match(jmTabsCss, /\.jm-log-sum-col\s*\{[\s\S]*?flex-direction:\s*column/, '记账明细三栏汇总强制纵向堆叠防折行');
  for (const page of ['index.html', 'developers.html', 'privacy.html', 'terms.html', 'support.html']) {
    const html = fs.readFileSync(path.join(WEB_DIR, page), 'utf8');
    assert.doesNotMatch(html, /concept-01-open-b/, `${page} 已移除旧几何 B 标志`);
    assert.doesNotMatch(html, /muse-icon-192\.png/, `${page} 已移除旧版紫光灵珠图标`);
    assert.match(html, /\.\/assets\/brand\/obb-app-icon\.svg/, `${page} 已切换为圆衡账印新品牌标志`);
    assert.match(html, /\.\/assets\/brand\/obb-favicon\.svg/, `${page} 已切换为圆衡账印新 Favicon`);
  }

  const { byId } = installDomEnv(appHtml);
  await import('../src/workbench.mjs');
  const { wb, fmt, toast, acctName } = await import('../src/wb-state.mjs');
  const { getCompanionSkin } = await import('../src/muse-shell.mjs');

  for (let i = 0; i < 50 && !wb.manifest; i += 1) await new Promise((r) => setTimeout(r, 15));
  assert.ok(wb.manifest && wb.k, 'WASM 内核已就绪');
  const k = wb.k;

  // 新内核科目中文名映射 & #obb-toast pointer-events 防阻断断言
  assert.equal(acctName('', 'Non-operating in (not on the tax return)'), '非经营收入（不进税表）');
  assert.equal(acctName('', 'Non-operating out (not on the tax return)'), '非经营支出（不进税表）');
  assert.equal(acctName('3100', 'Owner Contributions'), '老板投入 / 股东注资');
  assert.equal(acctName('3200', 'Owner Draws'), '老板提款 / 股东分红');
  let fadeCb = null;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => { if (ms >= 3000) fadeCb = fn; return origSetTimeout(fn, ms, ...rest); };
  try {
    toast('已全部确认入账（共 2 笔）。', 'ok');
    assert.equal(byId.get('obb-toast').style.pointerEvents, 'none', '纯状态提示不得拦截底层点击');
    toast('已入账 <button type="button">撤销</button>', 'ok');
    assert.equal(byId.get('obb-toast').style.pointerEvents, 'auto', '带交互按钮提示激活期允许点击');
    fadeCb?.();
    assert.equal(byId.get('obb-toast').style.pointerEvents, 'none', '提示淡出后必须重置 pointer-events:none');
    assert.equal(byId.get('obb-toast').style.opacity, '0');
  } finally {
    clearTimeout(byId.get('obb-toast')?._t);
    globalThis.setTimeout = origSetTimeout;
  }

  // 侧滑抽屉品牌栏皮肤联动
  window.OBB.app.setCompanionSkin('J');
  assert.equal(byId.get('muse-drawer-brand-avatar').getAttribute('src'), './assets/muse/skin-j-thumb.png');
  window.OBB.app.openMuseDrawer();
  assert.equal(byId.get('muse-drawer-brand-avatar').getAttribute('src'), './assets/muse/skin-j-thumb.png');
  assert.ok(byId.get('muse-drawer-brand-name').textContent.length > 0);
  window.OBB.app.closeMuseDrawer();
  window.OBB.app.setCompanionSkin('I');
  assert.equal(byId.get('muse-drawer-brand-avatar').getAttribute('src'), './assets/muse/skin-i-thumb.png');

  // ==================== 0. D-51 动态 3-5 栏 + 心安状态带 + 跨页呼吸主钮 + 默认白瓷机器人皮肤 + 切栏保留历史挂载 ====================
  localStorage.removeItem('obb_companion_skin_v3');
  assert.equal(getCompanionSkin().code, 'D', '默认同伴形象应为白瓷机器人 skin-d（旧默认 I / J 自动迁移）');
  window.OBB.app.setCompanionSkin('D');
  assert.equal(byId.get('muse-drawer-brand-avatar').getAttribute('src'), './assets/muse/skin-d-thumb.png');
  assert.equal(navTabs.length, 4, '底栏应为 4 个页签（今天 / 账本 / 单据 / 报税）加正中「交给 Bibi」，永不 6 栏；总览由心安状态带直达');
  assert.match(appHtml, /<section class="workbench-tab-panel active" id="pane-home">[\s\S]*?id="wb-peace-strip"/, '此刻 pane-home 应内嵌心安状态带 #wb-peace-strip');
  assert.match(appHtml, /<section class="workbench-tab-panel" id="pane-overview">[\s\S]*?id="jm-home-root"/, '总览 pane-overview 应挂载 JoshMoney 首页根');
  assert.match(appHtml, /id="obb-breathe-dock"/, '非首页应挂载跨页单指呼吸主钮 #obb-breathe-dock');
  assert.doesNotMatch(appHtml, /obb-colleague-overlay/, '独立 AI 浮层应已移除');
  assert.ok(byId.get('wb-command-input'), '首页应常驻输入栏 #wb-command-input');
  assert.ok(byId.get('wb-bottom-bar'), '输入底栏 #wb-bottom-bar 应存在');
  assert.match(byId.get('wb-peace-strip').innerHTML, /obb-peace-strip/, '心安状态带应已渲染并支持直达总览');
  assert.equal(byId.get('obb-breathe-dock').hidden, true, '首页本身应隐藏跨页呼吸主钮避免与底部输入栏重叠');
  window.OBB.app.switchTab('colleague');
  assert.equal(document.body.dataset.activeTab, 'home', '旧 colleague 深链应落到首页');
  window.OBB.app.switchTab('overview');
  assert.equal(byId.get('obb-breathe-dock').hidden, true, '悬浮头像已由底栏正中「交给 Bibi」取代，非首页也不再浮出旧呼吸钮');
  const overviewHtml = byId.get('jm-home-root').innerHTML;
  assert.match(overviewHtml, /jm-home-back-pill/, '总览页顶部应提供 1 秒返回此刻入口');
  assert.match(overviewHtml, /class="jm-home-fab jm-home-fab-cam"[\s\S]*?captureReceipt\(\)/, '总览右下应有拍小票悬浮钮');
  assert.match(overviewHtml, /class="jm-home-fab jm-home-fab-add"[\s\S]*?manual\.open\('expense'\)/, '总览右下应有记一笔悬浮钮');
  window.OBB.app.switchTab('home');
  assert.equal(document.body.dataset.activeTab, 'home', '切到总览再切回仍落在首页');
  assert.ok(byId.get('wb-colleague-layout'), '切栏返回后 AI 对话布局仍挂载（历史不丢）');

  // ==================== 1. 5-Tab 切换 & D-48 零静默写库 ====================
  k.call('book.create', {
    bookId: 'b-jm5-fresh', name: 'Maple Design Inc', country: 'CA', region: 'ON', currency: 'CAD',
    taxRegistered: true, openingBankCents: 200000, now: '2026-11-24T09:00:00Z',
  });
  k.call('book.update', { bookId: 'b-jm5-fresh', changes: { profile: { onboarded: true } } });
  await window.OBB.app.switchBook('b-jm5-fresh');

  const dbSnapBefore = Buffer.from(k.exportDb()).toString('base64');
  const enabledBefore = k.call('module.list', { bookId: 'b-jm5-fresh', enabledOnly: true }).modules.map((m) => m.moduleId);
  assert.equal(enabledBefore.includes('mod-invoicing'), false);
  assert.equal(enabledBefore.includes('mod-payroll'), false);

  for (const tab of ['home', 'overview', 'ledger', 'invoices', 'payroll', 'tax']) {
    window.OBB.app.switchTab(tab);
    assert.equal(document.body.dataset.activeTab, tab);
  }
  window.OBB.app.switchTab('invoices');
  window.OBB.app.jmInvOpenCreate();
  window.OBB.app.switchTab('payroll');
  window.OBB.app.jmPayOpenEmpNew();
  window.OBB.app.switchTab('home');

  const enabledAfterBrowse = k.call('module.list', { bookId: 'b-jm5-fresh', enabledOnly: true }).modules.map((m) => m.moduleId);
  assert.equal(enabledAfterBrowse.includes('mod-invoicing'), false, '浏览发票 Tab 与表单绝不静默安装 mod-invoicing');
  assert.equal(enabledAfterBrowse.includes('mod-payroll'), false, '浏览工资 Tab 与表单绝不静默安装 mod-payroll');
  assert.equal(Buffer.from(k.exportDb()).toString('base64'), dbSnapBefore, '纯浏览 5 个 Tab 与空编辑器必须 0 写库');

  window.OBB.app.switchTab('invoices');
  window.OBB.app.jmInvOpenCreate();
  byId.get('jm-inv-customer').value = 'Northwind Studio';
  byId.get('jm-inv-ldesc-0').value = '品牌网站设计';
  byId.get('jm-inv-lprice-0').value = '1200.00';
  window.OBB.app.jmInvSubmit(false);
  const enabledAfterSaveInv = k.call('module.list', { bookId: 'b-jm5-fresh', enabledOnly: true }).modules.map((m) => m.moduleId);
  assert.equal(enabledAfterSaveInv.includes('mod-invoicing'), true, '显式保存发票时懒安装 mod-invoicing');
  assert.match(byId.get('obb-invoicing').innerHTML, /Northwind Studio/);

  // ==================== 2. 记账 Tab 3 子页与真实分类对象过滤 ====================
  const nowDt = new Date();
  const curY = nowDt.getFullYear();
  const curM = nowDt.getMonth() + 1;
  const curYm = `${curY}-${String(curM).padStart(2, '0')}`;
  const prevY = curM === 1 ? curY - 1 : curY;
  const prevM = curM === 1 ? 12 : curM - 1;
  const prevYm = `${prevY}-${String(prevM).padStart(2, '0')}`;
  const postTool = (name, args, targetBook = 'b-jm5-fresh') => {
    const p = k.call('tools.call', {
      bookId: targetBook, name, arguments: args,
      callerOrigin: { type: 'in_app_owner', actor_id: 'owner' }, deviceId: 'web', now: `${curYm}-24T10:00:00Z`,
    });
    if (p.proposalId) {
      k.call('tools.call', {
        bookId: targetBook, name: 'resolve_proposal',
        arguments: { proposal_id: p.proposalId, decision: 'approve' },
        callerOrigin: { type: 'in_app_owner', actor_id: 'owner' }, deviceId: 'web', now: `${curYm}-24T10:01:00Z`,
      });
    }
    return p;
  };
  postTool('propose_income_or_payment', { idempotency_key: 'jm5-inc-1', customer_or_source: 'Acme Corp', amount: '5650.00', date: `${curYm}-10`, tax_code: 'HST_ON_13', payment_account: '1000', revenue_account: '4000' });
  postTool('propose_expense', { idempotency_key: 'jm5-exp-1', merchant: 'Figma Inc', description: 'Figma Inc', amount: '226.00', date: `${curYm}-12`, expense_account: '8811', tax_code: 'HST_ON_13', payment_account: '1000' });
  postTool('propose_expense', { idempotency_key: 'jm5-exp-2', merchant: 'Bell Fiber', description: 'Bell Fiber', amount: '113.00', date: `${curYm}-15`, expense_account: '9220', tax_code: 'HST_ON_13', payment_account: '1000' });
  postTool('propose_expense', { idempotency_key: 'jm5-exp-prev', merchant: 'Past Month Vendor', description: 'Past Month Vendor', amount: '90.00', date: `${prevYm}-15`, expense_account: '8810', payment_account: '1000' });

  window.OBB.app.installCapsule('mod-recurring');
  postTool('propose_recurring_or_bill', { idempotency_key: 'jm5-bill-1', doc_type: 'bill', vendor: 'Toronto Hydro', amount: '150.00', date: `${curYm}-20`, due_date: `${curYm}-28`, expense_account: '9220' });

  window.OBB.app.switchTab('ledger');
  assert.equal(byId.get('jm-log-entries-pane').hidden, false, '记账默认激活「明细」子页');
  const entriesHdrHtml = byId.get('jm-log-entries-header').innerHTML;
  assert.match(entriesHdrHtml, new RegExp(`${curY}\\s*年\\s*${curM}\\s*月`), '明细默认选中当前自然月');
  assert.match(entriesHdrHtml, /月收入[\s\S]*月支出[\s\S]*月结余/);
  assert.match(entriesHdrHtml, new RegExp(`class="jm-chip active"[^>]*>${curM}月<`), '明细默认激活当月筹码');
  assert.doesNotMatch(entriesHdrHtml, /class="jm-chip active"[^>]*>全年</, '明细默认不得激活全年筹码');
  const txHtml = byId.get('wb-tx-list').innerHTML;
  assert.match(txHtml, /Figma Inc/, '明细默认显示当月支出流水');
  assert.match(txHtml, /\$5,650\.00/, '明细默认显示当月收入流水');
  assert.doesNotMatch(txHtml, /Past Month Vendor/, '明细默认当月不混入上月流水');
  assert.match(txHtml, /jm-grouped-card[\s\S]*jm-tx-badge/, '明细列表使用原生分组卡片与方向图标徽章');
  assert.match(txHtml, /jm-tx-taxnote">含税 /, '含税分录在副标题里用税额蓝写出税额（界面精修：取代右端「税」小标）');
  assert.match(txHtml, /Toronto Hydro[\s\S]*挂账未付/, '未付账单以挂账虚影行混排展示');

  window.OBB.app.jmLogSetMonth(0);
  assert.match(byId.get('wb-tx-list').innerHTML, new RegExp(`${curY}年${curM}月`), '切到全年后明细列表包含 YYYY年M月 分组头');
  window.OBB.app.jmLogSetMonth(curM);

  window.OBB.app.jmLogToggleType('expense');
  assert.doesNotMatch(byId.get('wb-tx-list').innerHTML, /Acme Corp/, '点击总支出筛选后隐藏收入行');
  window.OBB.app.jmLogToggleType('expense');

  window.OBB.app.jmLogSwitchSubTab('overview');
  assert.equal(byId.get('jm-log-overview-pane').hidden, false);
  const ovHtml = byId.get('jm-log-overview-core').innerHTML;
  assert.match(ovHtml, /<svg\b[\s\S]*linearGradient[\s\S]*d="M[\d.,]+C[\s\S]*三年对比/, '总览页默认渲染平滑单调样条曲线与渐变面积图及三年对比曲线');
  window.OBB.app.jmOvSetChartMode('bar');
  assert.match(byId.get('jm-log-overview-core').innerHTML, /收支对比柱状图/, '支持一键切换为柱状图');
  window.OBB.app.jmOvSetChartMode('curve');
  window.OBB.app.jmOvToggleMask();
  assert.equal(localStorage.getItem('obb_jm_amount_mask_v1'), '1');
  assert.match(byId.get('jm-log-overview-core').innerHTML, /••••/, '开启隐私小眼睛后金额遮罩为 ••••');
  window.OBB.app.jmOvToggleMask();
  assert.equal(localStorage.getItem('obb_jm_amount_mask_v1'), '0');
  window.OBB.app.openAccountBalancesModal();
  assert.match(byId.get('obb-acct-balances').innerHTML, /账户余额一览[\s\S]*#1000/);
  window.OBB.app.closeModal('obb-acct-balances');

  window.OBB.app.jmLogSwitchSubTab('categories');
  assert.equal(byId.get('jm-log-categories-pane').hidden, false);
  const catHtml = byId.get('jm-log-categories-pane').innerHTML;
  assert.match(catHtml, new RegExp(`${curY}\\s*年\\s*${curM}\\s*月`), '分类默认选中当前自然月');
  assert.match(catHtml, /月收入[\s\S]*月支出[\s\S]*月结余/);
  assert.match(catHtml, new RegExp(`class="jm-chip active"[^>]*>${curM}月<`), '分类默认激活当月筹码');
  assert.doesNotMatch(catHtml, /class="jm-chip active"[^>]*>全年</, '分类默认不得激活全年筹码');
  assert.match(catHtml, /支出分类[\s\S]*ch-donut[\s\S]*收入分类/, '分类页包含环形占比图与收支分类列表');
  assert.doesNotMatch(catHtml, /Past Month Vendor|广告推广/, '分类默认当月不混入上月专属分类 8810');
  window.OBB.app.jmCatDrill({ code: '8811', name: 'Software & Subscriptions', date_from: `${curYm}-01`, date_to: `${curYm}-28` });
  assert.equal(byId.get('jm-log-entries-pane').hidden, false, '点击分类行自动跳回明细并带上科目过滤');
  assert.equal(byId.get('wb-drill-chip').hidden, false);
  assert.match(byId.get('wb-tx-list').innerHTML, /Figma Inc/, '分类下钻保留目标科目 8811 流水');
  assert.doesNotMatch(byId.get('wb-tx-list').innerHTML, /Bell Fiber/, '分类下钻过滤掉非 8811 流水');
  window.OBB.app.drill(null);

  // ==================== 3. 发票 & 工资 单根与深链兼容 ====================
  window.OBB.app.openInvoicesWorkspace('list');
  assert.equal(document.body.dataset.activeTab, 'invoices');
  assert.match(byId.get('obb-invoicing').innerHTML, /jmInvSwitchTab\('invoices'\)/);
  assert.doesNotMatch(byId.get('obb-invoicing').innerHTML, /合同报价/, '单据页不再重复放「合同报价」入口（工具箱里有，见 docs/UI-QA.md）');
  window.OBB.app.closeModal('obb-invoicing');
  assert.equal(byId.get('obb-invoicing').hidden, false, 'closeModal 不得误隐藏内嵌单根 #obb-invoicing');

  window.OBB.app.openPayrollModal('yearend');
  assert.equal(document.body.dataset.activeTab, 'payroll');
  assert.match(byId.get('obb-payroll').innerHTML, /T4/);
  window.OBB.app.closeModal('obb-payroll');
  assert.equal(byId.get('obb-payroll').hidden, false, 'closeModal 不得误隐藏内嵌单根 #obb-payroll');

  // ==================== 4. 非官方税包（JP）未装 mod-payroll 时亦硬阻断 ====================
  k.call('book.create', {
    bookId: 'b-jm5-jp', name: 'Kyoto Craft', country: 'JP', region: '26', currency: 'JPY',
    taxRegistered: true, openingBankCents: 500000, now: '2026-11-24T11:00:00Z',
  });
  k.call('book.update', { bookId: 'b-jm5-jp', changes: { profile: { onboarded: true } } });
  await window.OBB.app.switchBook('b-jm5-jp');

  // 空当月账本切入后，明细与分类仍默认停留在当月，不回退到全年
  window.OBB.app.switchTab('ledger');
  window.OBB.app.jmLogSwitchSubTab('entries');
  assert.match(byId.get('jm-log-entries-header').innerHTML, new RegExp(`class="jm-chip active"[^>]*>${curM}月<`), '空当月账本明细仍默认激活当月筹码');
  window.OBB.app.jmLogSwitchSubTab('categories');
  assert.match(byId.get('jm-log-categories-pane').innerHTML, new RegExp(`class="jm-chip active"[^>]*>${curM}月<`), '空当月账本分类仍默认激活当月筹码');
  window.OBB.app.jmLogSwitchSubTab('entries');

  window.OBB.app.switchTab('payroll');
  window.OBB.app.jmPaySwitchTab('runs');
  const jpPayHtml = byId.get('obb-payroll').innerHTML;
  assert.match(jpPayHtml, /非官方参考模板/);
  assert.match(jpPayHtml, /disabled[^>]*onclick="window\.OBB\.app\.jmPayOpenRunNew\(/);
  assert.doesNotMatch(jpPayHtml, /class="jm-fab"/);
  window.OBB.app.jmPaySwitchTab('employees');
  assert.match(byId.get('obb-payroll').innerHTML, /disabled[^>]*onclick="window\.OBB\.app\.jmPayOpenEmpNew\(\)"/);

  window.OBB.app.jmPayOpenEmpNew();
  window.OBB.app.jmPaySaveEmp();
  window.OBB.app.jmPayOpenRunNew();
  window.OBB.app.jmPaySubmitRun(false);
  const jpMods = k.call('module.list', { bookId: 'b-jm5-jp', enabledOnly: true }).modules.map((m) => m.moduleId);
  assert.equal(jpMods.includes('mod-payroll'), false, '非官方税包拦截所有发薪保存且绝不安装 mod-payroll');

  window.OBB.app.switchTab('tax');
  assert.match(byId.get('obb-tax-root').innerHTML, /通用报税/);

  // ==================== 5. 报税 Tab（CA-ON 简易法 & US 1099-NEC）内核真值对账 ====================
  await window.OBB.app.switchBook('b-jm5-fresh');
  window.OBB.app.installCapsule('mod-mileage');
  postTool('propose_mileage_trip', { idempotency_key: 'jm5-mile-1', date: `${curYm}-18`, distance: 50, purpose: '拜访客户 Northwind' });

  window.OBB.app.switchTab('tax');
  window.OBB.app.jmTaxSetYear(curY);

  const cpa = k.call('cfo.cpaExport', { bookId: 'b-jm5-fresh', year: curY });
  const qvr = k.call('cfo.whatIf', { bookId: 'b-jm5-fresh', scenario: 'compare_gst_quick_vs_regular', year: curY });
  const taxHtml = byId.get('obb-tax-root').innerHTML;

  assert.match(taxHtml, /报税简报/);
  assert.ok(taxHtml.includes(fmt(cpa.summary.netIncomeCents, { sign: cpa.summary.netIncomeCents < 0 })), '净利润英雄卡与 cpaExport.summary.netIncomeCents 精确一致');
  assert.ok(taxHtml.includes(fmt(cpa.summary.revenueCents)), '总收入与 cpaExport.summary.revenueCents 精确一致');
  assert.ok(taxHtml.includes(fmt(cpa.summary.expenseCents)), '总支出与 cpaExport.summary.expenseCents 精确一致');
  assert.ok(qvr.regularPayableCents > 0 && qvr.quickPayableCents > 0, 'GST/HST 常规法与简易法应付税额均为正数');
  assert.ok(taxHtml.includes(fmt(qvr.regularPayableCents)), 'GST/HST 常规法净应缴精确对齐 regularPayableCents');
  assert.ok(taxHtml.includes(fmt(qvr.quickPayableCents)), 'GST/HST 简易法净应缴精确对齐 quickPayableCents');
  assert.match(taxHtml, /里程抵扣[\s\S]*记里程/);
  window.OBB.app.jmTaxPreviewFile(0);
  assert.match(byId.get('obb-doc-preview').innerHTML, /下载文件/);
  window.OBB.app.closeModal('obb-doc-preview');

  // US 1099-NEC 独立承揽商付款金额（paidCents）与税号脱敏对账
  k.call('book.create', {
    bookId: 'b-jm5-us', name: 'Austin Studio LLC', country: 'US', region: 'TX', currency: 'USD',
    taxRegistered: false, openingBankCents: 800000, now: '2026-11-24T12:00:00Z',
  });
  k.call('book.update', { bookId: 'b-jm5-us', changes: { profile: { onboarded: true } } });
  k.call('contact.upsert', {
    bookId: 'b-jm5-us', name: 'Jane Contractor', role: 'contractor', isContractor: true,
    taxId: '123-45-6789', deviceId: 'web', now: '2026-11-24T12:05:00Z',
  });
  postTool('propose_expense', {
    idempotency_key: 'jm5-us-sub-1', merchant: 'Jane Contractor', description: 'UI Contracting',
    amount: '2500.00', date: '2026-11-16', expense_account: '9110', payment_account: '1000',
  }, 'b-jm5-us');
  await window.OBB.app.switchBook('b-jm5-us');
  window.OBB.app.switchTab('tax');
  const usTaxHtml = byId.get('obb-tax-root').innerHTML;
  assert.match(usTaxHtml, /1099-NEC[\s\S]*Jane Contractor[\s\S]*\(\*\*\*-\*\*\*-789\)[\s\S]*\$2,500\.00/, 'US 1099-NEC 准确渲染 paidCents $2,500.00 且脱敏税号');
  assert.doesNotMatch(usTaxHtml, /123-45-6789/, '严禁泄漏明文 SSN/EIN');

  k.call('book.create', {
    bookId: 'b-jm5-unreg', name: 'Solo Freelancer', country: 'CA', region: 'ON', currency: 'CAD',
    taxRegistered: false, openingBankCents: 50000, now: '2026-11-24T12:10:00Z',
  });
  k.call('book.update', { bookId: 'b-jm5-unreg', changes: { profile: { onboarded: true } } });
  await window.OBB.app.switchBook('b-jm5-unreg');
  window.OBB.app.switchTab('tax');
  assert.match(byId.get('obb-tax-root').innerHTML, /\$30,000/, '未注册税号的 CA 账本展示滚动四季度 $30k 门槛进度');
  await window.OBB.app.switchBook('b-jm5-fresh');
  window.OBB.app.switchTab('tax');
  window.OBB.app.openCpaHandoverModal(curY);
  assert.match(byId.get('obb-cpa-modal').innerHTML, new RegExp(String(curY)));
  window.OBB.app.closeModal('obb-cpa-modal');
});

test('charts.mjs 单调三次样条平滑曲线、环形图与 icons.js 快捷图标全覆盖', async () => {
  const { smoothPath, smoothAreaPath, dualTrendCurveChart, multiSeriesCurveChart, sparkCurveSvg, donutRingSvg } = await import('../src/charts.mjs');
  const d = smoothPath([[0, 100], [50, 100], [100, 20], [150, 100]]);
  assert.match(d, /^M0\.0,100\.0(?:C[\d.,\s-]+)+$/, 'smoothPath 输出平滑三次贝塞尔路径');
  // Monotone clamp check: flat segment [0,100]->[50,100] must keep control point y at 100.0 (zero overshoot)
  assert.match(d, /^M0\.0,100\.0C16\.7,100\.0 33\.3,100\.0 50\.0,100\.0/, '平段零过冲');
  const area = smoothAreaPath([[0, 80], [50, 40], [100, 60]], 100);
  assert.match(area, /L100\.0,100\.0L0\.0,100\.0Z$/);
  const dual = dualTrendCurveChart([
    { label: '1月', incomeCents: 120000, expenseCents: 40000 },
    { label: '2月', incomeCents: 240000, expenseCents: 90000 },
  ]);
  assert.match(dual, /linearGradient[\s\S]*stroke="var\(--expense-solid\)"[\s\S]*stroke="var\(--income-solid\)"/);
  const y3 = multiSeriesCurveChart([
    { year: 2026, points: [0, 10000, 25000, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    { year: 2025, points: [0, 5000, 12000, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    { year: 2024, points: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  ]);
  assert.match(y3, /linearGradient[\s\S]*d="M[\d.,]+C/);
  const spark = sparkCurveSvg([{ label: '10月', value: 12000 }, { label: '11月', value: 45000 }]);
  assert.match(spark, /ch-spark[\s\S]*linearGradient/);
  const donut = donutRingSvg([{ label: '办公', cents: 6000, colorVar: 'var(--expense-solid)' }, { label: '差旅', cents: 4000, colorVar: 'var(--tax-solid)' }], { centerLabel: '总支出', centerValue: '$100' });
  assert.match(donut, /ch-donut[\s\S]*总支出[\s\S]*\$100/);

  // Verify icons.js defines all 6 launcher icons + curve/direction icons without fallback
  const iconsCode = fs.readFileSync(path.join(WEB_DIR, 'src/icons.js'), 'utf8');
  for (const k of ['cloud', 'sliders', 'wallet', 'briefcase', 'calendar', 'truck', 'chevron-left', 'chevron-right', 'chevron-down', 'eye', 'eye-off', 'trend-up', 'bar-chart', 'receipt', 'arrow-up', 'arrow-down']) {
    assert.ok(iconsCode.includes(`'${k}':`), `icons.js 必须定义 ${k} 矢量图标`);
  }
});
