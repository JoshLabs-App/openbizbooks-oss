// 用途：千人千面行业定制交互（首次见面 5 题、国家与地区税率绑定、一句话职业实时识别与行业看板挂件）。

import { INDUSTRIES, MONEY_CHANNELS, normalizeColleagueName } from './colleague.mjs';
import { hBars } from './charts.mjs';
import { wb, CA_REGIONS, icons, $, esc, fmt, toast, explain, persist, rpc, switchTab } from './wb-state.mjs';
import { getUiLang } from './i18n.mjs';
import { MEET_STEPS, CURRENCY_OPTIONS, defaultCurrencyForCountry, localizedExamples, sendFunnel } from './onboarding-core.mjs';

const CA_REGION_LABELS = {
  ON: 'ON 安大略 · 13% HST', BC: 'BC 卑诗 · 5% GST+7% PST', AB: 'AB 阿尔伯塔 · 5% GST',
  QC: 'QC 魁北克 · 14.975%', NS: 'NS 新斯科舍 · 14% HST', NB: 'NB 新不伦瑞克 · 15% HST',
  NL: 'NL 纽芬兰 · 15% HST', PE: 'PE 爱德华王子岛 · 15% HST', MB: 'MB 曼尼托巴 · 5% GST+7% PST',
  SK: 'SK 萨斯喀彻温 · 5% GST+6% PST', NT: 'NT 西北地区 · 5% GST', NU: 'NU 努纳武特 · 5% GST',
  YT: 'YT 育空 · 5% GST',
};
const COUNTRY_OPTIONS = [
  { id: 'CA', label: '加拿大 (CA · 官方税包)', currency: 'CAD', defaultRegion: 'ON' },
  { id: 'US', label: '美国 (US · 官方税包)', currency: 'USD', defaultRegion: 'CA' },
  { id: 'GB', label: '英国 (GB · 非官方参考模板)', currency: 'GBP', defaultRegion: '' },
  { id: 'AU', label: '澳大利亚 (AU · 非官方参考模板)', currency: 'AUD', defaultRegion: '' },
  { id: 'SG', label: '新加坡 (SG · 非官方参考模板)', currency: 'SGD', defaultRegion: '' },
];
const MODULE_ZH = {
  'mod-invoicing': '开发票',
  'mod-mileage': '行车里程抵扣',
  'mod-projects': '工程项目核算',
  'mod-recurring': '周期账单与提醒',
  'mod-assets': '固定资产折旧',
  'mod-payroll': '加美工资单',
  'mod-clients-map': '客户地图',
};

const meetDismissed = {};
let meet = null;

function bookInfo() {
  try { return rpc('book.get', { bookId: wb.book }); } catch { return null; }
}

export const colleagueName = (b) => normalizeColleagueName(b?.profile?.colleagueName);

export function tradeBadgeLabel(b) {
  const trade = (b?.profile?.tradeLabel || '').trim();
  if (trade) return trade;
  const id = (b?.profile?.industry || '').trim();
  if (!id) return '';
  return INDUSTRIES.find((i) => i.id === id)?.label || '';
}

export function industryExamples(b) {
  const ind = b?.profile?.industry || '';
  const trade = b?.profile?.tradeLabel || '';
  if (ind || trade) {
    try {
      const p = rpc('industry.preview', { industry: ind || undefined, tradeText: trade });
      if (Array.isArray(p?.examples) && p.examples.length) return localizedExamples(p.examples, getUiLang());
    } catch { /* fallback */ }
  }
  return localizedExamples([], getUiLang());
}

export function isMeetActive() {
  return Boolean(meet && meet.book === wb.book);
}

export function resetMeet() {
  meet = null;
}

export function shouldShowMeet(b) {
  if (meet && meet.book !== wb.book) meet = null;
  return Boolean(meet || (!b?.profile?.onboardedAt && !meetDismissed[wb.book]));
}

