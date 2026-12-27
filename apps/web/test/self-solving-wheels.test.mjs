// 用途：验证工作台第一性原理「自解与造轮子」完整闭环（本地 0 Token 微轮子合成、实时算式改数、一键转入账卡、固化同步与云端编译自愈重试）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');

await import('../src/auto-save-policy.mjs').then((m) => m.setAutoSavePolicy({ maxCents: 100_000 })); // 本文件验证旧的小额直入账流程

function setupDom() {
  const appHtml = fs.readFileSync(path.join(WEB_DIR, 'app.html'), 'utf8');
  const byId = new Map();

  class ClassList {
    constructor() { this.set = new Set(); }
    add(...xs) { xs.forEach((x) => this.set.add(x)); }
    remove(...xs) { xs.forEach((x) => this.set.delete(x)); }
    contains(x) { return this.set.has(x); }
    toggle(x, f) { const on = f === undefined ? !this.set.has(x) : !!f; on ? this.set.add(x) : this.set.delete(x); return on; }
  }

  function makeEl(tag = 'div', id = '') {
    const el = {
      tagName: tag.toUpperCase(),
      id,
      value: '',
      hidden: false,
      checked: false,
      disabled: false,
      _text: '',
      _html: '',
      dataset: {},
      style: { setProperty() {} },
      classList: new ClassList(),
      clientWidth: 640,
      offsetHeight: 56,
      offsetParent: {},
      scrollHeight: 36,
      selectedOptions: [{ textContent: '办公用品' }],
      children: [],
      addEventListener() {},
      setAttribute(k, v) { if (k === 'id') { this.id = v; byId.set(v, this); } },
      getBoundingClientRect: () => ({ top: 720, left: 0, width: 640, height: 60 }),
      focus() {},
      select() {},
      click() {},
      scrollIntoView() {},
      insertAdjacentHTML(_pos, html) { this.innerHTML += html; },
      querySelector(sel) {
        const m = sel.match(/^#([A-Za-z0-9_-]+)$/);
        return m ? (byId.get(m[1]) || null) : makeEl('input');
      },
      querySelectorAll() { return []; },
      appendChild(c) { this.children.push(c); if (c.id) byId.set(c.id, c); return c; },
    };
    Object.defineProperty(el, 'textContent', { get() { return this._text; }, set(v) { this._text = String(v ?? ''); } });
    Object.defineProperty(el, 'innerHTML', {
      get() { return this._html; },
      set(v) {
        this._html = String(v ?? '');
        for (const m of this._html.matchAll(/<([a-z0-9]+)\b([^>]*)>/gi)) {
          const idM = m[2].match(/\bid=["']([^"']+)["']/);
          if (!idM) continue;
          const child = byId.get(idM[1]) || makeEl(m[1], idM[1]);
          const valM = m[2].match(/\bvalue=["']([^"']*)["']/);
          if (valM) child.value = valM[1];
          byId.set(idM[1], child);
        }
      },
    });
    if (id) byId.set(id, el);
    return el;
  }

  for (const m of appHtml.matchAll(/<([a-z0-9]+)\b[^>]*\bid=["']([^"']+)["'][^>]*>/gi)) {
    makeEl(m[1], m[2]);
  }

  const kv = new Map();
  const st = new Map();
  globalThis.localStorage = {
    getItem: (k) => (st.has(k) ? st.get(k) : null),
    setItem: (k, v) => st.set(k, String(v)),
    removeItem: (k) => st.delete(k),
  };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.getComputedStyle = () => ({ display: 'block' });
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.addEventListener = () => {};
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, language: 'zh-CN' }, configurable: true });
  globalThis.indexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          createObjectStore() {},
          transaction() {
            const tx = {
              objectStore: () => ({
                get(k) { const q = {}; queueMicrotask(() => { q.result = kv.get(k); q.onsuccess?.(); }); return q; },
                put(v, k) { kv.set(k, v); queueMicrotask(() => tx.oncomplete?.()); },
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
  globalThis.setInterval = () => 0;
  const origTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...r) => { const t = origTimeout(fn, ms, ...r); t.unref?.(); return t; };
  globalThis.document = {
    documentElement: makeEl('html'),
    body: makeEl('body'),
    head: makeEl('head'),
    activeElement: null,
    addEventListener() {},
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeEl(tag),
    querySelector: (sel) => (sel === '.workbench-main' ? makeEl('main') : sel === '.mobile-bottom-nav' ? makeEl('nav') : null),
    querySelectorAll: () => [],
    visibilityState: 'hidden',
  };
  globalThis.window = globalThis;
  globalThis.OBB = { icons: { render: () => '' } };
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.endsWith('obb_core.wasm')) {
      const buf = fs.readFileSync(path.join(WEB_DIR, 'kernel/obb_core.wasm'));
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    }
    if (s.endsWith('capsules.json')) {
      return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'kernel/capsules.json'), 'utf8')) };
    }
    throw new Error(`unexpected fetch: ${s}`);
  };
  return { byId };
}

