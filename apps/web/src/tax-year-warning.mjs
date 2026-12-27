// 用途：税表年份过期的强提示（体检 H3）。内核在工资 / 里程结果里带回 `yearWarning`（中英两份文案），
// 这里挑出来并渲染成醒目的提示条；只提示不拦截。纯函数，不依赖页面环境，便于测试。

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 从内核返回值 / 提案卡片里找出年份提示：试算结果、details、提案载荷（工资单在 payload.payload，里程同）。 */
export function pickYearWarning(x) {
  const hit = x?.yearWarning || x?.details?.yearWarning || x?.taxYearWarning
    || x?.payload?.taxYearWarning || x?.payload?.payload?.taxYearWarning || null;
  return hit && hit.code === 'TAX_TABLE_YEAR_STALE' ? hit : null;
}

/** 界面语言：浏览器语言以 en 开头用英文，其余用中文（与同步栏的判断一致）。 */
export function uiLang(nav = typeof navigator !== 'undefined' ? navigator : null) {
  return String(nav?.language || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
}

export function yearWarningText(w, lang = uiLang()) {
  if (!w) return '';
  return (lang === 'en' ? w.messageEn : w.messageZh) || w.messageEn || w.messageZh || '';
}

/** 提示条 HTML（样式 `.year-warn`，只用令牌）。没有提示返回空串。 */
export function renderYearWarning(w, lang = uiLang()) {
  if (!w) return '';
  const title = lang === 'en' ? 'Tax tables are out of date' : '税表年份已过期';
  return `<div class="year-warn" role="alert"><strong>${escHtml(title)}</strong> ${escHtml(yearWarningText(w, lang))}</div>`;
}