function renderTradePreviewBox(tradeText, selectedIndustry) {
  const txt = String(tradeText || '').trim();
  if (!txt && (!selectedIndustry || selectedIndustry === 'other')) {
    return '<div class="meet-trade-hint">不选固定按钮也行：上面直接打字说你做什么（如「独立电工」「美甲美睫」「跑 Uber」），自动配齐专属分类与工具。</div>';
  }
  let p;
  try { p = rpc('industry.preview', { tradeText: txt, industry: selectedIndustry || undefined }); } catch { return ''; }
  const accts = (p.accounts || []).map((a) => a.name).slice(0, 3).join('、');
  const mods = (p.recommendedModules || []).map((m) => MODULE_ZH[m] || m).join('、');
  return `
    <div class="meet-trade-preview">
      <div class="meet-trade-preview-main">
        <strong>已匹配「${esc(p.displayLabel)}」</strong><span class="pill pill-subtle">${esc(p.industryLabel)}</span>
        <div class="meet-trade-preview-sub">
          ${accts ? `专属分类：${esc(accts)}` : '通用个体收支分类'}${mods ? ` · 自动开启：${esc(mods)}` : ''}
        </div>
      </div>
      <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.meetPickTrade()">就按这个来</button>
    </div>`;
}

export function renderMeet(b = bookInfo()) {
  if (!meet || meet.book !== wb.book) meet = { book: wb.book, step: 0, answers: {} };
  const step = MEET_STEPS[meet.step];
  const a = meet.answers;
  const n = `${meet.step + 1} / ${MEET_STEPS.length}`;
  const footBtn = meet.step === 0
    ? `<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.meetLater()">稍后再填</button>`
    : `<button class="btn btn-secondary btn-sm" onclick="window.OBB.app.meetNext(null)">跳过此步</button>`;
  const opt = (val, label, on) => `<button class="meet-opt${on ? ' on' : ''}" onclick="window.OBB.app.meetNext(${esc(JSON.stringify(val))})">${esc(label)}</button>`;
  let q = '', body = '';
  if (step === 'ownerName') {
    q = '你好，我是你的财务助手 Bibi。以后怎么称呼你？';
    body = `<input id="meet-input" class="command-input-field" maxlength="40" placeholder="例如：王老板、陈姐" value="${esc(a.ownerName ?? b?.profile?.ownerName ?? '')}"
      onkeydown="if(event.key==='Enter')window.OBB.app.meetNext(this.value)">
      <button class="btn btn-primary btn-sm" onclick="window.OBB.app.meetNext(document.getElementById('meet-input').value)">下一步</button>`;
  } else if (step === 'regionTax') {
    const curCountry = a.country ?? b?.country ?? 'CA';
    const curRegion = a.region ?? (curCountry === (b?.country || 'CA') ? (b?.region || 'ON') : (COUNTRY_OPTIONS.find((c) => c.id === curCountry)?.defaultRegion || ''));
    const isOfficial = curCountry === 'CA' || curCountry === 'US';
    q = `${a.ownerName ? `${esc(a.ownerName)}，` : ''}你的生意在哪个国家/地区？我按当地税率自动算税：`;
    const countryOpts = COUNTRY_OPTIONS.map((c) => `<option value="${c.id}"${c.id === curCountry ? ' selected' : ''}>${esc(c.label)}</option>`).join('');
    const regionCtrl = curCountry === 'CA'
      ? `<select id="meet-region" class="command-input-field" onchange="window.OBB.app.meetToggle('region:'+this.value)">${CA_REGIONS.map((r) => `<option value="${r}"${r === curRegion ? ' selected' : ''}>${esc(CA_REGION_LABELS[r] || r)}</option>`).join('')}</select>`
      : curCountry === 'US'
        ? `<input id="meet-region" class="command-input-field" maxlength="8" placeholder="州代码，如 CA、NY、TX" value="${esc(curRegion)}" onchange="window.OBB.app.meetToggle('region:'+this.value)">`
        : `<input id="meet-region" class="command-input-field" maxlength="8" placeholder="地区代码（选填）" value="${esc(curRegion)}" onchange="window.OBB.app.meetToggle('region:'+this.value)">`;
    const note = isOfficial
      ? '<div class="meet-trade-hint">已匹配官方税包，后续随时可在「设置 → 账本资料」修改地区或税率。</div>'
      : '<div class="meet-trade-hint" style="color:var(--expense-text);">注意：非加美地区将启用「非官方参考模板」，税率仅供参考，发薪与代扣税入账将被锁定。</div>';
    body = `
      <div class="meet-trade-box">
        <div class="settings-row">
          <select id="meet-country" class="command-input-field" onchange="window.OBB.app.meetToggle('country:'+this.value)">${countryOpts}</select>
          ${regionCtrl}
        </div>
        ${note}
        <button class="btn btn-primary btn-sm" onclick="window.OBB.app.meetNext({country:document.getElementById('meet-country').value,region:document.getElementById('meet-region').value})">确认地区与税率</button>
      </div>`;
  } else if (step === 'industry') {
    const curInd = a.industry ?? b?.profile?.industry ?? '';
    const curTrade = a.tradeText ?? b?.profile?.tradeLabel ?? '';
    q = '你做哪一行？直接一句话告诉我具体做什么，或点选下方类别——我会按这行给你配好专属分类、工具与看板：';
    body = `
      <div class="meet-trade-box">
        <div class="meet-trade-input-row">
          <input id="meet-input" class="command-input-field" maxlength="60"
            placeholder="一句话说具体营生，例如：独立电工、川菜外卖、美甲店、跑 Uber、跨境电商…"
            value="${esc(curTrade)}"
            oninput="window.OBB.app.meetTradeInput(this.value)"
            onkeydown="if(event.key==='Enter'){event.preventDefault();window.OBB.app.meetPickTrade();}">
        </div>
        <div id="meet-trade-preview">${renderTradePreviewBox(curTrade, curInd)}</div>
        <div class="meet-opt-grid">
          ${INDUSTRIES.map((i) => opt(i.id, i.label, curInd === i.id && !curTrade)).join('')}
        </div>
      </div>`;
  } else if (step === 'taxRegistered') {
    q = '你登记了销售税吗（GST/HST，美国叫 Sales Tax）？';
    body = opt(true, '登记了', b?.taxRegistered) + opt(false, '没有', !b?.taxRegistered) + opt('unknown', '不知道', false);
  } else if (step === 'fiscalCurrency') {
    const country = a.country ?? b?.country ?? 'CA';
    const curFye = a.fiscalYearEndMonth ?? b?.fiscalYearEndMonth ?? 12;
    const curCur = a.currency ?? b?.currency ?? defaultCurrencyForCountry(country);
    const monthNames = ['1 月','2 月','3 月','4 月','5 月','6 月','7 月','8 月','9 月','10 月','11 月','12 月'];
    q = '财年到几月结束？平时用哪种货币记账？（个体户多数是 12 月；加拿大默认 CAD，都可跳过以后在设置里改）';
    body = `
      <div class="meet-trade-box">
        <div class="settings-row">
          <select id="meet-fye" class="command-input-field" aria-label="财年结束月份">${monthNames.map((m, i) => `<option value="${i + 1}"${i + 1 === Number(curFye) ? ' selected' : ''}>${m}</option>`).join('')}</select>
          <select id="meet-currency" class="command-input-field" aria-label="记账货币">${CURRENCY_OPTIONS.map((c) => `<option value="${c}"${c === curCur ? ' selected' : ''}>${c}</option>`).join('')}</select>
        </div>
        <button class="btn btn-primary btn-sm" onclick="window.OBB.app.meetNext({fiscalYearEndMonth:Number(document.getElementById('meet-fye').value),currency:document.getElementById('meet-currency').value})">就这样</button>
      </div>`;
  } else if (step === 'firstEntry') {
    const ex = industryExamples(b)[0];
    q = '现在记第一笔：一句话告诉我，或拍一张小票。我会先出确认卡，你点头才入账。';
    body = `
      <div class="meet-trade-box">
        <div class="meet-trade-hint">例如：「${esc(ex)}」</div>
        <button class="btn btn-primary btn-sm" onclick="window.OBB.app.meetFirstEntry('typed')">一句话记第一笔</button>
        <button class="btn btn-secondary btn-sm" onclick="window.OBB.app.meetFirstEntry('receipt')">拍小票记第一笔</button>
      </div>`;
  } else if (step === 'connectAi') {
    q = '想让 Muse、Claude 或 ChatGPT 也能帮你查账、提记账卡吗？在它们的连接器设置里添加这个地址，用邮箱验证、选账本批准即可；批准时可以只给只读。';
    body = `
      <div class="meet-trade-box">
        <div class="meet-trade-hint" style="font-family:var(--font-mono);word-break:break-all;">https://cloud.openbizbooks.com/mcp</div>
        <button class="btn btn-primary btn-sm" onclick="window.OBB.app.meetConnectAi()">打开连接说明</button>
        <button class="btn btn-secondary btn-sm" onclick="window.OBB.app.meetNext('done')">先不用，完成</button>
      </div>`;
  } else {
    const on = a.moneyChannels ?? b?.profile?.moneyChannels ?? [];
    q = '生意上的钱一般从哪进出？可以多选（选「现金」会自动加一个零钱箱账户）。';
    body = MONEY_CHANNELS.map((c) => `<button class="meet-opt${on.includes(c.id) ? ' on' : ''}" aria-pressed="${on.includes(c.id)}" onclick="window.OBB.app.meetToggle('${c.id}')">${esc(c.label)}</button>`).join('')
      + `<button class="btn btn-primary btn-sm" onclick="window.OBB.app.meetNext(${esc(JSON.stringify(on))})">完成</button>`;
  }
  $('wb-greeting').innerHTML = `
    <div class="say-who">${icons.render('sparkles', 14)} ${esc(colleagueName(b))} <span class="say-step">${n}</span></div>
    <div class="say-text">${q}</div>
    <div class="meet-body">${body}</div>
    <div class="meet-foot">${footBtn}</div>`;
  setTimeout(() => $('meet-input')?.focus(), 30);
}

