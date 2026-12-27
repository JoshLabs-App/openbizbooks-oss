// 用途：网页工作台共享运行态、WASM 内核调用封装（rpc/tool/ownerDo）、IndexedDB 持久化与三端统一错误展示。

import { OBB_ERRORS } from '../kernel/obb-kernel.mjs';
import { OFFICIAL_ACCOUNT_ZH } from './jm-catalog-prefs.mjs';
import { createLocalBackups, SYNC_MIN_INTERVAL_MS } from './backup-rotation.mjs';
import { backupHealth, withHealth } from './backup-health.mjs';
import { cardTrustFacts, inboxSourceForProposal } from './trust-policy.mjs';

export const icons = window.OBB?.icons ?? { render: () => '' };

// Native host bridge (iOS WKWebView / Android WebView). Absent in a normal browser.
export const NATIVE = window.webkit?.messageHandlers?.obb
  ? { platform: 'ios', post: (m) => window.webkit.messageHandlers.obb.postMessage(m) }
  : window.ObbAndroid ? { platform: 'android', post: (m) => window.ObbAndroid.postMessage(JSON.stringify(m)) } : null;

export const OWNER = { type: 'in_app_owner', actor_id: 'owner-web' };
export const MCP_VIEW = { type: 'external_mcp', client_id: 'manifest-preview' };
export const CA_REGIONS = ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'];
export const RECEIPT_TOOLS = new Set(['propose_expense', 'propose_income_or_payment']);

// 三端统一错误码（OBB_ERRORS）的老板视角中文解释，代码名原样保留便于一搜到底
export const ERROR_ZH = {
  [OBB_ERRORS.ISSUED_DOCUMENT_LOCKED]: '已发出或锁定的单据不能直接修改或删除；请先退回草稿。',
  [OBB_ERRORS.UNBALANCED_JOURNAL_ENTRY]: '借贷金额不相等，内核拒绝写入。',
  [OBB_ERRORS.MCP_CALLER_FORBIDDEN]: '外部 AI 不能替老板确认入账，只能在设备里由你点确认。',
  [OBB_ERRORS.IDEMPOTENCY_KEY_REQUIRED]: '缺少防重标识（idempotency_key）。',
  [OBB_ERRORS.TAXPACK_INVALID]: '税包草案未通过内核校验。',
  [OBB_ERRORS.CURRENCY_LOCKED]: '已有分录的账本不能更换币种。',
  [OBB_ERRORS.INVOICE_MATCH_REQUIRED]: '有多张未结清发票，请指定要核销哪一张。',
  [OBB_ERRORS.AMBIGUOUS_INVOICE_MATCH]: '匹配到多张未结清发票，请选择具体发票编号。',
  [OBB_ERRORS.OVERPAYMENT]: '收款金额超过这张发票的未收余额。',
  [OBB_ERRORS.INVALID_AMOUNT]: '金额格式不正确，请填写正数金额。',
  [OBB_ERRORS.INVALID_INPUT]: '输入内容不完整或格式不对。',
  [OBB_ERRORS.PROPOSAL_ALREADY_RESOLVED]: '这张卡片已经处理过了。',
  [OBB_ERRORS.SANDBOX_SQL_FORBIDDEN]: '只读沙盒拦截了非只读或跨账本查询，仅允许本账本 SELECT 查询。',
  [OBB_ERRORS.WHEEL_EXPR_INVALID]: '算式格式未通过系统校验，请检查数字或比例。',
  [OBB_ERRORS.NO_CLOUD_BACKUP]: '云端还没有这本账的备份，请先在设备端同步一次。',
  [OBB_ERRORS.NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED]: '当前账本使用的是非官方参考模板，系统已拦截发薪与代扣税入账，请先切换到官方税包。',
  [OBB_ERRORS.CONTRACT_OVERBILLED]: '合同累计转开票金额超过合同总额，已被系统拦截。',
  [OBB_ERRORS.TRANSACTION_NOT_FOUND]: '没有找到这笔交易记录，可能已被撤销或属于其他账本。',
  PERIOD_LOCKED: '该日期落在已结账期内，无法直接修改或冲销；请先重开账期。',
};

