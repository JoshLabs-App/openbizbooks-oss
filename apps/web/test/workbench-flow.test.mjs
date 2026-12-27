// 用途：0.2 秒无浏览器工作台主链路集成测试（真实 WASM 内核 + 轻量 DOM 桩覆盖建账、记账、改分类记忆+撤销、闪电键盘、装模块、开票硬锁与多账本切换）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 本文件验证旧的「小额一律直入账」流程：关掉新增的税务分类先确认；新边界另见 ai-colleague-flow.test.mjs
await import('../src/auto-save-policy.mjs').then((m) => m.setAutoSavePolicy({ taxGuard: false, maxCents: 100_000 }));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');

/** 最小零依赖 DOM + IndexedDB 桩，足以在 Node 中直接驱动真实 workbench.mjs 全套模块。 */
function installWorkbenchDom(appHtml) {
  const byId = new Map();
  const allEls = [];

  class ClassList {
    constructor() { this.set = new Set(); }
    add(...xs) { xs.forEach((x) => this.set.add(x)); }
    remove(...xs) { xs.forEach((x) => this.set.delete(x)); }
    contains(x) { return this.set.has(x); }
    toggle(x, force) {
      const on = force === undefined ? !this.set.has(x) : !!force;
      on ? this.set.add(x) : this.set.delete(x);
      return on;
    }
  }

  function makeEl(tag = 'div', id = '') {
    const el = {
      tagName: tag.toUpperCase(),
      id,
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      open: false,
      _text: '',
      _html: '',
      dataset: {},
      style: { setProperty() {} },
      classList: new ClassList(),
      clientWidth: 640,
      offsetHeight: 56,
      offsetParent: {},
      scrollHeight: 36,
      selectedOptions: [{ textContent: '软件与订阅' }],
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
        const mId = sel.match(/^#([A-Za-z0-9_-]+)$/);
        if (mId) return byId.get(mId[1]) || null;
        const mName = sel.match(/^\[name=["']([^"']+)["']\]$/);
        if (mName) {
          const escN = mName[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const tagRe = new RegExp(`<(input|select|textarea)\\b([^>]*\\bname=["']${escN}["'][^>]*)>`, 'i');
          const tm = this._html.match(tagRe);
          if (!tm) return null;
          const child = makeEl(tm[1]);
          const attrs = tm[2];
          const vm = attrs.match(/\bvalue=["']([^"']*)["']/);
          if (vm) child.value = vm[1];
          child.checked = /\bchecked\b/i.test(attrs);
          if (tm[1].toLowerCase() === 'select') {
            const selRe = new RegExp(`<select\\b[^>]*\\bname=["']${escN}["'][^>]*>([\\s\\S]*?)<\\/select>`, 'i');
            const sm = this._html.match(selRe);
            if (sm) {
              const opt = [...sm[1].matchAll(/<option\b([^>]*)>/gi)].find((o) => /\bselected\b/i.test(o[1]));
              const ovm = opt && opt[1].match(/\bvalue=["']([^"']*)["']/);
              if (ovm) child.value = ovm[1];
            }
          }
          return child;
        }
        return makeEl('input');
      },
      querySelectorAll() { return []; },
      appendChild(child) {
        this.children.push(child);
        if (child.id) byId.set(child.id, child);
        return child;
      },
    };
    Object.defineProperty(el, 'textContent', {
      get() { return this._text; },
      set(v) { this._text = String(v ?? ''); },
    });
    Object.defineProperty(el, 'innerHTML', {
      get() { return this._html; },
      set(v) {
        this._html = String(v ?? '');
        // 自动注册动态弹窗内带 id 的表单控件，方便测试直接读写 $('setup-name').value 等
        for (const m of this._html.matchAll(/<([a-z0-9]+)\b([^>]*)>/gi)) {
          const attrs = m[2];
          const idMatch = attrs.match(/\bid=["']([^"']+)["']/);
          if (!idMatch) continue;
          const cid = idMatch[1];
          const child = byId.get(cid) || makeEl(m[1], cid);
          const valMatch = attrs.match(/\bvalue=["']([^"']*)["']/);
          if (valMatch) child.value = valMatch[1];
          child.checked = /\bchecked\b/i.test(attrs);
          child.disabled = /\bdisabled\b/i.test(attrs);
          if (child.tagName === 'SELECT') {
            const escId = cid.replace(/[.*+?^${}()|[\]\\]/g, (ch) => '\\' + ch);
            const blockM = this._html.match(new RegExp(`<select\\b[^>]*\\bid=["']${escId}["'][^>]*>([\\s\\S]*?)<\\/select>`, 'i'));
            const optsHtml = blockM ? blockM[1] : this._html;
            const selOpt = [...optsHtml.matchAll(/<option\b([^>]*)>([^<]*)<\/option>/gi)]
              .find((o) => /\bselected\b/i.test(o[1]));
            if (selOpt) {
              const vm = selOpt[1].match(/\bvalue=["']([^"']*)["']/);
              if (vm) child.value = vm[1];
              child.selectedOptions = [{ textContent: selOpt[2] }];
            }
          }
          byId.set(cid, child);
        }
      },
    });
    if (id) byId.set(id, el);
    allEls.push(el);
    return el;
  }

  // 预注册 app.html 中全部静态 id 元素
  for (const m of appHtml.matchAll(/<([a-z0-9]+)\b[^>]*\bid=["']([^"']+)["'][^>]*>/gi)) {
    const el = makeEl(m[1], m[2]);
    for (const dm of m[0].matchAll(/\bdata-([a-z-]+)=["']([^"']+)["']/gi)) {
      el.dataset[dm[1]] = dm[2];
    }
  }

  const kvStore = new Map();
  const storage = new Map();
  const makeStorage = () => ({
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  });

  globalThis.localStorage = makeStorage();
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.getComputedStyle = () => ({ display: 'block' });
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.addEventListener = () => {};
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: false, language: 'zh-CN' }, configurable: true });

  globalThis.indexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          createObjectStore() {},
          transaction() {
            const tx = {
              objectStore: () => ({
                get(key) {
                  const q = {};
                  queueMicrotask(() => { q.result = kvStore.get(key); q.onsuccess?.(); });
                  return q;
                },
                put(val, key) {
                  kvStore.set(key, val);
                  queueMicrotask(() => tx.oncomplete?.());
                },
                delete(key) {
                  kvStore.delete(key);
                  queueMicrotask(() => tx.oncomplete?.());
                },
                getAllKeys() {
                  const q = {};
                  queueMicrotask(() => { q.result = [...kvStore.keys()]; q.onsuccess?.(); });
                  return q;
                },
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
  const headEl = makeEl('head');
  globalThis.setInterval = () => 0;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const t = origSetTimeout(fn, ms, ...rest);
    t.unref?.();
    return t;
  };

  globalThis.document = {
    documentElement: docEl,
    body: bodyEl,
    head: headEl,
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

  // 本地直接返回构建好的 WASM 与 capsules.json，免开 HTTP 服务
  globalThis.fetch = async (url) => {
    const rel = String(url).replace(/^\.\//, '');
    const buf = fs.readFileSync(path.join(WEB_DIR, rel));
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      json: async () => JSON.parse(buf.toString('utf8')),
    };
  };

  return { byId, kvStore };
}

test('split workbench end-to-end flow on real WASM kernel without browser', async () => {
  // 若本地尚未构建 apps/web/kernel，提示清晰原因；npm test 跑在 core:check / cloud:test 后已有 kernel
  const wasmPath = path.join(WEB_DIR, 'kernel/obb_core.wasm');
  if (!fs.existsSync(wasmPath)) {
    fs.mkdirSync(path.join(WEB_DIR, 'kernel'), { recursive: true });
    fs.copyFileSync(path.resolve(WEB_DIR, '../../crates/obb-core/target/wasm32-unknown-unknown/release/obb_core.wasm'), wasmPath);
    fs.copyFileSync(path.resolve(WEB_DIR, '../../crates/obb-core/js/obb-kernel.mjs'), path.join(WEB_DIR, 'kernel/obb-kernel.mjs'));
    fs.copyFileSync(path.resolve(WEB_DIR, '../../workers/obb-cloud/kernel/capsules.json'), path.join(WEB_DIR, 'kernel/capsules.json'));
  }

  const { byId } = installWorkbenchDom(fs.readFileSync(path.join(WEB_DIR, 'app.html'), 'utf8'));
  await import('../src/workbench.mjs');

  // 等待异步 boot() 完成并零弹窗直入默认账本
  for (let i = 0; i < 30 && !window.OBB?.app?._debug()?.manifest; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(byId.get('obb-setup'), undefined, '首次启动必须零弹窗直入，不再迎头阻断');
  assert.equal(byId.get('wb-profile-name').textContent, '我的账本');

  // 1. 按需补充主账本资料（CA-ON, 期初 $5,000.00）
  window.OBB.app.openSetup();
  byId.get('setup-name').value = '枫叶装修';
  byId.get('setup-country').value = 'CA';
  byId.get('setup-region').value = 'ON';
  byId.get('setup-reg').checked = true;
  byId.get('setup-bank').value = '5000';
  window.OBB.app.createBook();
  window.OBB.app.meetLater();
  assert.equal(byId.get('wb-profile-name').textContent, '枫叶装修');

  // 1b. 未手动安装模块时，直接说记里程自动静默启用里程功能并一步生成里程卡片
  assert.equal(window.OBB.app._debug().manifest.tools.some((t) => t.name === 'propose_mileage_trip'), false);
  window.OBB.app.submitCommand('今天开车 20 公里 见客户');
  assert.equal(window.OBB.app._debug().manifest.tools.some((t) => t.name === 'propose_mileage_trip'), true, '提及里程应自动静默开启模块');
  const autoMileageProp = window.OBB.app._debug().k.call('tools.call', {
    bookId: 'default', name: 'list_pending_proposals', arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).proposals[0];
  assert.equal(autoMileageProp.toolName, 'propose_mileage_trip', '应直接生成里程抵扣卡片，而非先弹安装模块卡');
  window.OBB.app.rejectProposal(autoMileageProp.proposalId);

  // 2. 指令栏一句话记小额确定性支出 → 直接入账并出「已入账」结果卡（且不自动沉淀商户规则）
  window.OBB.app.submitCommand('Staples 买打印纸 113 含税');
  assert.equal(byId.get('wb-proposals-count').textContent, '0');
  assert.match(byId.get('wb-answers').innerHTML, /已入账/);
  const { k } = window.OBB.app._debug();
  assert.equal(k.call('merchant.matchRule', { bookId: 'default', merchant: 'Staples' }).rule, null);

  // 3. 点「改一下」1 秒改分类（8810 → 8811）走 ledger.amendStandaloneJournal → 触发「记住了」+ 一键撤销
  const amendMatch = byId.get('wb-answers').innerHTML.match(/openDirectAmendModal\((?:&quot;|")([^"&]+)(?:&quot;|")\)/);
  assert.ok(amendMatch, '已入账卡片应渲染「改一下」按钮');
  window.OBB.app.openDirectAmendModal(amendMatch[1]);
  byId.get('de-amend-account').value = '8811';
  byId.get('de-amend-account').selectedOptions = [{ textContent: '软件与订阅' }];
  window.OBB.app.saveDirectAmendModal();
  assert.match(byId.get('obb-toast').innerHTML, /记住了/);
  const learnedMerchant = 'Staples 打印纸';
  assert.equal(k.call('merchant.matchRule', { bookId: 'default', merchant: learnedMerchant }).rule.expenseAccountId, 'default:8811');

  window.OBB.app.undoLearn();
  assert.equal(k.call('merchant.matchRule', { bookId: 'default', merchant: learnedMerchant }).rule, null);

  // 4. 5 列闪电记账键盘算式求值并入账（20 + 36.5 = 56.50）
  for (const ch of ['2', '0', '+', '3', '6', '.', '5', '=']) window.OBB.app.pressKey(ch);
  assert.equal(byId.get('keypad-display-val').textContent, '56.50');
  window.OBB.app.commitKeypad();

  const st = k.call('tools.call', {
    bookId: 'default',
    name: 'get_tax_and_cashflow_status',
    arguments: { as_of: new Date().toISOString().slice(0, 10) },
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  });
  // $5000.00 (500000) - $113.00 (11300) - $56.50 (5650) = 483050 分
  assert.equal(st.cashflow.cashCents, 483050);

  // 5. 工具箱安装发票模块 → 开发票 → 发出锁定 → 验证 ISSUED_DOCUMENT_LOCKED 硬锁
  window.OBB.app.installCapsule('mod-invoicing');
  assert.ok(window.OBB.app._debug().manifest.tools.some((t) => t.name === 'propose_invoice'));

  const invStaged = k.call('tools.call', {
    bookId: 'default',
    name: 'propose_invoice',
    arguments: { idempotency_key: 'inv-1', customer: 'Acme Corp', lines: [{ description: '厨房改造', quantity: 1, unit_price: '1000.00' }] },
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
    now: new Date().toISOString(), // 内核缺省时钟是写死的 2026-11-21，不传会让发票 30 天后变逾期、挤掉第 4 张提醒卡
    capsules: JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'kernel/capsules.json'), 'utf8')),
  });
  const invRes = k.call('tools.call', {
    bookId: 'default',
    name: 'resolve_proposal',
    arguments: { proposal_id: invStaged.proposalId, decision: 'approve' },
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
    now: new Date().toISOString(),
  });
  const docId = invRes.proposal.resolvedEntityId;
  window.OBB.app.docAction(docId, 'issue');
  window.OBB.app.selectItem('doc', docId);
  window.OBB.app.triggerLockTest(docId);
  assert.match(byId.get('tx-lock-test-feedback').innerHTML, /ISSUED_DOCUMENT_LOCKED/);

  // 6. 对话内零 Token 规则直答（不跳页）+ 沉淀为快捷指令 + / 指令面板
  window.OBB.app.askChip('这季要交多少税？');
  assert.notEqual(byId.get('wb-bottom-bar').style.display, 'none', '问税额必须留在 AI 同事页，不跳底账');
  assert.match(byId.get('wb-answers').innerHTML, /代收销售税/);
  assert.match(byId.get('wb-answers').innerHTML, /进项税抵扣/);

  window.OBB.app.askChip('现在能放心花多少？');
  assert.match(byId.get('wb-answers').innerHTML, /可放心动用/);

  window.OBB.app.submitCommand('今年在 Staples 花了多少');
  assert.match(byId.get('wb-answers').innerHTML, /存为指令/);
  window.OBB.app.saveAnswerCommand(0);
  window.OBB.app.toggleCmdPalette();
  assert.equal(byId.get('wb-cmd-palette').hidden, false);
  assert.match(byId.get('wb-cmd-palette').innerHTML, /\/常用1/);
  window.OBB.app.closeCmdPalette();

  // 6b. 首屏交班卡合一（真 Safe-to-Spend）+ What-If 事前参谋 + 1 秒分类胶囊 + 催款话术 + 会计交接包
  assert.doesNotMatch(byId.get('wb-today-hero').innerHTML || '', /放心动用/, '独立现金大字卡已收进首屏交班卡（首页辅助数字条只放本月进账/支出/净利润）');
  assert.match(byId.get('wb-greeting').innerHTML, /现在可放心动用（已扣税款与卡债）/);

  window.OBB.app.submitCommand('/买设备 2000');
  assert.match(byId.get('wb-answers').innerHTML, /购置设备现金与抵税推演/);
  assert.match(byId.get('wb-answers').innerHTML, /可抵回进项销售税/);

  window.OBB.app.submitCommand('招个月薪 4000 的员工撑得住吗？');
  assert.match(byId.get('wb-answers').innerHTML, /招人成本与现金跑道推演/);
  assert.match(byId.get('wb-answers').innerHTML, /雇主法定社保税费/);

  window.OBB.app.submitCommand('/简易法');
  assert.match(byId.get('wb-answers').innerHTML, /简易计税 vs 常规计税/);

  window.OBB.app.submitCommand('Tim Hortons 团建咖啡餐 1050');
  assert.match(byId.get('wb-proposals-list').innerHTML, /请客户吃饭（抵50%）/);
  const timProp = k.call('tools.call', {
    bookId: 'default',
    name: 'list_pending_proposals',
    arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).proposals[0];
  window.OBB.app.quickApproveCategory(timProp.proposalId, '8523', '请客户吃饭（抵50%）');
  assert.equal(k.call('merchant.matchRule', { bookId: 'default', merchant: timProp.payload.merchant }).rule.expenseAccountId, 'default:8523');

  let copiedText = '';
  navigator.clipboard = { writeText: async (s) => { copiedText = s; } };
  window.OBB.app.copyCollectionDraft(docId);
  await new Promise((r) => setTimeout(r, 5));
  assert.match(copiedText, /Acme Corp/);
  assert.match(copiedText, /\$1,130\.00/);

  window.OBB.app.submitCommand('/会计包');
  assert.ok(byId.get('obb-cpa-modal'), '/会计包 应打开会计交接弹窗');
  assert.match(byId.get('obb-cpa-modal').innerHTML, /给会计师的报税交接包/);
  assert.match(byId.get('obb-cpa-modal').innerHTML, /借贷配平 ✓/);
  assert.match(byId.get('obb-cpa-modal').innerHTML, /年度账目交接说明 — 枫叶装修/);
  window.OBB.app.closeModal('obb-cpa-modal');

  // 7. 新建第二本账并测试「千人千面」一句话行业定制 + 跨端看板挂件持久化，再切回原账本
  window.OBB.app.newBook();
  byId.get('setup-name').value = '第二家店';
  byId.get('setup-bank').value = '0';
  window.OBB.app.createBook();
  assert.equal(byId.get('wb-profile-name').textContent, '第二家店');
  window.OBB.app.submitCommand('我是开美甲美睫店的');
  assert.match(byId.get('wb-answers').innerHTML, /美甲美睫店/);
  assert.match(byId.get('wb-answers').innerHTML, /甲油胶与美睫耗材/);
  assert.match(byId.get('wb-greeting').innerHTML, /专属 · 美甲美睫店/);
  window.OBB.app.submitCommand('过去 6 个月支出按月');
  window.OBB.app.pinAnswer(0);
  const b2 = k.call('book.get', { bookId: wbBookId() });
  assert.ok(b2.workspace.pinnedCharts.length >= 2, '钉住的图表应写入 book.workspace 随 OpLog 跨端同步');
  await window.OBB.app.switchBook('default');
  assert.equal(byId.get('wb-profile-name').textContent, '枫叶装修');

  // 8. 无感同步（常态隐形、异常才出声）：未登录仅显「登录」，已登录离线/在线常态均隐藏且零「已同步/刚刚」干扰，连续失败才提示
  assert.equal(byId.get('btn-wb-offline').hidden, false);
  assert.equal(byId.get('wb-sync-pill-label').textContent, '登录');
  const cloud = window.OBB.app._debug().cloud;
  cloud.token = 'tok_test';
  cloud.email = 'owner@maple.ca';
  window.OBB.app.refreshCloudSection?.();
  navigator.onLine = false;
  await window.OBB.app.syncNow({ manual: false });
  assert.equal(byId.get('btn-wb-offline').hidden, true, '离线状态下已登录也不闪警告胶囊');

  navigator.onLine = true;
  cloud.listBooks = async () => []; // 同步前的「本机账本与云端同编号」检查要问云端有哪些账本
  cloud.syncOnce = async () => ({ pushed: 1, pulled: 2, restored: [], inbox: 0, inboxErrors: [], books: [] });
  byId.get('obb-toast').innerHTML = '';
  await window.OBB.app.syncNow({ manual: false });
  assert.equal(byId.get('btn-wb-offline').hidden, true, '已登录正常同步时顶栏胶囊应完全隐藏');
  assert.equal(byId.get('obb-toast').innerHTML, '', '后台拉取变更不应弹出打扰 Toast');
  window.OBB.app.openBookSwitcher();
  assert.doesNotMatch(byId.get('obb-books').innerHTML, /已同步|刚刚|立即同步/);
  window.OBB.app.closeModal('obb-books');

  cloud.syncOnce = async () => { throw Object.assign(new Error('HTTP 502'), { status: 502 }); };
  await window.OBB.app.syncNow({ manual: false, retryDelayMs: 5 });
  assert.equal(byId.get('btn-wb-offline').hidden, true, '单次瞬时失败应静默吸收，不闪红');
  await window.OBB.app.syncNow({ manual: false, retryDelayMs: 5 });
  assert.equal(byId.get('btn-wb-offline').hidden, false, '连续多次同步失败才浮现温和提示');
  assert.equal(byId.get('wb-sync-pill-label').textContent, '同步暂停，点此查看');

  cloud.syncOnce = async () => ({ pushed: 0, pulled: 0, restored: [], inbox: 0, inboxErrors: [], books: [] });
  await window.OBB.app.syncNow({ manual: false });
  assert.equal(byId.get('btn-wb-offline').hidden, true, '连接恢复后顶栏提示自动隐去');
  // 体检 H2：登录前本机记过账、云端有同编号账本 → 本机账本另存为新账本并弹说明，条目一条不丢，不并进云端账本。
  {
    const owner = { type: 'in_app_owner', actor_id: 'test' };
    k.call('book.create', { bookId: 'h2-extra', name: '登录前记的', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 0, now: '2026-11-21T12:00:00.000Z' });
    const pr = k.call('tools.call', { bookId: 'h2-extra', name: 'propose_expense', arguments: { idempotency_key: 'h2-1', amount: '55.00', date: '2026-11-03', merchant: 'Staples', expense_account: '8810' }, callerOrigin: owner });
    k.call('tools.call', { bookId: 'h2-extra', name: 'resolve_proposal', arguments: { proposal_id: pr.proposalId, decision: 'approve' }, callerOrigin: owner });
    const before = k.call('ledger.accountBalances', { bookId: 'h2-extra' }).accounts.filter((a) => a.balanceCents).map((a) => `${a.code}:${a.balanceCents}`).join(',');
    cloud.token = 'tok_h2';
    cloud.listBooks = async () => [{ bookId: 'h2-extra', name: '云端同名账本' }];
    await window.OBB.app.syncNow({ manual: false });
    const ids = k.call('sync.preparePush', { limit: 0 }).books.map((b) => b.id);
    const movedId = ids.find((id) => id.startsWith('local-'));
    assert.ok(movedId && !ids.includes('h2-extra'), '撞车的本机账本已改编号另存');
    assert.equal(k.call('ledger.accountBalances', { bookId: movedId }).accounts.filter((a) => a.balanceCents).map((a) => `${a.code}:${a.balanceCents}`).join(','), before, '余额逐科目相等');
    assert.match(byId.get('obb-set-aside').innerHTML, /已另存为新账本「登录前记的（本机）」.*云端同名账本.*没有改动/);
    window.OBB.app.closeModal('obb-set-aside');
    cloud.token = 'tok_test';
    cloud.listBooks = async () => [];
  }
  window.OBB.app.cloudSignOut();
  assert.equal(byId.get('btn-wb-offline').hidden, false);
  assert.equal(byId.get('wb-sync-pill-label').textContent, '登录');

  function wbBookId() {
    return window.OBB.app._debug().manifest.book.id;
  }

  // 9. AI 自生长闭环：一句话定制新台账 → 规则自检 → 启用 → 动态表单录入入账
  await window.OBB.app.synthesizeCapsuleFromInput('帮我定制一个租客押金台账模块');
  assert.match(byId.get('wb-evolve-card').innerHTML, /账目规则已核对/);
  assert.doesNotMatch(byId.get('wb-evolve-card').innerHTML, /0 Token|五合一|微内核|6 重/);
  window.OBB.app.installSynthesizedCapsule();
  const customMod = k.call('module.list', { bookId: 'default', enabledOnly: true }).modules
    .find((m) => m.moduleId.startsWith('mod-custom-'));
  assert.ok(customMod, '新长出的声明式胶囊必须已热装启用');
  assert.match(byId.get('wb-active-capsules').innerHTML, /记一笔/);

  window.OBB.app.openCapsuleDocModal(customMod.moduleId);
  byId.get('cap-field-customerName').value = '租客王五';
  byId.get('cap-field-itemTitle').value = '202室押金';
  byId.get('cap-field-amount').value = '1500.00';
  window.OBB.app.previewCapsuleDoc();
  assert.match(byId.get('cap-dryrun-preview').innerHTML, /1,500\.00/);
  window.OBB.app.submitCapsuleDoc();
  const pendingAfterCap = k.call('tools.call', {
    bookId: 'default', name: 'list_pending_proposals', arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).proposals;
  assert.ok(pendingAfterCap.some((p) => p.totalCents === 150000));
  window.OBB.app.approveProposal(pendingAfterCap[0].proposalId);
  assert.equal(k.call('ledger.verifyInvariants', { bookId: 'default', repair: false }).unbalancedTransactions, 0);

  // 9. 内环自适应：L1→L0 句式骨架蒸馏 0ms 槽位替换 + 界面快捷芯片一键改造与一键回滚
  k.call('evolve.learnIntent', {
    bookId: 'default',
    phrase: '退老张水电押金 500',
    toolName: 'propose_expense',
    args: { amount: '500', memo: '退老张水电押金', expense_account: '9270' },
  });
  window.OBB.app.submitCommand('退老张水电押金 880');
  const distilledPending = k.call('tools.call', {
    bookId: 'default', name: 'list_pending_proposals', arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).proposals;
  assert.ok(distilledPending.some((p) => p.totalCents === 88000), '第二次换金额必须 0ms 离线命中已蒸馏句式');

  window.OBB.app.applyEvolutionSuggestion({
    kind: 'add_quick_chip',
    patch: { addChip: { label: '退水电押金', command: '退老张水电押金 500' } },
  });
  assert.match(byId.get('wb-suggestions').innerHTML, /退水电押金/);
  window.OBB.app.undoLastAdaptation();
  assert.doesNotMatch(byId.get('wb-suggestions').innerHTML, /退水电押金/);

  // 10. Bibi 同伴名称与多状态动态头像切换：本地 0ms 操作不演假思考动画，入账挥手庆祝 waving，左抽屉直切账本无重复底栏
  window.OBB.app.stopBibiWorking();
  assert.equal(byId.get('muse-pill-name').textContent, 'Bibi');
  window.OBB.app.submitCommand('买打印纸 32');
  assert.equal(byId.get('muse-companion-anchor').dataset.bibiState, 'waving');
  assert.equal(byId.get('muse-pill-status').textContent, '已入账 ✓');
  window.OBB.app.openMuseDrawer();
  assert.match(byId.get('muse-drawer-nav').innerHTML, /枫叶装修/);
  assert.match(byId.get('muse-drawer-nav').innerHTML, /第二家店/);
  assert.doesNotMatch(byId.get('muse-drawer-nav').innerHTML, /资源库/);
  window.OBB.app.closeMuseDrawer();
  window.OBB.app.stopBibiWorking();
  assert.equal(byId.get('muse-companion-anchor').dataset.bibiState, 'idle');
  assert.equal(byId.get('muse-pill-status').hidden, true);

  // 11. 提醒归档区与对话一键屏蔽闭环：满 $100 缺小票卡片 → 对话「不要提醒」移入归档区 → 展开归档找回并恢复
  window.OBB.app.submitCommand('Home Depot 大额无小票材料 260');
  assert.match(byId.get('wb-answers').innerHTML, /已入账/);
  assert.match(byId.get('wb-probes-list').innerHTML, /支出缺小票照片/);
  assert.match(byId.get('wb-probes-list').innerHTML, /不再提醒/);

  window.OBB.app.submitCommand('这里有满100的支出缺少小票照片，不要提醒');
  assert.doesNotMatch(byId.get('wb-probes-list').innerHTML, /支出缺小票照片<\/span>/);
  assert.match(byId.get('wb-probes-list').innerHTML, /已归档与拍板记忆/);
  assert.match(byId.get('wb-wheels').innerHTML, /已归档/);

  // Evolution 1: 语境感知自动唤醒 —— 平时静音不烦人，打开会计师报税交接包时自动附注归档确认说明
  window.OBB.app.openCpaHandoverModal();
  assert.match(byId.get('obb-cpa-modal').innerHTML, /已自动附注归档说明 ✓/);
  assert.match(byId.get('obb-cpa-modal').innerHTML, /老板已归档确认说明.*银行\/信用卡对账单留底备查/);
  window.OBB.app.closeModal('obb-cpa-modal');

  window.OBB.app.openArchivedProbes();
  assert.match(byId.get('wb-probes-list').innerHTML, /恢复提醒/);
  window.OBB.app.restoreProbePolicy('missing_receipt_audit', 'probe_policy');
  assert.match(byId.get('wb-probes-list').innerHTML, /支出缺小票照片/);

  // 12. Bibi 名字自动归一（旧「阿财」/「BIBi」→「Bibi」）+ 混合语音确认入账 + 端侧免费 TTS 播报
  k.call('book.update', { bookId: 'default', changes: { profile: { colleagueName: '阿财' } } });
  let spokenUtterances = [];
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) { this.text = text; this.lang = 'zh-CN'; this.rate = 1; this.pitch = 1; }
  };
  globalThis.speechSynthesis = {
    getVoices: () => [{ name: 'Tingting', lang: 'zh-CN', localService: true }],
    speak: (u) => { spokenUtterances.push(u.text); },
    cancel: () => {},
  };
  window.OBB.app.toggleAllActions();
  window.OBB.app.toggleAllActions();
  window.OBB.app.askChip('这季要交多少税？');
  assert.match(byId.get('wb-greeting').innerHTML, /Bibi/, '旧称呼「阿财」必须自动归一为 Bibi');
  assert.doesNotMatch(byId.get('wb-greeting').innerHTML, /阿财/);
  assert.match(byId.get('wb-greeting').innerHTML, /speakBriefing/, '早报卡应渲染 Bibi 语音播报按钮');
  assert.match(byId.get('wb-answers').innerHTML, /speakAnswer/, '回答卡应渲染 Bibi 语音播报按钮');
  window.OBB.app.speakBriefing();
  assert.equal(spokenUtterances.length, 1);
  assert.match(spokenUtterances[0], /可放心动用/);
  assert.equal(byId.get('muse-companion-anchor').dataset.bibiState, 'waving');
  window.OBB.app.stopSpeaking();
  assert.equal(byId.get('muse-companion-anchor').dataset.bibiState, 'idle');

  window.OBB.native.deliver({ type: 'stt', text: 'Home Depot 买木头 226 含税' });
  assert.equal(byId.get('stt-detected-num').textContent, '$226');
  window.OBB.app.confirmSTTAndSend();
  assert.match(byId.get('wb-answers').innerHTML, /226\.00/, '语音转文字确认后 $226 应直接入账并展示已入账卡');

  // 13. 第一性原理千人千面五大自进化：看账识人、卡习惯+3倍反常防呆、动态点子/目标、本行核心指标与老手极简蜕皮
  k.call('book.create', {
    bookId: 'b-adaptive', name: 'A-1 Ride', country: 'CA', region: 'ON', currency: 'CAD',
    taxRegistered: true, openingBankCents: 2500000, now: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString(), // 本地当天：写死 11-01 跨月后本月看板为空
  });
  k.call('book.update', { bookId: 'b-adaptive', changes: { profile: { onboarded: true } } });
  await window.OBB.app.switchBook('b-adaptive');

  const owner = { type: 'in_app_owner', actor_id: 'test' };
  const adaptiveNow = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();
  const postAdaptive = (name, args) => {
    const s = k.call('tools.call', {
      bookId: 'b-adaptive', name, arguments: { idempotency_key: `adp-${Math.random()}`, ...args },
      callerOrigin: owner, now: adaptiveNow, // 入账日期跟当天走，否则跨月后「本月」看板为空
    });
    k.call('tools.call', {
      bookId: 'b-adaptive', name: 'resolve_proposal',
      arguments: { proposal_id: s.proposalId, decision: 'approve' },
      callerOrigin: owner,
    });
  };
  postAdaptive('propose_expense', { amount: '50.00', merchant: 'Esso', payment_account: '2000', expense_account: '9281' });
  postAdaptive('propose_expense', { amount: '60.00', merchant: 'Esso', payment_account: '2000', expense_account: '9281' });
  postAdaptive('propose_expense', { amount: '45.00', merchant: 'Shell', payment_account: '2000', expense_account: '9281' });
  postAdaptive('propose_income_or_payment', { amount: '1695.00', customer: 'Uber 车费结算' });

  window.OBB.app.submitCommand('Esso 550 含税');
  assert.match(byId.get('wb-probes-list').innerHTML, /看账识人.*网约车/, '满 3 笔同特征流水应自动触发看账识人探针');
  assert.match(byId.get('wb-ideas-list').innerHTML, /看账识人/, '【点子】栏应同步呈现看账识人一键装配卡');
  assert.match(byId.get('wb-proposals-list').innerHTML, /付款：信用卡/, '连续刷信用卡加油后，新卡应自动记住信用卡付款习惯');
  assert.match(byId.get('wb-proposals-list').innerHTML, /反常金额防呆/, '超过该商户历史中位数 3 倍以上应亮琥珀色防呆提醒');
  assert.match(byId.get('wb-proposals-list').innerHTML, /带教提示/, '新手阶段应附一句大白话抵税带教提示');

  window.OBB.app.acceptInferredIndustry('rideshare');
  assert.equal(k.call('book.get', { bookId: 'b-adaptive' }).profile.industry, 'rideshare');
  assert.doesNotMatch(byId.get('wb-ideas-list').innerHTML, /招个月薪 4500 的员工/, '网约车司机点子栏严禁展示招全职员工模板');
  assert.match(byId.get('wb-ideas-list').innerHTML, /业务里程还是 0 趟/, '有加油无里程时应给出里程漏记省税点子');
  assert.match(byId.get('wb-dash-insight').innerHTML, /本行核心指标（跑车净落袋率）/, '账本顶栏洞察应展示本行第一算账单位');

  window.OBB.app.submitCommand('今年目标净赚 120000');
  assert.match(byId.get('wb-goals-list').innerHTML, /年度净利润目标 \$120000\.00/, '一句话设定目标应实时落盘并渲染可量化进度条');

  window.OBB.app.setVerbosityPref('concise');
  window.OBB.app.submitCommand('Shell 1200 含税');
  const shellCard = k.call('tools.call', {
    bookId: 'b-adaptive', name: 'list_pending_proposals', arguments: {}, callerOrigin: owner,
  }).proposals.find((p) => p.totalCents === 120000);
  assert.equal(shellCard.payload.taxCoachHint, undefined, '老手极简模式下新记账卡片应自动蜕去新手带教提示');

  // 14. 第一性原理语音深化：口语汉字数字归一 + 一口气连报 3 笔与一键全批 + 只读语音秒答直播 + 免提语音交班对讲
  await window.OBB.app.switchBook('default');
  for (const old of k.call('tools.call', {
    bookId: 'default', name: 'list_pending_proposals', arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).proposals) {
    window.OBB.app.rejectProposal(old.proposalId);
  }
  window.OBB.native.deliver({
    type: 'stt',
    text: '昨天早上加油六十五，中午在 Home Depot 买胶水四十八块五，下午收到老张尾款三千',
    final: true,
  });
  assert.equal(byId.get('stt-detected-num').textContent, '共 3 笔');
  assert.equal(byId.get('btn-stt-confirm').textContent, '生成 3 张卡');
  window.OBB.app.confirmSTTAndSend();
  const batchProps = k.call('tools.call', {
    bookId: 'default', name: 'list_pending_proposals', arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).proposals;
  assert.equal(batchProps.length, 1, '连报 3 笔中两笔小额直录、满 $1,000 的 3000 元收款停在待确认');
  assert.equal(batchProps[0].totalCents, 300000);
  assert.match(byId.get('wb-answers').innerHTML, /48\.50/);
  assert.match(byId.get('wb-answers').innerHTML, /65\.00/);
  window.OBB.app.approveAllProposals();
  const afterBatch = k.call('tools.call', {
    bookId: 'default', name: 'list_pending_proposals', arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).proposals;
  assert.equal(afterBatch.length, 0, '一键全部确认后待确认收件箱应清零');

  spokenUtterances = [];
  window.OBB.native.deliver({ type: 'stt', text: '现在能放心花多少', final: true });
  assert.equal(byId.get('wb-stt-strip').style.display, 'none', '零风险只读语音查账应在识别结束瞬间自动收起语音条并出结果');
  assert.ok(spokenUtterances.length >= 1 && /放心动用/.test(spokenUtterances[spokenUtterances.length - 1]), '只读语音查账应自动触发 Bibi 端侧语音播报答案');
  window.OBB.app.stopSpeaking();

  let lastUtteranceObj = null;
  spokenUtterances = [];
  window.SpeechRecognition = class { start() {} abort() {} };
  globalThis.speechSynthesis.speak = (u) => { lastUtteranceObj = u; spokenUtterances.push(u.text); };
  window.OBB.app.toggleHandsFreeCall();
  assert.equal(byId.get('btn-muse-call').classList.contains('is-calling'), true);
  assert.match(spokenUtterances[0], /免提对讲/);
  lastUtteranceObj.onend?.();
  window.OBB.native.deliver({ type: 'stt', text: '买螺丝三十五', final: true });
  assert.match(spokenUtterances[spokenUtterances.length - 1], /已直接入账.*还有别的吗/);
  lastUtteranceObj.onend?.();
  window.OBB.native.deliver({ type: 'stt', text: '没了', final: true });
  assert.equal(byId.get('btn-muse-call').classList.contains('is-calling'), false, '说「没了」应自动挂断免提对讲');
  assert.match(spokenUtterances[spokenUtterances.length - 1], /好嘞/);

  // 15. 第一性原理全闭环（D-46）：手滑驳回一键找回 + 对话改默认付款账户/报税频率 + 后台自愈升级回执
  window.OBB.app.submitCommand('买大宗木料 1200');
  const bigProp = k.call('tools.call', {
    bookId: 'default', name: 'list_pending_proposals', arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).proposals.find((p) => p.totalCents === 120000);
  assert.ok(bigProp);
  window.OBB.app.rejectProposal(bigProp.proposalId);
  assert.match(byId.get('wb-probes-list').innerHTML, /拿回待确认/);
  window.OBB.app.submitCommand('把刚驳回的卡片拿回来');
  const reopenedList = k.call('tools.call', {
    bookId: 'default', name: 'list_pending_proposals', arguments: {},
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).proposals;
  assert.ok(reopenedList.some((p) => p.proposalId === bigProp.proposalId), '对话即可找回刚误点驳回的卡片');

  window.OBB.app.submitCommand('以后记支出默认用信用卡');
  window.OBB.app.submitCommand('Staples 买记号笔 22.60 含税');
  const ccTx = k.call('tools.call', {
    bookId: 'default', name: 'query_ledger', arguments: { scope: 'transactions', text: '记号笔', limit: 5 },
    callerOrigin: { type: 'in_app_owner', actor_id: 'test' },
  }).items[0];
  assert.equal(ccTx.accountCode, '2000', '新支出未指定付款方式时自动走默认信用卡 2000');

  window.OBB.app.submitCommand('报税改成按月');
  assert.equal(k.call('book.get', { bookId: 'default' }).taxReportingPeriod, 'monthly');

  localStorage.setItem('obb_pending_heal_hashes', JSON.stringify([
    { issueHash: 'iss_demo_healed', redactedRequest: '某长尾诉求 {N}', reportedAt: '2026-11-21T12:00:00Z' },
  ]));
  cloud.token = 'tok_heal_test';
  cloud.syncOnce = async () => ({ pushed: 0, pulled: 0, restored: [], inbox: 0, inboxErrors: [], books: [] });
  cloud.checkIssueUpdates = async (hashes) => ({
    shipped: hashes.includes('iss_demo_healed')
      ? [{ issueHash: 'iss_demo_healed', status: 'shipped', resolutionNote: '已支持一键归档与双平面设置控制', resolvedPackId: 'pack-d46' }]
      : [],
  });
  await window.OBB.app.syncNow({ manual: false });
  await new Promise((r) => setTimeout(r, 15));
  assert.match(byId.get('wb-probes-list').innerHTML, /后台自愈已升级 ✓/);
  window.OBB.app.dismissHealedUpgrade('iss_demo_healed');
  assert.doesNotMatch(byId.get('wb-probes-list').innerHTML, /iss_demo_healed/);

  // 16. 工具箱胶囊弹窗（客户地图 / 发票 / 发薪 / 固定收支 / 固定资产）打开无报错且正确渲染 JoshMoney 迁入数据
  await window.OBB.app.switchBook('default');
  for (const mid of ['mod-clients-map', 'mod-invoicing', 'mod-payroll', 'mod-recurring', 'mod-assets']) {
    window.OBB.app.installCapsule(mid);
  }
  const jmSrc = {
    tables: {
      invoice_service_items: [{ id: 's1', name: '橱柜含台面', unit_price: 2200, pick_count: 10 }],
      employees: [{ id: 'e1', name: 'Qiuchen Li', province: 'ON', pay_type: 'hourly', hourly_rate: 26, default_hours: 126, pay_frequency: 'monthly', active: 1 }],
      pay_runs: [{ id: 'p1', year: 2026, month: 9, pay_date: '2026-10-01', frequency: 'monthly', status: 'issued' }],
      payslips: [{ id: 'ps1', pay_run_id: 'p1', employee_id: 'e1', hours: 126, gross_pay: 3276, vacation_pay: 131.04, cpp_employee: 185.37, cpp_employer: 185.37, ei_employee: 55.53, ei_employer: 77.74, income_tax: 379.25, federal_tax: 235.8, provincial_tax: 143.45, net_pay: 2786.89 }],
      recurring_entries: [{ id: 'r1', name: '店铺租金', type: 'expense', amount: 2085.15, tax_amount: 239.87, amount_is_gross: 1, tax_included: 1, frequency: 'monthly', day_of_month: 1, starts_on: '2026-01', active: 1 }],
      bills: [{ id: 'b1', vendor_name: 'WINNEC INC', status: 'open', issue_date: '2026-08-31', subtotal: 800, total: 800 }],
      book_reminders: [{ id: 'rem1', title: '安装洗衣房', due_date: '2026-10-15', priority: 'important_urgent', active: 1 }],
      fixed_assets: [{ id: 'fa1', name: '买奔驰车', cost: 11700, purchase_date: '2024-02-21' }],
    },
  };
  const upg = k.call('migrate.upgradeModules', { bookId: 'default', source: jmSrc, dryRun: false, now: '2026-11-21T12:00:00Z' });
  assert.equal(upg.totalImported, 7);

  window.OBB.app.openInvoicingModal('services');
  assert.match(byId.get('obb-invoicing').innerHTML, /橱柜含台面/);
  window.OBB.app.openPayrollModal('records');
  assert.match(byId.get('obb-payroll').innerHTML, /\$2,786\.89|2786\.89/);
  window.OBB.app.openPayrollModal('employee');
  assert.match(byId.get('obb-payroll').innerHTML, /Qiuchen Li/);
  window.OBB.app.openRecurringModal();
  assert.match(byId.get('obb-recurring').innerHTML, /店铺租金/);
  assert.match(byId.get('obb-recurring').innerHTML, /WINNEC INC/);
  window.OBB.app.openAssetsModal();
  assert.match(byId.get('obb-assets').innerHTML, /买奔驰车/);
  assert.match(byId.get('obb-assets').innerHTML, /CRA Class 10/);
  window.OBB.app.openClientsMapModal();
  assert.match(byId.get('obb-clients-map').innerHTML, /客户地图/);

  // 17. 原版 JoshMoney 四大核心块验证：多税率+手输税额记一笔、合同与报价工作台、发票三栏工作台、加美 T4 年度税表汇总
  window.OBB.manual.open('expense');
  window.OBB.manual.pickTaxPct(5);
  window.OBB.manual.onAmountInput('105');
  assert.match(byId.get('jm-split-summary').innerHTML, /\$5\.00/, '切换 5% GST 时应按 5% 拆出 $5.00 税额，绝不固定 13%');
  window.OBB.manual.onTaxInput('3.20');
  assert.match(byId.get('jm-split-summary').innerHTML, /\$3\.20/, '支持手输精确税额覆盖');
  window.OBB.manual.submit();

  window.OBB.app.openContractsWorkspace('list');
  assert.match(byId.get('obb-jm-contracts').innerHTML, /启用合同与报价模块/, '未启用合同模块时只展示显式启用按钮，绝不静默自装');
  window.OBB.app.installCapsule('mod-contracts');
  window.OBB.app.openContractsWorkspace('list');
  assert.match(byId.get('obb-jm-contracts').innerHTML, /客户合同与报价/);
  window.OBB.app.closeModal('obb-jm-contracts');

  window.OBB.app.openPayrollModal('yearend');
  assert.match(byId.get('obb-payroll').innerHTML, /T4/);
  assert.match(byId.get('obb-payroll').innerHTML, /Qiuchen Li/);
  window.OBB.app.closeModal('obb-payroll');

  // 18. T2/T3 关键红线回归：3 标签底栏、手工表单首屏 <=18 控件且无静默装模块、贷款/注资不污染 4000、非官方税包硬阻断发薪
  const appHtmlSrc = fs.readFileSync(path.join(WEB_DIR, 'app.html'), 'utf8');
  const navTabs = [...appHtmlSrc.matchAll(/class="mobile-nav-item[^"]*"[^>]*data-tab="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(navTabs, ['home', 'ledger', 'invoices', 'tax'], '底部导航：今天 / 账本 /（正中交给 Bibi）/ 单据（发票+工资页内分段）/ 报税，永不 6 栏');
  assert.match(appHtmlSrc, /id="nav-tab-assist"/, '底栏正中应有「交给 Bibi」入口');
  assert.doesNotMatch(appHtmlSrc, /id="pane-(?:ideas|goals)"/, '不应再存在独立空洞页签 pane-ideas / pane-goals');

  // 新建干净账本，确认打开手工表单既不静默装模块，首屏裸露交互控件 <= 18，且贷款/注资走 2400/3000 不污染 4000
  k.call('book.create', {
    bookId: 'b-p0-check', name: 'P0 Check Co', country: 'CA', region: 'ON', currency: 'CAD',
    taxRegistered: true, openingBankCents: 1000000, now: '2026-11-20T09:00:00Z',
  });
  k.call('book.update', { bookId: 'b-p0-check', changes: { profile: { onboarded: true } } });
  await window.OBB.app.switchBook('b-p0-check');

  window.OBB.manual.open('expense');
  const mfHtml = byId.get('obb-manual').innerHTML;
  assert.doesNotMatch(mfHtml, /class="jm-more-fold"/, 'Phase 2 记一笔向导应全展开，不再折叠更多项');
  assert.match(mfHtml, /class="jm-pad-5x4/, 'Phase 2 记一笔向导底部应常驻 5×4 算式键盘');
  assert.match(mfHtml, /id="jm-amount-input"[^>]*readonly[^>]*inputmode="none"/, '金额输入框必须防双键盘叠压');
  const modsAfterOpen = k.call('module.list', { bookId: 'b-p0-check', enabledOnly: true }).modules;
  assert.equal(modsAfterOpen.some((m) => m.moduleId === 'mod-invoicing'), false, '打开手工记账绝不静默安装 mod-invoicing');

  // 不可抵税科目 8690 保险费预览应准确提示不可抵扣（而非假算 13% 进项税）
  window.OBB.manual.pickCategory('8690');
  window.OBB.manual.onAmountInput('113');
  assert.match(byId.get('jm-split-summary').innerHTML, /不可退进项税.*\$0\.00/, '不可抵税科目 8690 预览不得误算可抵扣进项税');

  // 银行贷款/股东注资收入记账应落入 2400/3000，4000 营业收入保持 0
  const getAcctBal = (bookId, code) => {
    const rows = k.call('ledger.accountBalances', { bookId, asOfDate: '2026-11-30' }).accounts || [];
    return rows.find((a) => a.code === code)?.balanceCents || 0;
  };
  window.OBB.manual.open('income');
  window.OBB.manual.setBookKind('loan');
  window.OBB.manual.onAmountInput('5000');
  window.OBB.manual.submit();
  window.OBB.manual.open('income');
  window.OBB.manual.setBookKind('equity');
  window.OBB.manual.onAmountInput('2000');
  window.OBB.manual.submit();
  assert.equal(getAcctBal('b-p0-check', '4000'), 0, '银行贷款与股东注资绝不得污染 4000 营业收入');
  assert.equal(getAcctBal('b-p0-check', '2400'), 500000, '银行贷款应准确贷记 2400');
  assert.equal(getAcctBal('b-p0-check', '3000'), 200000, '股东注资应准确贷记 3000');

  // 非官方税包地区（JP）应返回 isOfficialTaxpack=false 并硬阻断工资发薪与年终税表
  k.call('book.create', {
    bookId: 'b-jp-nonofficial', name: 'Tokyo Studio', country: 'JP', region: '13', currency: 'JPY',
    taxRegistered: true, openingBankCents: 100000, now: '2026-11-20T09:00:00Z',
  });
  k.call('book.update', { bookId: 'b-jp-nonofficial', changes: { profile: { onboarded: true } } });
  assert.equal(k.call('book.get', { bookId: 'b-jp-nonofficial' }).isOfficialTaxpack, false);
  assert.throws(
    () => k.call('payroll.yearEndSummary', { bookId: 'b-jp-nonofficial', year: 2026 }),
    { code: 'NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED' },
    '非官方税包地区必须硬阻断年终薪资税表汇总',
  );
  await window.OBB.app.switchBook('b-jp-nonofficial');
  assert.match(byId.get('wb-taxpack-banner').innerHTML, /非官方参考模板/, '非官方税包地区应在顶部展示显性提示横幅');

  // 19. 阶段 3 首轮打回返修回归：CSS [hidden]/order、账本去旧称呼与中文化、Top6 分类、固定定金合同 UI、非官包按钮禁用与直调阻断
  const tokensCss = fs.readFileSync(path.join(WEB_DIR, 'src/tokens.css'), 'utf8');
  assert.match(tokensCss, /\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/, 'tokens.css 必须锁死 [hidden] display:none !important 防 flex/inline-flex 覆盖');
  const wbViewsCss = fs.readFileSync(path.join(WEB_DIR, 'src/workbench-views.css'), 'utf8');
  assert.match(wbViewsCss, /\.colleague-layout\s+#wb-ideas-fold\s*\{[^}]*order\s*:\s*[45]/, '#wb-ideas-fold 必须配置大于 #wb-today-section 的 Grid order');

  // 非旧版账本空状态不显示「AI 同事」也不显示「导入历史账目」，且已入账流水行不裸露英文 expense/income
  await window.OBB.app.switchBook('b-p0-check');
  window.OBB.app.museDrawerNav('ledger');
  const dashChartsHtml = byId.get('wb-dash-charts').innerHTML;
  assert.doesNotMatch(dashChartsHtml, /AI 同事/, '账本空状态不应残留旧栏位名「AI 同事」');
  assert.doesNotMatch(dashChartsHtml, /导入历史账目/, '普通新账本不应展示旧版导入按钮');
  assert.match(dashChartsHtml, /「助手」/, '账本空状态应指向当前「助手」页');
  const txListHtml = byId.get('wb-tx-list').innerHTML;
  assert.doesNotMatch(txListHtml, /·\s*(?:expense|income)\b/, '流水列表行不得裸露英文 expense/income 枚举');

  // 新账本记一笔向导前 6 个分类仍应优先展示日常高频项，不把 8590 坏账损失排进前 6
  window.OBB.manual.open('expense');
  const catButtons = [...byId.get('obb-manual').innerHTML.matchAll(/<button[^>]*class="jm-cat-chip[^"]*"[^>]*>([\s\S]*?)<\/button>/gi)].map((m) => m[1]);
  assert.ok(catButtons.length > 6, 'Phase 2 记一笔向导应直接展开全部分类而非只展示前 6 项');
  assert.doesNotMatch(catButtons.slice(0, 6).join(','), /坏账损失|Bad Debts/, '新账本前 6 个分类不应包含低频期末调整项坏账损失');
  window.OBB.app.closeModal('obb-manual');

  // 固定定金 depositCents 合同详情页应展示「一键开定金发票」按钮，编辑重存不丢失定金
  window.OBB.app.installCapsule('mod-contracts');
  const fixedDep = k.call('tools.call', {
    bookId: 'b-p0-check',
    name: 'propose_contract',
    arguments: {
      idempotency_key: 'ctr-fixed-dep-ui',
      customer: 'Fixed Deposit Client',
      title: '厨房改造',
      date: '2026-11-21',
      deposit_bps: 0,
      deposit_cents: 100000,
      lines: [{ description: '工程款', quantity: 1, unit_price: '4000.00', tax_rate: 0.13 }],
    },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' },
    deviceId: 'web',
    now: '2026-11-21T10:00:00Z',
  });
  k.call('tools.call', {
    bookId: 'b-p0-check',
    name: 'resolve_proposal',
    arguments: { proposal_id: fixedDep.proposalId, decision: 'approve' },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' },
    deviceId: 'web',
    now: '2026-11-21T10:00:00Z',
  });
  const fixedCtrId = fixedDep.details.contractId;
  window.OBB.app.openContractsWorkspace('detail', { docId: fixedCtrId });
  assert.match(byId.get('obb-jm-contracts').innerHTML, /一键开定金发票/, '固定 depositCents 合同详情页必须渲染一键开定金发票按钮');
  window.OBB.app.jmCtrEdit(fixedCtrId);
  window.OBB.app.jmCtrSubmit(false);
  const fixedCtrAfter = k.call('tools.call', {
    bookId: 'b-p0-check',
    name: 'get_document_detail',
    arguments: { id: fixedCtrId },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' },
    deviceId: 'web',
    now: '2026-11-21T10:01:00Z',
  }).document;
  assert.equal(fixedCtrAfter.payload.depositCents, 100000, '编辑固定定金合同重存后不得把 depositCents 清零');
  window.OBB.app.closeModal('obb-jm-contracts');

  // 非官包账本启用发薪模块后：前端发薪按钮必须禁用，且直调 moduleDoc.upsert(pay_run) 必须被内核拦截
  await window.OBB.app.switchBook('b-jp-nonofficial');
  window.OBB.app.installCapsule('mod-payroll');
  window.OBB.app.openPayrollModal('pay_run');
  const jpPayHtml = byId.get('obb-payroll').innerHTML;
  assert.match(jpPayHtml, /disabled[^>]*onclick="window\.OBB\.app\.jmPayOpenRunNew\(/, '非官包发薪页必须禁用新建工资单按钮');
  assert.doesNotMatch(jpPayHtml, /class="jm-fab"/, '非官包发薪页必须隐藏右下角发薪悬浮钮');
  assert.throws(
    () => k.call('moduleDoc.upsert', {
      bookId: 'b-jp-nonofficial',
      doc: {
        id: 'pay-jp-bypass',
        bookId: 'b-jp-nonofficial',
        moduleId: 'mod-payroll',
        docType: 'pay_run',
        docNumber: 'PAY-JP-1',
        docDate: '2026-11-21',
        subtotalCents: 100000,
        taxCents: 0,
        totalCents: 100000,
        currency: 'JPY',
        summary: 'Bypass attempt',
        payload: {},
      },
      deviceId: 'web',
      now: '2026-11-21T10:00:00Z',
    }),
    { code: 'NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED' },
    '非官方税包地区直调 moduleDoc.upsert(pay_run) 必须被内核硬拦截',
  );
  window.OBB.app.closeModal('obb-payroll');

  // 20. 阶段 3 第 2 轮返修回归：isCapsuleEnabled 真源、disabled 视觉样式、mod-recurring 隐藏旧版按钮、薪酬 TD1/手工改税/oneTimeCents 闭环
  assert.match(tokensCss, /button:disabled[\s\S]*?opacity\s*:\s*0\.45[\s\S]*?cursor\s*:\s*not-allowed/, 'tokens.css 必须提供清晰的 button:disabled 视觉置灰态');
  await window.OBB.app.switchBook('b-p0-check');
  window.OBB.app.installCapsule('mod-invoicing');
  window.OBB.app.installCapsule('mod-recurring');
  window.OBB.app.installCapsule('mod-payroll');
  const capBtns = [...byId.values()].filter((el) => el.dataset?.cap === 'mod-invoicing');
  assert.ok(capBtns.every((el) => el.hidden === false), '安装 mod-invoicing 后对应快捷入口必须可见（hidden=false）');
  const activeCapsHtml = byId.get('wb-active-capsules').innerHTML;
  assert.doesNotMatch(activeCapsHtml, /导入旧版提醒和账单/, '非 JoshMoney 新账本的 mod-recurring 不得显示旧版导入按钮');

  // 合同转定金发票在 mod-invoicing 启用后可正常执行不被 isCapsuleEnabled 误拦
  window.OBB.app.openContractsWorkspace('detail', { docId: fixedCtrId });
  window.OBB.app.jmCtrConvert(fixedCtrId, 'deposit');
  window.OBB.app.closeModal('obb-jm-contracts');

  // 发薪工作台：TD1 保存回显 + 手工覆盖税额 + bonus/vacation 一次收支编辑重存不丢失
  window.OBB.app.openPayrollModal('pay_run');
  window.OBB.app.jmPayOpenEmpNew();
  byId.get('je-name').value = 'TD1 Tester';
  byId.get('je-region').value = 'ON';
  byId.get('je-freq').value = 'biweekly';
  byId.get('je-paytype').value = 'monthly';
  byId.get('je-monthly').value = '5000.00';
  byId.get('je-td1fed').value = '30000';
  byId.get('je-td1prov').value = '25000';
  window.OBB.app.jmPaySaveEmp();
  const savedEmp = (k.call('moduleDoc.list', { bookId: 'b-p0-check', moduleId: 'mod-payroll' }).docs || []).find((d) => d.docType === 'employee' && d.payload?.name === 'TD1 Tester');
  assert.equal(savedEmp.payload.td1?.federalTotalClaim, 30000, 'TD1 联邦免税额必须按 federalTotalClaim 落库');
  assert.equal(savedEmp.payload.td1?.provincialTotalClaim, 25000, 'TD1 省免税额必须按 provincialTotalClaim 落库');
  window.OBB.app.jmPayEditEmp(savedEmp.id);
  assert.match(byId.get('obb-emp-editor').innerHTML, /id="je-td1fed"[^>]*value="30000"/, '重开编辑员工档案时必须回显 TD1 联邦免税额');
  window.OBB.app.jmPayCloseEmpForm();

  // 新建草稿工资单：含奖金 500 + 假期 200 + 手工改税（联邦 100 / 省 50 / CPP 80 / EI 20）
  const runDraftP = k.call('tools.call', {
    bookId: 'b-p0-check',
    name: 'propose_pay_run',
    arguments: {
      idempotency_key: 'pay-r2-contract',
      pay_date: '2026-11-22',
      items: [{
        employee_id: savedEmp.id,
        bonus_pay: '500.00',
        vacation_pay: '200.00',
        override_federal_tax: '100.00',
        override_provincial_tax: '50.00',
        override_cpp_employee: '80.00',
        override_ei_employee: '20.00',
      }],
    },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' },
    deviceId: 'web',
    now: '2026-11-22T06:30:00Z',
  });
  k.call('tools.call', {
    bookId: 'b-p0-check',
    name: 'resolve_proposal',
    arguments: { proposal_id: runDraftP.proposalId, decision: 'approve' },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' },
    deviceId: 'web',
    now: '2026-11-22T06:30:00Z',
  });
  const payRunId = runDraftP.details.payRunId;
  window.OBB.app.jmPayEditRun(payRunId);
  window.OBB.app.jmPayToggleSlip(savedEmp.id);
  const editorHtml = byId.get('obb-payroll').innerHTML;
  assert.match(editorHtml, /name="s_bonusPay"[^>]*value="500.00"/, '编辑草稿工资单必须回填 oneTimeCents.bonus');
  assert.match(editorHtml, /name="s_vacationPay"[^>]*value="200.00"/, '编辑草稿工资单必须回填 oneTimeCents.vacation');
  assert.match(editorHtml, /name="s_fedTax"[^>]*value="100.00"/, '编辑草稿工资单必须回填手工覆盖联邦税');
  window.OBB.app.jmPaySubmitRun(false);
  const afterEditRun = k.call('tools.call', {
    bookId: 'b-p0-check',
    name: 'get_document_detail',
    arguments: { id: payRunId },
    callerOrigin: { type: 'in_app_owner', actor_id: 'owner' },
    deviceId: 'web',
    now: '2026-11-22T06:31:00Z',
  }).document;
  const slipAfter = afterEditRun.payload.payslips[0];
  assert.equal(slipAfter.manualTaxOverride, true, '二次保存草稿后必须保持 manualTaxOverride=true');
  assert.equal(slipAfter.incomeTaxCents, 15000, '二次保存草稿后手工覆盖所得税必须保持 15000 分');
  assert.equal(slipAfter.netPayCents, 545000, '二次保存草稿后实发净薪必须保持 545000 分');
  assert.equal(slipAfter.oneTimeCents.bonus, 50000, '二次保存草稿后奖金必须保持 50000 分');
  assert.equal(slipAfter.oneTimeCents.vacation, 20000, '二次保存草稿后假期工资必须保持 20000 分');
  window.OBB.app.closeModal('obb-payroll');
});

// direct-entry 在 web:test 里单独跑：同进程会换掉页面替身，慢机器上前面的延时动作就会落空报错
await import('./jm-phase2-ui.test.mjs');