export function meetTradeInput(val) {
  if (!meet) return;
  meet.answers.tradeText = String(val || '');
  const box = $('meet-trade-preview');
  if (box) box.innerHTML = renderTradePreviewBox(meet.answers.tradeText, meet.answers.industry);
}

export function meetPickTrade() {
  if (!meet) return;
  const raw = ($('meet-input')?.value ?? meet.answers.tradeText ?? '').trim();
  const prev = rpc('industry.preview', { tradeText: raw, industry: meet.answers.industry || undefined });
  meet.answers.industry = prev.industry;
  meet.answers.tradeText = prev.tradeLabel || '';
  meet.step += 1;
  if (meet.step < MEET_STEPS.length) { renderMeet(bookInfo()); return; }
  finishMeet();
}

export function meetNext(value) {
  if (!meet) return;
  const step = MEET_STEPS[meet.step];
  sendFunnel(`step_${step}`, { lang: getUiLang(), region: meet.answers.region || bookInfo()?.region });
  if (value !== null && value !== undefined) {
    if (step === 'fiscalCurrency' && typeof value === 'object') {
      meet.answers.fiscalYearEndMonth = Number(value.fiscalYearEndMonth) || 12;
      meet.answers.currency = String(value.currency || 'CAD').toUpperCase();
    } else if (step === 'regionTax' && typeof value === 'object') {
      meet.answers.country = String(value.country || 'CA').trim().toUpperCase();
      meet.answers.region = String(value.region || '').trim().toUpperCase();
    } else {
      meet.answers[step] = typeof value === 'string' ? value.trim() : value;
      if (step === 'industry') meet.answers.tradeText = ($('meet-input')?.value || '').trim();
    }
  }
  meet.step += 1;
  if (meet.step < MEET_STEPS.length) { renderMeet(bookInfo()); return; }
  finishMeet();
}