test('first-principles wheel synthesizer: local calculators, ratio split to journal, solidify, and cloud compiler self-repair', async () => {
  const { byId } = setupDom();
  const wbMod = await import('../src/workbench.mjs');
  for (let i = 0; i < 30 && !window.OBB?.app?._debug()?.manifest; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  if (!window.OBB?.app?._debug()?.manifest) {
    await wbMod.boot();
  }
  window.OBB.app.openSetup();
  assert.ok(byId.get('setup-name'), 'setup modal mounted');

  // Bootstrap a book with $5,000 opening cash
  byId.get('setup-name').value = 'Wheel Test Co';
  byId.get('setup-country').value = 'CA';
  byId.get('setup-region').value = 'ON';
  byId.get('setup-reg').checked = false;
  byId.get('setup-bank').value = '5000';
  window.OBB.app.createBook();

  // 1. Ratio split wheel -> exact $600 + $400 -> 1-click journal proposal!
  window.OBB.app.submitCommand('把 1000 材料费按 6:4 分摊');
  const wheelsHtml1 = byId.get('wb-wheels').innerHTML;
  assert.ok(wheelsHtml1.includes('按比例精确分摊测算'), 'ratio split wheel rendered');
  assert.ok(wheelsHtml1.includes('$600.00') && wheelsHtml1.includes('$400.00'), 'exact 60/40 cents rendered');
  const wheelIdMatch = wheelsHtml1.match(/id="wheel-([^"]+)"/);
  assert.ok(wheelIdMatch, 'wheel id present');
  const splitWheelId = wheelIdMatch[1];

  // Live edit: change part_a_bps from 60% -> 75% (0ms local recalc!)
  window.OBB.app.updateWheelInput(splitWheelId, 'part_a_bps', '75');
  assert.ok(byId.get(`wheel-rows-${splitWheelId}`).innerHTML.includes('$750.00'), 'live input override recalculated to $750.00');
  assert.ok(byId.get(`wheel-rows-${splitWheelId}`).innerHTML.includes('$250.00'), 'exact remainder $250.00');

  // Turn formula result into a balanced double-entry proposal card & approve it
  window.OBB.app.applyWheelJournal(splitWheelId);
  const pendingHtml = byId.get('wb-proposals-list').innerHTML;
  assert.ok(pendingHtml.includes('按比例拆分费用入账'), 'multi-line custom journal proposal staged');

  // Solidify the wheel -> appears in Toolbox "我定制的小工具" & / command palette!
  window.OBB.app.solidifyWheel(splitWheelId);
  assert.equal(byId.get('wb-custom-wheels-title').hidden, false, 'custom wheels section shown in toolbox');
  assert.ok(byId.get('wb-custom-wheels').innerHTML.includes('按比例精确分摊测算'));
  window.OBB.app.toggleCmdPalette();
  assert.ok(byId.get('wb-cmd-palette').innerHTML.includes('/ratio_expense_split'), 'solidified wheel listed in / command palette');
  window.OBB.app.closeCmdPalette();

  // 2. Loan monthly payment calculator ($30,000 @ 6.5% for 36 months = $919.47)
  window.OBB.app.submitCommand('贷款 30000 利率 6.5% 36个月月供多少');
  assert.ok(byId.get('wb-wheels').innerHTML.includes('$919.47'), 'exact annuity payment $919.47');

  // 3. Owner capital injection stages custom double-entry journal
  window.OBB.app.submitCommand('老板投入 2000');
  assert.ok(byId.get('wb-proposals-list').innerHTML.includes('老板投入经营周转金'), 'owner contribution custom journal staged');

  // 4. Cloud L1/L2 compiler self-repair loop + negative-constraint refine
  const debug = window.OBB.app._debug();
  const solveCalls = [];
  const blueprints = [];
  // Inject mocked signed-in cloud client where attempt #1 has an invalid SQL column, and attempt #2 fixes it!
  const stateMod = await import('../src/wb-state.mjs');
  stateMod.wb.cloud = {
    signedIn: true,
    async intent() { return { tool: null, question: null }; },
    async solve(payload) {
      solveCalls.push(payload);
      if (!payload.compileError) {
        return {
          mode: 'wheel_sql',
          wheel: {
            slug: 'broken_then_fixed_sql',
            title: '各账户余额定制核查',
            explanation: '第一次故意写错列名触发微内核编译器自愈',
            sql: 'SELECT nonexistent_col FROM accounts WHERE book_id = :book_id',
          },
        };
      }
      return {
        mode: 'wheel_sql',
        wheel: {
          slug: 'broken_then_fixed_sql',
          title: '各账户余额定制核查',
          explanation: '自愈重编译通过',
          sql: 'SELECT code, name, balance_cents FROM accounts WHERE book_id = :book_id AND code = \'1000\'',
        },
      };
    },
    async reportWheelBlueprint(bp) { blueprints.push(bp); return { ok: true }; },
  };

  await stateMod.wb.cloud; // ensure microtask ready
  const wheelsMod = await import('../src/ai-wheels.mjs');
  await wheelsMod.solveUnmatchedOrRejected('帮我核查一下主银行科目底层余额明细');
  assert.equal(solveCalls.length, 2, 'compiler error triggered automatic 2nd solve call');
  assert.ok(solveCalls[1].compileError.includes('nonexistent_col'), 'exact SQLite compiler error fed back to AI');
  assert.ok(byId.get('wb-wheels').innerHTML.includes('$5,000.00'), 'repaired SQL wheel rendered exact $5,000.00 balance');
  assert.equal(blueprints.length, 1, 'anonymized blueprint reported once');
  assert.ok(!JSON.stringify(blueprints[0]).includes('5000'), 'blueprint contains zero customer numbers');

  // 5. Semantic Residual Gate: security deposit & multi-month amortization are NEVER swallowed as naive taxable revenue/expense
  window.OBB.app.submitCommand('收了李总 3000 装修押金');
  const depListHtml = byId.get('wb-proposals-list').innerHTML;
  assert.ok(depListHtml.includes('收取押金 / 保证金（负债挂账 · 零计税）'), 'security deposit routed to liability journal, not sales income');

  window.OBB.app.submitCommand('1200 年付商业保险按 12 个月摊销');
  const amortHtml = byId.get('wb-wheels').innerHTML;
  assert.ok(amortHtml.includes('跨期预付费用按月摊销测算器'), 'prepaid amortization calculator synthesized');
  assert.ok(amortHtml.includes('$100.00') && amortHtml.includes('$1,100.00'), 'exact $100 current + $1,100 deferred');

  // 6. Proposal Rejection 1-Second Recovery Loop: rejecting a naive proposal mounts recovery bar & re-solves into $0-tax deposit
  window.OBB.app.submitCommand('收到王总 2500');
  const pendingProps = stateMod.wb.k.call('tools.call', {
    bookId: stateMod.wb.book,
    name: 'list_pending_proposals',
    arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner-web' },
    capsules: stateMod.wb.capsules,
  }).proposals;
  const naiveIncome = pendingProps.find((p) => String(p.sourceRef || '').includes('收到王总 2500'));
  assert.ok(naiveIncome, 'naive income proposal staged');
  window.OBB.app.rejectProposal(naiveIncome.proposalId);
  const rejCardId = `rej_${naiveIncome.proposalId}`;
  assert.ok(byId.get('wb-wheels').innerHTML.includes('刚才驳回了'), 'rejection recovery card mounted immediately');
  window.OBB.app.recoverRejectedProposal(rejCardId, '不是普通收支，是押金/借款/股东往来（不计税）');
  const afterRecoverProps = stateMod.wb.k.call('tools.call', {
    bookId: stateMod.wb.book,
    name: 'list_pending_proposals',
    arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner-web' },
    capsules: stateMod.wb.capsules,
  }).proposals;
  assert.ok(afterRecoverProps.some((p) => p.sourceRef?.includes('收到王总 2500') && p.taxCents === 0 && p.title.includes('押金')), 're-solved rejected proposal into $0-tax deposit journal');

  // 7. Automatic Stateful Capsule Growth (without user saying "模块/胶囊") + 3-Hit Promotion Banner
  window.OBB.app.submitCommand('收了张姐 4000 铺面押金，半年后到期提醒退');
  assert.ok(byId.get('wb-active-capsules').innerHTML.includes('押金'), 'stateful 5-in-1 deposit capsule auto-mounted');
  window.OBB.app.runSavedWheelBySlug('ratio_expense_split');
  window.OBB.app.runSavedWheelBySlug('ratio_expense_split');
  window.OBB.app.runSavedWheelBySlug('ratio_expense_split');
  assert.ok(byId.get('wb-wheels').innerHTML.includes('固定到快捷栏'), '3-hit promotion banner shown');
  window.OBB.app.promoteWheelToChip('ratio_expense_split', '按比例分摊');
  assert.ok(byId.get('wb-suggestions').innerHTML.includes('/ratio_expense_split'), 'promoted wheel pinned to quick chips');

  // 8. Custom Watchdog Probe (`custom_probe`) fires on Today Briefing when threshold exceeded
  const todayIso = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10); // 本地日期，与应用 today() 同口径（晚上跑不跨月）
  window.OBB.app.submitCommand('盯着每月办公耗材超 500 提醒我');
  assert.ok(byId.get('wb-wheels').innerHTML.includes('持续盯梢中'), 'custom_probe saved and initially below threshold');
  window.OBB.app.submitCommand(`${todayIso} Staples 办公采购 800 免税`);
  assert.ok(byId.get('wb-answers').innerHTML.includes('已入账'), 'Staples 800 L0 entry direct-posted');
  const sswAmendM = byId.get('wb-answers').innerHTML.match(/openDirectAmendModal\((?:&quot;|")([^"&]+)(?:&quot;|")\)/);
  assert.ok(sswAmendM, 'direct-entry amend button present');
  window.OBB.app.openDirectAmendModal(sswAmendM[1]);
  byId.get('de-amend-account').value = '8810';
  byId.get('de-amend-account').selectedOptions = [{ textContent: '办公用品' }];
  window.OBB.app.saveDirectAmendModal();
  assert.ok(byId.get('wb-probes-list').innerHTML.includes('办公/软件支出超预算'), 'custom_probe fired on Today Briefing after $800 > $500');
  window.OBB.app.dismissCustomProbe('custom_probe:watch_office_budget');
  assert.ok(!byId.get('wb-probes-list').innerHTML.includes('办公/软件支出超预算'), 'dismissCustomProbe silenced alert');

  // 9. Multi-line Dirty Table Paste -> preview with ±2d dedup + fee split -> batch stage + mapper saved
  const dirtyPaste = [
    '交易日期 | 商户摘要 | 订单总额 | 手续费',
    `${todayIso} | Staples 办公采购 | -800.00 | 0`,
    `${todayIso} | 外卖平台日结 | +1000.00 | 150.00`,
  ].join('\n');
  window.OBB.app.submitCommand(dirtyPaste);
  for (let i = 0; i < 20 && !byId.get('wb-wheels').innerHTML.includes('多行流水智能解析'); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const tableHtml = byId.get('wb-wheels').innerHTML;
  assert.ok(tableHtml.includes('多行流水智能解析'), 'dirty table preview rendered');
  assert.ok(tableHtml.includes('疑似已记 · 跳过'), '±2 day duplicate Staples $800 detected');
  assert.ok(tableHtml.includes('含抽成 $150.00'), 'platform fee split detected');
  const tblIdM = tableHtml.match(/stageDirtyTableBatch\(&quot;([^&]+)&quot;\)|stageDirtyTableBatch\("([^"]+)"\)/);
  const tblCardId = tblIdM?.[1] || tblIdM?.[2];
  assert.ok(tblCardId, 'table batch stage button mounted');
  window.OBB.app.stageDirtyTableBatch(tblCardId);
  const mappers = stateMod.wb.k.call('wheel.list', { bookId: stateMod.wb.book, enabledOnly: true }).tools;
  assert.ok(mappers.some((t) => t.wheelKind === 'csv_mapper'), 'csv_mapper fingerprint persisted for 0-Token reuse');

  assert.ok(debug.manifest);
  assert.ok(wbMod);
});
