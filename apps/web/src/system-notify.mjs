// 用途：系统级提醒统一层——分类开关（待确认卡/到期账单/工资税务截止/同步异常）、
// 同类合并防刷屏、桌面壳原生通知桥（window.OBBDesktop.notify）优先、
// 网页版浏览器 Notification + Web Push（订阅在 proposal-notify）、点击直达对应页面。
// 原生 APNs/FCM 需新版移动壳提审，这里不冒充已做；移动端走 Web Push/邮件/应用内轮询。

export const NOTIFY_CATEGORIES = [
  { id: 'confirm', label: '待确认卡', hint: '外部 AI 提卡、需要你确认时' },
  { id: 'bills', label: '到期账单', hint: '账单/发票 7 天内到期或已逾期' },
  { id: 'deadlines', label: '工资 / 税务截止', hint: '销售税申报、工资汇款等截止临近' },
  { id: 'sync', label: '同步异常', hint: '云同步连续失败或登录过期' },
];

const PREF_KEY = 'obb_notify_prefs_v1';
const SENT_KEY = 'obb_notify_sent_v1';
const COALESCE_MS = 5 * 60 * 1000; // 同类 5 分钟内只发一条（合并计数）

export function notifyPrefs() {
  const defaults = Object.fromEntries(NOTIFY_CATEGORIES.map((c) => [c.id, true]));
  try {
    const saved = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
    return { ...defaults, ...saved };
  } catch { return defaults; }
}

export function setNotifyPref(category, enabled) {
  const prefs = { ...notifyPrefs(), [category]: Boolean(enabled) };
  try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { /* private mode */ }
  return prefs;
}

function sentLog() {
  try { return JSON.parse(localStorage.getItem(SENT_KEY) || '{}'); } catch { return {}; }
}

/** 纯函数：同类合并判定。返回 {send, count}；窗口内重复只累计不重发。 */
export function coalesceDecision(log, category, key, now = Date.now()) {
  const prev = log[`${category}:${key}`];
  if (prev && now - prev.at < COALESCE_MS) return { send: false, count: (prev.count || 1) + 1 };
  return { send: true, count: 1 };
}

export function desktopBridge() {
  return typeof window !== 'undefined' && window.OBBDesktop?.notify ? window.OBBDesktop : null;
}

export function systemNotifySupported() {
  return Boolean(desktopBridge())
    || (typeof Notification !== 'undefined');
}

export async function requestSystemNotifyPermission() {
  if (desktopBridge()) return 'granted'; // 桌面壳走操作系统通知中心，权限由系统管理
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  try { return await Notification.requestPermission(); } catch { return 'denied'; }
}

/**
 * 发一条系统提醒。category 受设置开关控制；key 相同同类 5 分钟合并。
 * target: {tab, confirmId, bookId, url} 点击直达（桌面桥传 url，浏览器通知 onclick 跳转）。
 * 返回 'sent' | 'coalesced' | 'disabled' | 'unsupported' | 'no-permission'。
 */
export function systemNotify({ category, key = '', title, body = '', target = {} }) {
  if (!notifyPrefs()[category]) return 'disabled';
  const log = sentLog();
  const decision = coalesceDecision(log, category, key || title);
  log[`${category}:${key || title}`] = { at: Date.now(), count: decision.count };
  // 清理过期记录，避免无限增长
  for (const [k, v] of Object.entries(log)) if (Date.now() - v.at > 7 * 24 * 3600 * 1000) delete log[k];
  try { localStorage.setItem(SENT_KEY, JSON.stringify(log)); } catch { /* private mode */ }
  if (!decision.send) return 'coalesced';
  const url = target.url
    || (target.confirmId ? `/?confirm=${encodeURIComponent(target.confirmId)}${target.bookId ? `&book=${encodeURIComponent(target.bookId)}` : ''}` : '/');
  const bridge = desktopBridge();
  if (bridge) {
    try { bridge.notify({ title, body, url, tag: `obb-${category}` }); return 'sent'; } catch { /* fall through */ }
  }
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission !== 'granted') return 'no-permission';
  try {
    const n = new Notification(title, { body, tag: `obb-${category}`, renotify: false });
    n.onclick = () => {
      try { window.focus(); } catch { /* ignore */ }
      if (target.tab && window.OBB?.app?.switchTab) window.OBB.app.switchTab(target.tab);
      else if (url && url !== '/') location.href = url;
      n.close();
    };
    return 'sent';
  } catch { return 'unsupported'; }
}

/** 设置区 HTML：分类开关 + 权限状态（中英双语走 i18n 词典）。 */
export function notifySettingsHtml(esc) {
  const prefs = notifyPrefs();
  const bridge = desktopBridge();
  const perm = bridge ? '桌面版系统通知已就绪'
    : typeof Notification === 'undefined' ? '这个浏览器不支持系统通知（邮件 + 应用内提醒照常）'
    : Notification.permission === 'granted' ? '系统通知已允许'
    : Notification.permission === 'denied' ? '系统通知被浏览器拒绝，请在浏览器/系统设置里允许'
    : '系统通知还没开启';
  const rows = NOTIFY_CATEGORIES.map((c) => `
        <label class="m-cell">
          <div class="m-cell-body">
            <span class="m-cell-label" style="font-weight:700;">${esc(c.label)}</span>
            <span class="m-cell-sub">${esc(c.hint)}</span>
          </div>
          <input type="checkbox" ${prefs[c.id] ? 'checked' : ''} onchange="window.OBB.app.setNotifyPrefUi('${c.id}', this.checked)">
        </label>`).join('');
  return `
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-label" style="font-weight:700;">系统提醒</span>
          <span class="m-cell-sub">${esc(perm)}。同类提醒 5 分钟内合并一条，不刷屏；点开直达对应卡片/页面。</span>
        </div>
        ${!bridge && typeof Notification !== 'undefined' && Notification.permission === 'default'
          ? '<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.requestNotifyPermissionUi()">开启系统通知</button>' : ''}
        </div>${rows}`;
}