export function meetToggle(id) {
  const b = bookInfo();
  if (!meet) meet = { book: wb.book, step: 0, answers: {} };
  if (String(id).startsWith('country:')) {
    const code = String(id).slice('country:'.length).toUpperCase();
    meet.answers.country = code;
    const preset = COUNTRY_OPTIONS.find((c) => c.id === code);
    meet.answers.region = preset ? preset.defaultRegion : '';
    renderMeet(b);
    return;
  }
  if (String(id).startsWith('region:')) {
    meet.answers.region = String(id).slice('region:'.length).trim().toUpperCase();
    return;
  }
  const cur = new Set(meet.answers.moneyChannels ?? b?.profile?.moneyChannels ?? []);
  cur.has(id) ? cur.delete(id) : cur.add(id);
  meet.answers.moneyChannels = [...cur];
  renderMeet(b);
}

export function finishMeet() {
  const a = meet?.answers || {};
  sendFunnel('meet_done', { lang: getUiLang(), region: a.region || bookInfo()?.region });
  meet = null;
  let applied = null;
  try {
    const curBook = bookInfo();
    if (a.country || a.region !== undefined) {
      const geoChanges = {};
      if (a.country) {
        geoChanges.country = a.country;
        const preset = COUNTRY_OPTIONS.find((c) => c.id === a.country);
        if (preset && !curBook?.currencyLocked) geoChanges.currency = preset.currency;
      }
      if (a.region !== undefined) geoChanges.region = a.region;
      if (Object.keys(geoChanges).length) rpc('book.update', { bookId: wb.book, changes: geoChanges });
    }
    const fiscalChanges = {};
    if (a.fiscalYearEndMonth) fiscalChanges.fiscalYearEndMonth = a.fiscalYearEndMonth;
    if (a.currency && !curBook?.currencyLocked && a.currency !== curBook?.currency) fiscalChanges.currency = a.currency;
    if (Object.keys(fiscalChanges).length) rpc('book.update', { bookId: wb.book, changes: fiscalChanges });
    const hasTrade = Boolean(a.industry || (a.tradeText && a.tradeText.trim()));
    if (hasTrade) {
      const params = {
        bookId: wb.book,
        industry: a.industry || undefined,
        tradeText: a.tradeText || '',
        capsules: wb.capsules,
      };
      if (a.ownerName !== undefined) params.ownerName = a.ownerName;
      if (a.moneyChannels !== undefined) params.moneyChannels = a.moneyChannels;
      if (a.taxRegistered === true || a.taxRegistered === false) params.taxRegistered = a.taxRegistered;
      applied = rpc('industry.apply', params);
    } else {
      const profile = { onboarded: true };
      for (const key of ['ownerName', 'moneyChannels']) if (a[key] !== undefined) profile[key] = a[key];
      const changes = { profile };
      if (a.taxRegistered === true || a.taxRegistered === false) changes.taxRegistered = a.taxRegistered;
      rpc('book.update', { bookId: wb.book, changes });
    }
    persist();
  } catch (e) { toast(explain(e), 'error'); }
  wb.onRenderAll();
  const registered = bookInfo()?.taxRegistered;
  if (a.taxRegistered === 'unknown') {
    toast(registered
      ? '没关系，我先按「已登记」记账。有税号（加拿大是 9 位数字加 RT0001）就是登记了；不是的话去「设置 → 账本资料」改一下。'
      : '没关系，我先按「没登记」记账：一年收入超过 $30,000 才必须登记，快到的时候我会提醒你。', 'ok');
    return;
  }
  if (applied && applied.industry !== 'other') {
    const mods = (applied.modulesEnabled || []).map((m) => MODULE_ZH[m] || m).join('、');
    const accts = (applied.accountsSeeded || []).map((x) => x.name).slice(0, 2).join('、');
    toast(`已按「${esc(applied.displayLabel)}」配齐专属工作台：${accts ? `分类已加「${esc(accts)}」` : ''}${mods ? `，已开启「${esc(mods)}」` : ''}。`, 'ok');
    return;
  }
  toast('好了。我先帮你盯三件事：花了什么、谁欠你钱、什么时候交税。', 'ok');
}