export const wb = {
  book: (() => { try { return localStorage.getItem('obb_book_id') || 'default'; } catch { return 'default'; } })(),
  wasmBytes: null,
  k: null,
  cloud: null,
  capsules: [],
  manifest: null,
  persona: null,
  selected: null, // { kind: 'tx' | 'doc', id }
  appLockState: null,
  theme: (() => { try { return localStorage.getItem('obb_theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); } catch { return 'light'; } })(),
  receipt: null,
  manual: null,
  onRenderAll: () => {},
  onRenderHeader: () => {},
  onScheduleSync: () => {},
  onProposalResolved: null,
  onDrawCharts: () => {},
  onClearReceipt: () => {},
  onShowAnswer: () => {},
  onBibiWorking: () => {},
  onBibiAsyncStart: () => {},
  onBibiAsyncEnd: () => {},
  onBibiCelebrate: () => {},
};

export const $ = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const nowIso = () => new Date().toISOString();
const pad2 = (n) => String(n).padStart(2, '0');
export function localDateStr(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return localDateStr(new Date());
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
}
export function utcDateStr(d) {
  const dt = d instanceof Date ? d : new Date(d);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}
export function localTimeStr(iso) {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso).slice(11, 16);
  return `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
}
export const today = () => localDateStr(new Date());
export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
export function isCapsuleEnabled(id) {
  if (!id) return false;
  const enabled = wb.manifest?.modules?.enabled;
  if (Array.isArray(enabled)) {
    return enabled.some((m) => (typeof m === "string" ? m === id : m?.id === id || m?.moduleId === id));
  }
  return (wb.manifest?.enabledCapsules || []).includes(id);
}
export function isLegacyJoshMoneyBook() {
  return String(wb.book || '').startsWith('jm-');
}

/** Formats integer cents. Pure display — no arithmetic on amounts beyond splitting digits. */
export function fmt(cents, { sign = false } = {}) {
  if (cents === null || cents === undefined || Number.isNaN(cents)) return '--';
  const neg = cents < 0;
  const abs = String(Math.abs(Math.trunc(cents))).padStart(3, '0');
  const whole = abs.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const s = `$${whole}.${abs.slice(-2)}`;
  return neg ? `-${s}` : sign && cents > 0 ? `+${s}` : s;
}

/** Integer cents → plain decimal string for tool arguments ("12345" → "123.45"). */
export function centsToArg(cents) {
  const abs = String(Math.abs(cents)).padStart(3, '0');
  return `${cents < 0 ? '-' : ''}${abs.slice(0, -2)}.${abs.slice(-2)}`;
}

export const pillFor = (role) => ({ income_green: 'pill-income', expense_red: 'pill-expense', tax_blue: 'pill-tax' })[role] || 'pill-subtle';

export function toast(msg, kind = 'info') {
  let el = $('obb-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'obb-toast';
    el.setAttribute('role', 'status');
    el.style.cssText = 'position:fixed;left:50%;bottom:150px;transform:translateX(-50%);z-index:9999;max-width:min(560px,calc(100vw - 32px));padding:10px var(--space-4);border-radius:var(--radius-md);font-size:var(--fs-sm);line-height:1.45;box-shadow:var(--shadow-popover);transition:opacity .2s;pointer-events:none;';
    document.body.appendChild(el);
  }
  const interactive = /<(?:button|a)\b/i.test(String(msg ?? ''));
  el.style.background = kind === 'error' ? 'var(--expense-bg)' : kind === 'ok' ? 'var(--income-bg)' : 'var(--bg-surface-elevated)';
  el.style.color = kind === 'error' ? 'var(--expense-text)' : kind === 'ok' ? 'var(--income-text)' : 'var(--text-primary)';
  el.style.border = '1px solid var(--border-default)';
  el.innerHTML = msg;
  el.style.opacity = '1';
  el.style.pointerEvents = interactive ? 'auto' : 'none';
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.opacity = '0'; el.style.pointerEvents = 'none'; }, kind === 'error' ? 7000 : 3500);
}

export function explain(e) {
  const zh = e.code && ERROR_ZH[e.code];
  const hint = e.recoveryHint ? `<div style="margin-top:var(--space-1);opacity:.85;">${esc(e.recoveryHint)}</div>` : '';
  return `<strong>${esc(e.code || '出错了')}</strong> ${esc(zh ? `${zh}（${e.message}）` : e.message)}${hint}`;
}

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('openbizbooks', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

export async function idbGet(key) {
  const db = await idb();
  return new Promise((res, rej) => {
    const q = db.transaction('kv').objectStore('kv').get(key);
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}

export async function idbSet(key, val) {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction('kv', 'readwrite');
    t.objectStore('kv').put(val, key);
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
  });
}

export async function idbDel(key) {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction('kv', 'readwrite');
    t.objectStore('kv').delete(key);
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
  });
}

export async function idbKeys() {
  const db = await idb();
  return new Promise((res, rej) => {
    const q = db.transaction('kv').objectStore('kv').getAllKeys();
    q.onsuccess = () => res(q.result || []);
    q.onerror = () => rej(q.error);
  });
}

/** 多个标签页同时备份时，用浏览器的 Web Locks 排队（没有就只在本页内排队）。 */
const tabLock = (fn) => (globalThis.navigator?.locks?.request ? navigator.locks.request('obb-local-backups', fn) : fn());

/** H5 本机滚动备份：当前 + 上一份 + 最近 3 个 UTC 日各第一份与最后一份（最多 8 份），放在同一个 IndexedDB 里（见 backup-rotation.mjs）。 */
export const localBackups = withHealth(createLocalBackups({ get: idbGet, set: idbSet, del: idbDel, keys: idbKeys, lock: tabLock }), backupHealth);

// 本机备份连续失败满 2 次：弹一次说明（同步条上的提示由 renderHeader 随状态显示 / 清除）。
backupHealth.listen(({ tripped }) => {
  if (tripped) { const n = backupHealth.notice({ signedIn: !!wb.cloud?.signedIn }); if (n) toast(esc(n.text), 'error'); }
  wb.onRenderHeader?.();
});

/**
 * 把当前内存里的账本存一份备份；失败（空间不足等）只吞掉，绝不影响记账、同步和刷新。
 * 同步前的备份（reason = 'sync'）有最小间隔：离上一份太近就不再导出整库、不再新增；热更前传 force 不受限。没登录也照做。
 */
export async function backupLedgerLocal(reason, opts = {}) {
  try {
    const minIntervalMs = opts.force ? 0 : (opts.minIntervalMs ?? (reason === 'sync' ? SYNC_MIN_INTERVAL_MS : 0));
    if (minIntervalMs) { try { if (await localBackups.tooSoon(minIntervalMs)) return null; } catch { /* 读不了索引：继续试着存，失败会记入提示 */ } }
    return await localBackups.add(wb.k.exportDb(), { reason, pack: wb.packId || '', minIntervalMs, ...opts });
  } catch { return null; }
}

let saveTimer = null;
export function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await idbSet('ledger', wb.k.exportDb());
    } catch (e) {
      toast(`本地保存失败：${esc(e.message)}`, 'error');
    }
    wb.onScheduleSync();
  }, 150);
}

export function rpc(method, params = {}) {
  // 工具调用带上本机「今天」，缺省日期不再按 UTC 算（北美晚上不会记成明天）
  const base = method === 'tools.call' ? { localDate: localDateStr(new Date()) } : {};
  return wb.k.call(method, { now: nowIso(), deviceId: 'web', ...base, ...params });
}

/**
 * @template {keyof import('../../../types/obb-contracts.js').ObbToolMap} K
 * @param {K} name
 * @param {import('../../../types/obb-contracts.js').ObbToolMap[K]['args']} [args]
 * @param {import('../../../types/obb-contracts.js').CallerOrigin} [caller]
 * @returns {import('../../../types/obb-contracts.js').ObbToolMap[K]['result']}
 */
export function tool(name, args = {}, caller = OWNER) {
  return toolForBook(wb.book, name, args, caller);
}

/** P0-4：在指定账本上调工具（跨账本确认卡批准写回它自己的账本，不切当前账本）。 */
export function toolForBook(bookId, name, args = {}, caller = OWNER) {
  const receiptDriveId = bookId === wb.book && (wb.receipt?.cloudDriveFileId
    || wb.receipt?.driveFileId
    || (wb.receipt?.receiptId ? `local:${wb.receipt.receiptId}` : null));
  const withReceipt = RECEIPT_TOOLS.has(name) && Boolean(receiptDriveId) && !args.drive_file_id;
  if (withReceipt) args = { ...args, drive_file_id: receiptDriveId };
  // P1 学习闭环：确认前先看一眼卡（工具/商家/科目/来源），回报时带上统计字段。
  let trustCard = null;
  if (name === 'resolve_proposal' && args.proposal_id) {
    try {
      const pending = rpc('tools.call', { bookId, name: 'list_pending_proposals', arguments: {}, callerOrigin: caller, capsules: wb.capsules }).proposals || [];
      trustCard = pending.find((p) => p.proposalId === args.proposal_id) || null;
    } catch { trustCard = null; }
  }
  const res = rpc('tools.call', { bookId, name, arguments: args, callerOrigin: caller, capsules: wb.capsules });
  if (withReceipt && !args.dry_run && res?.proposalId) { wb.onClearReceipt(); }
  // P0-4：老板批准/拒绝后立即回报云端，外部 AI 马上知道结果（不等下一次备份上传）。
  // 所有确认路径都走这里，一处覆盖；本机 Bibi 自己的卡云端匹配不到会如实忽略。
  if (name === 'resolve_proposal' && args.proposal_id && (args.decision === 'approve' || args.decision === 'reject')) {
    try {
      wb.onProposalResolved?.({
        bookId,
        proposalId: args.proposal_id,
        decision: args.decision === 'approve' ? 'approved' : 'rejected',
        resolvedEntityType: res?.proposal?.resolvedEntityType || res?.resolvedEntityType || null,
        resolvedEntityId: res?.proposal?.resolvedEntityId || res?.resolvedEntityId || null,
        summary: String(res?.summary || '').slice(0, 300),
        resolvedAt: Date.now(),
        modified: Boolean(args.override && Object.keys(args.override).length),
        // 本机 Bibi 的卡（非外部排队、非老板自己输入）单独记学习统计；外部卡云端按排队记录记。
        ...(trustCard && !inboxSourceForProposal(null, args.proposal_id) && !String(trustCard.actor || '').startsWith('owner')
          ? (() => { const facts = cardTrustFacts(trustCard); return {
              sourceKey: 'bibi', toolName: trustCard.toolName || '',
              merchantNorm: facts.merchantNorm, accountCode: facts.accountCode,
              amountCents: facts.amountCents,
            }; })()
          : {}),
      });
    } catch { /* 回报失败不挡确认本身，队列会在下次同步补发 */ }
  }
  return res;
}

const DEFAULT_ACCOUNT_ZH = OFFICIAL_ACCOUNT_ZH;

const IMPORTED_NAME_ZH = {
  cash: '现金', chequing: '支票账户', checking: '支票账户', savings: '储蓄账户',
  advertising: '广告推广', 'purchases/cost of materials': '进货 / 材料成本',
  'vehicle expenses': '车辆费用', 'motor vehicle expenses': '车辆费用',
  'meals and entertainment': '餐饮招待', 'office expenses': '办公费用',
  supplies: '耗材物料', rent: '房租', utilities: '水电煤网',
  subcontracts: '外包分包', 'repairs and maintenance': '维修保养',
  'telephone and utilities': '电话与水电', 'telephone and internet': '电话与网络',
  'professional fees': '专业服务费', insurance: '商业保险',
  'interest and bank charges': '银行手续费与利息', 'bank charges and interest': '银行手续费与利息',
  'delivery, freight, and express': '运费快递', travel: '差旅费',
  'salaries, wages, and benefits': '工资福利', 'salaries and wages': '工资薪金', 'other expenses': '其他支出',
};

export function acctName(code, name) {
  const d = DEFAULT_ACCOUNT_ZH[String(code ?? '')];
  if (d && (!name || name === d[0])) return d[1];
  const lower = name ? String(name).trim().toLowerCase() : '';
  if (lower.startsWith('non-operating in')) return '非经营收入（不进税表）';
  if (lower.startsWith('non-operating')) return '非经营支出（不进税表）';
  const mapped = lower && IMPORTED_NAME_ZH[lower];
  return mapped || name || String(code ?? '');
}

let postApproveReceiptHook = null;
export function registerPostApproveReceiptHook(fn) { postApproveReceiptHook = typeof fn === 'function' ? fn : null; }

/** Owner action in-app: stage a proposal and approve it in the same click (one ledger path). */
export function ownerDo(name, args) {
  const staged = tool(name, { idempotency_key: uid(), ...args });
  if (!staged.proposalId) return staged;
  const res = tool('resolve_proposal', { proposal_id: staged.proposalId, decision: 'approve' });
  postApproveReceiptHook?.(res, wb.book);
  persist();
  return res;
}

export function act(fn, okMsg) {
  try {
    const r = fn();
    wb.onRenderAll();
    if (okMsg) toast(okMsg, 'ok');
    return r;
  } catch (e) {
    toast(explain(e), 'error');
    return null;
  }
}

const EMBEDDED_TAB_ROOTS = new Set(['obb-invoicing', 'obb-payroll', 'obb-tax-root']);

let modalTopZ = 100;
export function modal(id, html, maxWidth = '520px') {
  let el = $(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.className = 'modal-overlay';
    document.body.appendChild(el);
  } else if (document.body && document.body.lastElementChild !== el) {
    document.body.appendChild(el);
  }
  const curZ = Number(el.style.zIndex || 0);
  if (!el.classList.contains('active') || curZ < modalTopZ) {
    modalTopZ += 1;
    el.style.zIndex = String(modalTopZ);
  }
  el.innerHTML = `<div class="modal-window" style="max-width:${maxWidth};">${html}</div>`;
  el.classList.add('active', 'open');
  el.style.display = 'flex';
  return el;
}

export function closeModal(id) {
  if (EMBEDDED_TAB_ROOTS.has(id)) return;
  const el = $(id);
  if (el) {
    el.classList.remove('active', 'open');
    el.style.display = 'none';
    el.style.zIndex = '';
  }
}

const tabScrollPos = new Map();
let tabSwitchHook = null;
let lastMainTab = 'home';
export function registerOnTabSwitch(fn) { tabSwitchHook = typeof fn === 'function' ? fn : null; }

const TAB_ALIASES = { ideas: 'home', goals: 'ledger', log: 'ledger', inv: 'invoices', pay: 'payroll', colleague: 'home' };

export function switchTab(rawTab) {
  const tab = TAB_ALIASES[rawTab] || rawTab || 'home';
  const prevTab = document.body?.dataset?.activeTab || 'home';
  if (prevTab !== tab) {
    const curY = typeof scrollY === 'number' ? scrollY : 0;
    tabScrollPos.set(prevTab, curY);
  }
  if (tab !== 'toolbox') lastMainTab = tab;
  $('muse-drawer-overlay')?.classList?.remove('open');
  const ORDER = ['home', 'ledger', 'invoices', 'payroll', 'tax'];
  const dir = ORDER.indexOf(tab) >= 0 && ORDER.indexOf(prevTab) >= 0 ? (ORDER.indexOf(tab) >= ORDER.indexOf(prevTab) ? 'fwd' : 'back') : (tab === 'toolbox' || tab === 'overview' ? 'fwd' : 'back');
  if (document.body?.dataset) { document.body.dataset.navDir = dir; document.body.dataset.activeTab = tab; }
  const navTab = tab === 'payroll' ? 'invoices' : tab; // 工资并入底栏「单据」
  document.querySelectorAll('.tab-nav-btn, .mobile-nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === navTab));
  document.querySelectorAll('.workbench-tab-panel').forEach((p) => p.classList.toggle('active', p.id === `pane-${tab}`));
  const bar = $('wb-bottom-bar');
  if (bar) bar.style.display = tab === 'home' ? '' : 'none';
  if (prevTab !== tab) {
    const restoreY = tabScrollPos.get(tab) ?? 0;
    if (typeof scrollTo === 'function') scrollTo(0, restoreY);
  }
  tabSwitchHook?.(tab);
  wb.onDrawCharts();
}

export function goBackMainTab() {
  switchTab(lastMainTab || 'home');
}

export function applyTheme(t) {
  wb.theme = t;
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('obb_theme', t); } catch { /* private mode */ }
  try { window.ObbAndroid?.postMessage(JSON.stringify({ type: 'theme', dark: t === 'dark' })); } catch { /* 旧壳没有该消息，忽略 */ } // 安卓状态栏图标随深浅色切换
  const btn = $('btn-wb-theme');
  if (btn) btn.innerHTML = icons.render(t === 'dark' ? 'sun' : 'moon', 18);
}

export function autoGrow(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
}

export function watchCommandBar() {
  const bar = $('wb-bottom-bar');
  if (!bar) return;
  const nav = document.querySelector('.mobile-bottom-nav');
  let baseH = window.innerHeight || 0;
  let baseW = window.innerWidth || 0;
  const sync = () => {
    if (nav) {
      const nh = Math.ceil(nav.getBoundingClientRect?.().height || nav.offsetHeight || 0);
      if (nh > 0) document.documentElement.style.setProperty('--nav-h', `${nh}px`);
    }
    if (!bar.offsetParent && getComputedStyle(bar).display === 'none') return;
    const fromBottom = Math.max(0, window.innerHeight - bar.getBoundingClientRect().top);
    document.documentElement.style.setProperty('--cmdbar-h', `${Math.ceil(fromBottom)}px`);
  };
  const updateKeyboard = () => {
    const vv = window.visualViewport;
    const w = window.innerWidth || 0;
    const h = window.innerHeight || 0;
    const typing = Boolean(document.body?.classList?.contains?.('typing'));
    if (Math.abs(w - baseW) > 40 || !typing) {
      baseW = w;
      baseH = h;
    } else if (h > baseH) {
      baseH = h;
    }
    const vvCovered = vv ? Math.max(0, h - vv.height - vv.offsetTop) : 0;
    const isTouchEnv = Boolean(
      document.body?.classList?.contains?.('obb-native')
      || window.matchMedia?.('(pointer: coarse)')?.matches,
    );
    const resizeCovered = typing && isTouchEnv && (baseH - h) > 120;
    const kbOpen = vvCovered > 120 || resizeCovered;
    document.body?.classList?.toggle?.('keyboard-open', kbOpen);
    document.documentElement.style.setProperty('--kb-h', `${vvCovered > 120 ? Math.ceil(vvCovered) : 0}px`);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(sync);
    else sync();
  };
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(sync);
    ro.observe(bar, { box: 'border-box' });
    if (nav) ro.observe(nav, { box: 'border-box' });
  }
  addEventListener('resize', updateKeyboard);
  sync();
  const vv = window.visualViewport;
  if (vv) {
    vv.addEventListener('resize', updateKeyboard);
    vv.addEventListener('scroll', updateKeyboard);
  }
}