export function meetLater() {
  sendFunnel('meet_later', { lang: getUiLang(), region: bookInfo()?.region });
  meet = null;
  meetDismissed[wb.book] = true;
  try { rpc('book.update', { bookId: wb.book, changes: { profile: { onboarded: true } } }); persist(); } catch (e) { toast(explain(e), 'error'); }
  wb.onRenderAll();
  toast('好。想补的时候，去「设置 → 账本资料」或点我的名字。', 'info');
}

export function meetFirstEntry(kind) {
  sendFunnel(kind === 'receipt' ? 'first_entry_receipt' : 'first_entry_typed', { lang: getUiLang(), region: bookInfo()?.region });
  const ex = industryExamples(bookInfo())[0];
  // 先推进到「连接 AI」下一步建议，再让用户记第一笔（确认卡在下方对话流出）
  if (meet) { meet.step += 1; renderMeet(bookInfo()); }
  if (kind === 'receipt') { window.OBB?.app?.captureReceipt?.(); return; }
  const input = $('wb-command-input');
  if (input) { input.value = ex; setTimeout(() => input.focus(), 60); }
}
export function meetConnectAi() {
  sendFunnel('connect_ai_opened', { lang: getUiLang(), region: bookInfo()?.region });
  finishMeet();
  if (wb.cloud?.signedIn) window.OBB?.app?.openMcpConnections?.();
  else window.OBB?.app?.openCloudLogin?.();
}
export function startMeet() {
  meet = { book: wb.book, step: 0, answers: {} };
  switchTab('colleague');
  renderMeet(bookInfo());
}

export function applyIndustryFromChat(tradeText, showAnswerFn) {
  meet = null;
  const res = rpc('industry.apply', {
    bookId: wb.book,
    tradeText: String(tradeText || '').trim(),
    capsules: wb.capsules,
  });
  persist();
  wb.onRenderAll();
  showAnswerFn?.({
    tool: 'apply_industry_pack',
    summary: `专属工作台：${res.displayLabel}`,
    industryResult: {
      ...res,
      moduleLabels: (res.modulesEnabled || []).map((m) => MODULE_ZH[m] || m),
    },
  }, `已按你的描述定制：「${String(tradeText || '').trim()}」`, String(tradeText || '').trim());
  switchTab('colleague');
}

export function renderIndustryDashboardWidgets(st) {
  const cards = [];
  const hasProjects = (wb.manifest?.modules?.enabled || []).some((m) => m.id === 'mod-projects');
  if (hasProjects) {
    try {
      const rep = rpc('projects.report', { bookId: wb.book });
      const items = rep?.rankings || rep?.projects || [];
      if (items.length) {
        const rows = items.slice(0, 6).map((p) => ({
          label: p.projectName || p.name || p.docNumber || '工程项目',
          cents: p.grossProfitCents ?? p.netProfitCents ?? 0,
          tone: (p.grossProfitCents ?? 0) < 0 ? 'expense' : 'income',
        }));
        cards.push(`
          <div class="dash-card">
            <div class="dash-card-title">各工程项目赚没赚钱</div>
            <div class="dash-card-sub">收入减去主材、外包人工与里程成本后的项目毛利排行。</div>
            ${hBars(rows, fmt)}
          </div>`);
      } else {
        cards.push(`
          <div class="dash-card">
            <div class="dash-card-title">工程项目核算已就绪</div>
            <div class="dash-card-sub">记支出或开发票时关联项目，这里会自动算出每个工地扣掉主材和分包后净赚多少。</div>
          </div>`);
      }
    } catch { /* ignore if empty */ }
  }

  if (st?.mileage?.enabled) {
    const m = st.mileage;
    const unit = m.unit === 'mi' ? '英里' : '公里';
    cards.push(`
      <div class="dash-card">
        <div class="dash-card-head">
          <div class="dash-card-title">${esc(String(m.year))} 年行车里程抵扣：${fmt(m.deductionCents)}</div>
          <button class="btn btn-secondary btn-xs" onclick="window.OBB.manual.open('mileage')">记一趟</button>
        </div>
        <div class="dash-card-sub">已记 ${esc(String(m.trips))} 趟业务出行 · 累计 ${esc(String(m.distance))} ${unit}（按税局分段标准计算）</div>
      </div>`);
  }
  return cards;
}
