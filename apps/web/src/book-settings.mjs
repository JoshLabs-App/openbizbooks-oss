// 用途：「设置（账本与备份）」手机原生分组列表与二级子页导航、底部选择触发、客户与供应商名录、整库备份导出导入与自省抽屉。

import { INDUSTRIES, normalizeColleagueName } from './colleague.mjs';
import { probePoliciesBodyHtml } from './probe-control.mjs';
import { prefsSectionsHtml } from './settings-prefs.mjs';
import { wb, NATIVE, MCP_VIEW, CA_REGIONS, icons, $, esc, today, toast, modal, closeModal, idbSet, isLegacyJoshMoneyBook, persist, rpc, tool, act, applyTheme } from './wb-state.mjs';
import { cloudSectionHtml } from './sync-bar.mjs';

const FREQ_OPTIONS = [
  ['auto', '自动估算（按季）'],
  ['monthly', '按月申报'],
  ['quarterly', '按季申报'],
  ['annual', '按年申报'],
];
const COUNTRY_LIST = [
  ['CA', '加拿大 (CA · 官方税包)'],
  ['US', '美国 (US · 官方税包)'],
  ['GB', '英国 (GB · 参考模板)'],
  ['AU', '澳大利亚 (AU · 参考模板)'],
  ['SG', '新加坡 (SG · 参考模板)'],
];
const CA_REGION_ZH = {
  ON: '安大略 ON', BC: '卑诗 BC', AB: '阿尔伯塔 AB', QC: '魁北克 QC',
  MB: '曼尼托巴 MB', SK: '萨斯喀彻温 SK', NS: '新斯科舍 NS', NB: '新不伦瑞克 NB',
  NL: '纽芬兰 NL', PE: '爱德华王子岛 PE', NT: '西北地区 NT', NU: '努纳武特 NU', YT: '育空 YT',
};
const US_REGION_LIST = [
  ['NY', '纽约州 NY'], ['CA', '加州 CA'], ['TX', '得州 TX'], ['WA', '华盛顿州 WA'],
  ['FL', '佛州 FL'], ['IL', '伊利诺伊 IL'], ['MA', '麻省 MA'], ['NJ', '新泽西 NJ'], ['GA', '佐治亚 GA'],
];
const MONTHS = ['1 月', '2 月', '3 月', '4 月', '5 月', '6 月', '7 月', '8 月', '9 月', '10 月', '11 月', '12 月'];
const ROLE_LABEL = { customer: '客户', vendor: '供应商', contractor: '外包', employee: '员工', contact: '其他' };

let settingsPage = 'root';
let contactEditing = null;
let contactCreating = false;

export function openManifestDrawer() {
  const m = tool('get_system_manifest', { as_of: today(), include_schemas: true }, MCP_VIEW);
  $('wb-manifest-drawer-output').textContent = JSON.stringify(m, null, 2);
  $('wb-manifest-drawer').classList.add('active', 'open');
  $('wb-manifest-drawer').style.display = 'flex';
}

export function closeManifestDrawer() {
  $('wb-manifest-drawer').classList.remove('active', 'open');
  $('wb-manifest-drawer').style.display = 'none';
}

function regionControlHtml(country, curRegion) {
  const opt = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(l)}</option>`).join('');
  if (country === 'CA') {
    const list = CA_REGIONS.map((r) => [r, CA_REGION_ZH[r] || r]);
    return `<div class="m-cell-right" onclick="window.OBB.app.openSelectPickerById('bp-region')">
      <select id="bp-region" class="m-cell-select" data-picker-title="选择所在省份">${opt(list, curRegion || 'ON')}</select>
      <span class="m-chevron" aria-hidden="true"></span>
    </div>`;
  }
  if (country === 'US') {
    const list = US_REGION_LIST.some(([c]) => c === curRegion) || !curRegion
      ? US_REGION_LIST
      : [[curRegion, curRegion], ...US_REGION_LIST];
    return `<div class="m-cell-right" onclick="window.OBB.app.openSelectPickerById('bp-region')">
      <select id="bp-region" class="m-cell-select" data-picker-title="选择所在州">${opt(list, curRegion || 'NY')}</select>
      <span class="m-chevron" aria-hidden="true"></span>
    </div>`;
  }
  return `<input id="bp-region" class="m-cell-input" value="${esc(curRegion || '')}" placeholder="省 / 州代码（选填）">`;
}

export function onSettingsCountryChange(country) {
  const row = $('bp-region-slot');
  if (!row) return;
  const defReg = country === 'CA' ? 'ON' : country === 'US' ? 'NY' : '';
  row.innerHTML = `<span class="m-cell-label">省 / 州</span>${regionControlHtml(country, defReg)}`;
  const curInput = $('bp-currency');
  if (curInput && !curInput.disabled) {
    if (country === 'CA') curInput.value = 'CAD';
    else if (country === 'US') curInput.value = 'USD';
    else if (country === 'GB') curInput.value = 'GBP';
    else if (country === 'AU') curInput.value = 'AUD';
    else if (country === 'SG') curInput.value = 'SGD';
  }
}

export function toggleSettingsTheme(on) {
  applyTheme(on ? 'dark' : 'light');
}

function renderSettingsRootHtml() {
  const b = wb.manifest.book;
  let fullBook = null;
  let contactCount = 0;
  try { fullBook = rpc('book.get', { bookId: wb.book }); } catch { /* ignore */ }
  try { contactCount = (rpc('contact.list', { bookId: wb.book }).contacts || []).length; } catch { /* ignore */ }
  const indId = fullBook?.profile?.industry || '';
  const indLabel = fullBook?.profile?.tradeLabel || INDUSTRIES.find((i) => i.id === indId)?.label || '通用分类';
  const regionTag = `${b.country}${b.region ? `-${b.region}` : ''}`;
  const signedIn = !!wb.cloud?.signedIn;
  const officialWarn = b.isOfficialTaxpack === false
    ? ' · <span style="color:var(--expense-text);font-weight:600;">参考模板</span>'
    : '';

  return `
    <div class="m-sheet-nav">
      <span></span>
      <span class="m-nav-title">设置</span>
      <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-settings')" aria-label="关闭">✕</button>
    </div>

    <div class="m-section">
      <div class="m-group">
        <button type="button" class="m-cell" onclick="window.OBB.app.closeModal('obb-settings'); window.OBB.app.openBookSwitcher()">
          <span class="m-cell-icon">${icons.render('ledger', 18)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label" style="font-weight:700;">${esc(b.name)}</span>
            <span class="m-cell-sub">${esc(regionTag)} · ${esc(b.currency)} · ${b.taxRegistered ? '已登记销售税' : '未登记销售税'}${officialWarn}</span>
          </div>
          <div class="m-cell-right"><span class="m-cell-val">切换账本</span><span class="m-chevron" aria-hidden="true"></span></div>
        </button>
      </div>
    </div>

    <div class="m-section">
      <div class="m-section-label">账本与偏好</div>
      <div class="m-group">
        <button type="button" class="m-cell" data-settings-nav="profile" onclick="window.OBB.app.navSettings('profile')">
          <span class="m-cell-icon">${icons.render('muse-sliders', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">账本资料与报税规则</span>
            <span class="m-cell-sub">行业画像、税区税率与申报周期</span>
          </div>
          <div class="m-cell-right"><span class="m-cell-val">${esc(indLabel)}</span><span class="m-chevron" aria-hidden="true"></span></div>
        </button>
        <button type="button" class="m-cell" data-settings-nav="contacts" onclick="window.OBB.app.navSettings('contacts')">
          <span class="m-cell-icon tone-tax">${icons.render('users', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">客户与供应商名录</span>
            <span class="m-cell-sub">电话、邮箱、地址与税号档案</span>
          </div>
          <div class="m-cell-right"><span class="m-cell-val">${contactCount} 位</span><span class="m-chevron" aria-hidden="true"></span></div>
        </button>
        <button type="button" class="m-cell" data-settings-nav="prefs" onclick="window.OBB.app.navSettings('prefs')">
          <span class="m-cell-icon tone-gray">${icons.render('sliders', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">偏好</span>
            <span class="m-cell-sub">深色、字号、自动保存、单据语言</span>
          </div>
          <span class="m-chevron" aria-hidden="true"></span>
        </button>
      </div>
    </div>

    <div class="m-section">
      <div class="m-section-label">数据与账号</div>
      <div class="m-group">
        <button type="button" class="m-cell" data-settings-nav="data" onclick="window.OBB.app.navSettings('data')">
          <span class="m-cell-icon tone-gray">${icons.render('archive', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">数据管理</span>
            <span class="m-cell-sub">备份与恢复、会计师交接包、旧版档案</span>
          </div>
          <span class="m-chevron" aria-hidden="true"></span>
        </button>
        <button type="button" class="m-cell" onclick="window.OBB.app.openBankImport()">
          <span class="m-cell-icon tone-tax">${icons.render('archive', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">银行流水导入与对账</span>
            <span class="m-cell-sub">CSV / OFX / QIF 导入，确认卡入账，已对账标记跨设备保留</span>
          </div>
          <span class="m-chevron" aria-hidden="true"></span>
        </button>
        <button type="button" class="m-cell" onclick="window.OBB.app.openMigrationImport()">
          <span class="m-cell-icon tone-tax">${icons.render('archive', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">从 QuickBooks / Xero 迁入</span>
            <span class="m-cell-sub">IIF / journal CSV 预览后逐笔确认；全量分录 CSV/JSON 导出</span>
          </div>
          <span class="m-chevron" aria-hidden="true"></span>
        </button>
        <button type="button" class="m-cell" data-settings-nav="cloud" onclick="window.OBB.app.navSettings('cloud')">
          <span class="m-cell-icon tone-tax">${icons.render('muse-monitor', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">账号与外部 AI 连接</span>
            <span class="m-cell-sub">${esc(signedIn ? (wb.cloud.email || '已登录') : '多端同步、历史迁移、AI 授权')}</span>
          </div>
          <div class="m-cell-right"><span class="m-cell-val">${signedIn ? '已登录' : '未登录'}</span><span class="m-chevron" aria-hidden="true"></span></div>
        </button>
        <div class="m-cell">
          <span class="m-cell-icon tone-gray">${icons.render('archive', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">套餐与用量</span>
            <span class="m-cell-sub" id="entitlements-line">${signedIn ? '正在读取…' : '免费开始使用；登录后可看 AI 用量'}</span>
          </div>
          <span class="m-cell-val">Free to start</span>
        </div>
        <button type="button" class="m-cell" onclick="window.OBB.app.checkAppUpdate()">
          <span class="m-cell-icon tone-gray">${icons.render('refresh', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">检查更新</span>
          </div>
          <div class="m-cell-right"><span class="m-cell-val">轻触检查</span><span class="m-chevron" aria-hidden="true"></span></div>
        </button>
      </div>
      <div class="m-section-foot">账目默认保存在本机，断网照常秒记。</div>
    </div>`;
}

export function bookProfileHtml() {
  let b;
  try { b = rpc('book.get', { bookId: wb.book }); } catch (e) { return `<div class="settings-note">读不到账本资料：${esc(e.message)}</div>`; }
  const opt = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(l)}</option>`).join('');
  const countryOpts = COUNTRY_LIST.some(([c]) => c === b.country) ? COUNTRY_LIST : [...COUNTRY_LIST, [b.country, `${b.country} · 参考模板`]];
  const indOpts = [['', '通用个体分类'], ...INDUSTRIES.map((i) => [i.id, i.label])];
  return `
    <div class="m-section">
      <div class="m-section-label">基本身份</div>
      <div class="m-group">
        <label class="m-cell">
          <span class="m-cell-label">账本名称</span>
          <input id="bp-name" class="m-cell-input" value="${esc(b.name || '')}" placeholder="我的账本">
        </label>
        <label class="m-cell">
          <span class="m-cell-label">AI 同事称呼</span>
          <input id="bp-colleague" class="m-cell-input" maxlength="40" value="${esc(normalizeColleagueName(b.profile?.colleagueName || ''))}" placeholder="默认 Bibi">
        </label>
        <label class="m-cell">
          <span class="m-cell-label">公司法定名称</span>
          <input id="bp-legal" class="m-cell-input" value="${esc(b.legalName || '')}" placeholder="印在发票/工资单抬头（选填）">
        </label>
        <label class="m-cell">
          <span class="m-cell-label">公司地址</span>
          <input id="bp-address" class="m-cell-input" value="${esc(b.profile?.address || '')}" placeholder="街道、城市、省州、邮编（选填）">
        </label>
        <label class="m-cell">
          <span class="m-cell-label">公司电话</span>
          <input id="bp-phone" class="m-cell-input" value="${esc(b.profile?.phone || '')}" placeholder="印在单据抬头（选填）">
        </label>
        <label class="m-cell">
          <span class="m-cell-label">公司邮箱</span>
          <input id="bp-email" class="m-cell-input" value="${esc(b.profile?.email || '')}" placeholder="印在单据抬头（选填）">
        </label>
      </div>
    </div>

    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">行业画像（自动配齐分类与看板）</div>
      <div class="m-group">
        <div class="m-cell" onclick="window.OBB.app.openSelectPickerById('bp-industry')">
          <span class="m-cell-label">所属行业</span>
          <div class="m-cell-right">
            <select id="bp-industry" class="m-cell-select" data-picker-title="选择所属行业">${opt(indOpts, b.profile?.industry || '')}</select>
            <span class="m-chevron" aria-hidden="true"></span>
          </div>
        </div>
        <label class="m-cell">
          <span class="m-cell-label">具体营生</span>
          <input id="bp-trade" class="m-cell-input" maxlength="60" value="${esc(b.profile?.tradeLabel || '')}" placeholder="如独立电工、美甲店">
        </label>
      </div>
    </div>

    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">国家税区与财年</div>
      <div class="m-group">
        <div class="m-cell" onclick="window.OBB.app.openSelectPickerById('bp-country')">
          <span class="m-cell-label">国家 / 税区</span>
          <div class="m-cell-right">
            <select id="bp-country" class="m-cell-select" data-picker-title="选择国家 / 税区" onchange="window.OBB.app.onSettingsCountryChange(this.value)">${opt(countryOpts, b.country || 'CA')}</select>
            <span class="m-chevron" aria-hidden="true"></span>
          </div>
        </div>
        <div class="m-cell" id="bp-region-slot">
          <span class="m-cell-label">省 / 州</span>
          ${regionControlHtml(b.country || 'CA', b.region)}
        </div>
        <label class="m-cell">
          <div class="m-cell-body">
            <span class="m-cell-label">记账币种</span>
            ${b.currencyLocked ? '<span class="m-cell-sub">已有入账分录，币种已锁定</span>' : ''}
          </div>
          <input id="bp-currency" class="m-cell-input" style="text-transform:uppercase;" maxlength="3" value="${esc(b.currency || '')}" ${b.currencyLocked ? 'disabled' : ''}>
        </label>
        <div class="m-cell" onclick="window.OBB.app.openSelectPickerById('bp-fye')">
          <span class="m-cell-label">财年结束月份</span>
          <div class="m-cell-right">
            <select id="bp-fye" class="m-cell-select" data-picker-title="选择财年结束月份">${opt(MONTHS.map((m, i) => [i + 1, m]), b.fiscalYearEndMonth)}</select>
            <span class="m-chevron" aria-hidden="true"></span>
          </div>
        </div>
      </div>
    </div>

    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">销售税（GST / HST / VAT）</div>
      <div class="m-group">
        <label class="m-cell">
          <div class="m-cell-body">
            <span class="m-cell-label">已登记销售税</span>
            <span class="m-cell-sub">开启后支出自动拆算进项税抵扣</span>
          </div>
          <input type="checkbox" id="bp-taxreg" class="m-switch" ${b.taxRegistered ? 'checked' : ''}>
        </label>
        <label class="m-cell">
          <span class="m-cell-label">销售税号</span>
          <input id="bp-taxno" class="m-cell-input" value="${esc(b.taxRegistrationNumber || '')}" placeholder="如 123456789RT0001">
        </label>
        <div class="m-cell" onclick="window.OBB.app.openSelectPickerById('bp-method')">
          <span class="m-cell-label">计税方法</span>
          <div class="m-cell-right">
            <select id="bp-method" class="m-cell-select" data-picker-title="选择计税方法">${opt([['regular', '常规法（按实际进项抵扣）'], ['quick', '简易法（Quick Method）']], b.taxMethod)}</select>
            <span class="m-chevron" aria-hidden="true"></span>
          </div>
        </div>
        <div class="m-cell" onclick="window.OBB.app.openSelectPickerById('bp-freq')">
          <span class="m-cell-label">申报频率</span>
          <div class="m-cell-right">
            <select id="bp-freq" class="m-cell-select" data-picker-title="选择销售税申报频率">${opt(FREQ_OPTIONS, b.taxReportingPeriod)}</select>
            <span class="m-chevron" aria-hidden="true"></span>
          </div>
        </div>
      </div>
      <div class="m-section-foot">修改省州或登记状态后，新记的账会按新税率自动计算，已入账历史记录不受影响。</div>
    </div>

    <button type="button" class="btn btn-primary" style="width:100%;margin-top:14px;" onclick="window.OBB.app.saveBookProfile()">保存账本设置</button>`;
}

export function saveBookProfile() {
  const v = (id) => $(id)?.value.trim();
  const ind = v('bp-industry') || '';
  const trade = v('bp-trade') || '';
  const colleagueVal = v('bp-colleague');
  const changes = {
    name: v('bp-name'), legalName: v('bp-legal'), country: v('bp-country'), region: v('bp-region'),
    taxRegistered: Boolean($('bp-taxreg')?.checked), taxRegistrationNumber: v('bp-taxno'),
    taxMethod: v('bp-method'), taxReportingPeriod: v('bp-freq'), fiscalYearEndMonth: Number(v('bp-fye')),
  };
  const prof = {
    ...(colleagueVal !== undefined ? { colleagueName: colleagueVal } : {}),
    ...(v('bp-address') !== undefined ? { address: v('bp-address') } : {}),
    ...(v('bp-phone') !== undefined ? { phone: v('bp-phone') } : {}),
    ...(v('bp-email') !== undefined ? { email: v('bp-email') } : {}),
  };
  if (Object.keys(prof).length) changes.profile = prof;
  if ($('bp-currency') && !$('bp-currency').disabled) changes.currency = v('bp-currency').toUpperCase();
  const ok = act(() => {
    const prev = rpc('book.get', { bookId: wb.book })?.profile || {};
    rpc('book.update', { bookId: wb.book, changes });
    if ((ind || trade) && (ind !== (prev.industry || '') || trade !== (prev.tradeLabel || ''))) {
      rpc('industry.apply', { bookId: wb.book, industry: ind || undefined, tradeText: trade, capsules: wb.capsules });
    } else if (!ind && !trade && (prev.industry || prev.tradeLabel)) {
      rpc('book.update', { bookId: wb.book, changes: { profile: { industry: '', tradeLabel: '' } } });
    }
    persist();
    return true;
  }, '账本资料与报税规则已保存 ✓');
  if (ok && $('obb-settings')?.classList.contains('active')) {
    navSettings('root');
  }
}

export function contactsHtml(filter = '') {
  let list = [];
  try { list = rpc('contact.list', { bookId: wb.book, text: filter || undefined }).contacts || []; } catch (e) { return `<div class="settings-note">读不到联系人：${esc(e.message)}</div>`; }
  if (contactEditing || contactCreating) {
    const c = contactEditing ? list.find((x) => x.id === contactEditing) || {} : {};
    const roleOpts = Object.entries(ROLE_LABEL).map(([v, l]) => `<option value="${v}" ${(c.role || 'customer') === v ? 'selected' : ''}>${l}</option>`).join('');
    return `
      <div class="m-section">
        <div class="m-section-label">${contactEditing ? '编辑联系人档案' : '新增联系人档案'}</div>
        <div class="m-group">
          <label class="m-cell"><span class="m-cell-label">姓名 / 公司 *</span><input id="ct-name" class="m-cell-input" value="${esc(c.name || '')}" placeholder="必填"></label>
          <div class="m-cell" onclick="window.OBB.app.openSelectPickerById('ct-role')">
            <span class="m-cell-label">身份类型</span>
            <div class="m-cell-right">
              <select id="ct-role" class="m-cell-select" data-picker-title="选择联系人类型">${roleOpts}</select>
              <span class="m-chevron" aria-hidden="true"></span>
            </div>
          </div>
          <label class="m-cell"><span class="m-cell-label">电话</span><input id="ct-phone" type="tel" class="m-cell-input" value="${esc(c.phone || '')}" placeholder="选填"></label>
          <label class="m-cell"><span class="m-cell-label">邮箱</span><input id="ct-email" type="email" class="m-cell-input" value="${esc(c.email || '')}" placeholder="选填"></label>
          <label class="m-cell"><span class="m-cell-label">省 / 州</span><input id="ct-region" class="m-cell-input" value="${esc(c.region || '')}" placeholder="如 ON"></label>
          <label class="m-cell"><span class="m-cell-label">税号</span><input id="ct-taxid" class="m-cell-input" value="${esc(c.taxId || '')}" placeholder="选填"></label>
          <label class="m-cell"><span class="m-cell-label">地址</span><input id="ct-address" class="m-cell-input" value="${esc(c.address || '')}" placeholder="街道与城市"></label>
        </div>
      </div>
      <div style="display:flex;gap:10px;margin-top:14px;">
        <button type="button" class="btn btn-secondary" style="flex:1;" onclick="window.OBB.app.editContact(null)">取消</button>
        <button type="button" class="btn btn-primary" style="flex:2;" onclick="window.OBB.app.saveContact()">${contactEditing ? '保存修改' : '保存联系人'}</button>
      </div>`;
  }
  return `
    <input class="obb-picker-search" style="margin-bottom:10px;" placeholder="搜索姓名、电话或邮箱…" value="${esc(filter)}" oninput="window.OBB.app.filterContacts(this.value)">
    ${list.length ? `<div class="m-group">${list.map((x) => `
      <button type="button" class="m-cell" onclick="window.OBB.app.editContact('${esc(x.id)}')">
        <span class="jm-avatar">${esc((x.name || '?').trim().slice(0, 1).toUpperCase())}</span>
        <div class="m-cell-body">
          <span class="m-cell-label">${esc(x.name)}</span>
          <span class="m-cell-sub">${esc([ROLE_LABEL[x.role] || x.role, x.phone, x.email].filter(Boolean).join(' · '))}</span>
        </div>
        <span class="m-chevron" aria-hidden="true"></span>
      </button>`).join('')}</div>`
      : '<div class="m-group"><div class="obb-picker-empty">还没有联系人。开发票或记收款时填过的客户名也会自动沉淀到这里。</div></div>'}`;
}

function renderSettingsModalContent() {
  if (settingsPage === 'profile') {
    return `
      <div class="m-sheet-nav">
        <button type="button" class="m-nav-back" onclick="window.OBB.app.navSettings('root')">‹ 设置</button>
        <span class="m-nav-title">账本资料与报税</span>
        <button type="button" class="m-nav-act" onclick="window.OBB.app.saveBookProfile()">保存</button>
      </div>
      <div id="book-profile">${bookProfileHtml()}</div>`;
  }
  if (settingsPage === 'contacts') {
    const inForm = Boolean(contactEditing || contactCreating);
    return `
      <div class="m-sheet-nav">
        <button type="button" class="m-nav-back" onclick="${inForm ? 'window.OBB.app.editContact(null)' : "window.OBB.app.navSettings('root')"}">${inForm ? '‹ 名录' : '‹ 设置'}</button>
        <span class="m-nav-title">客户与供应商</span>
        ${inForm
          ? '<button type="button" class="m-nav-act" onclick="window.OBB.app.saveContact()">保存</button>'
          : '<button type="button" class="m-nav-act" onclick="window.OBB.app.openNewContactForm()">+ 新增</button>'}
      </div>
      <div id="contacts-box">${contactsHtml()}</div>`;
  }
  if (settingsPage === 'prefs') {
    return `
      <div class="m-sheet-nav">
        <button type="button" class="m-nav-back" onclick="window.OBB.app.navSettings('root')">‹ 设置</button>
        <span class="m-nav-title">偏好</span>
        <span></span>
      </div>
      <div class="m-section">
        <div class="m-group">
        <label class="m-cell">
          <span class="m-cell-icon tone-gray">${icons.render('moon', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">深色外观</span>
          </div>
          <input type="checkbox" class="m-switch" ${wb.theme === 'dark' ? 'checked' : ''} onchange="window.OBB.app.toggleSettingsTheme(this.checked)">
        </label>
        ${NATIVE ? `
        <label class="m-cell">
          <span class="m-cell-icon tone-amber">${icons.render('lock', 17)}</span>
          <div class="m-cell-body">
            <span class="m-cell-label">面容 / 指纹锁住账本</span>
            <span class="m-cell-sub">${wb.appLockState && !wb.appLockState.available ? '这台设备尚未设置生物识别' : '切回后台后再次进入需要验证'}</span>
          </div>
          <input type="checkbox" id="applock-toggle" class="m-switch" ${wb.appLockState?.enabled ? 'checked' : ''} ${wb.appLockState && !wb.appLockState.available ? 'disabled' : ''} onchange="window.OBB.app.setAppLock(this.checked)">
        </label>` : ''}
        </div>
      </div>
      ${prefsSectionsHtml()}`;
  }
  if (settingsPage === 'data') {
    const legacy = isLegacyJoshMoneyBook();
    return `
      <div class="m-sheet-nav">
        <button type="button" class="m-nav-back" onclick="window.OBB.app.navSettings('root')">‹ 设置</button>
        <span class="m-nav-title">数据管理</span>
        <span></span>
      </div>
      <div class="m-section">
        <div class="m-group">
          <button type="button" class="m-cell" onclick="window.OBB.app.openCpaHandoverModal()">
            <span class="m-cell-icon">${icons.render('muse-mail', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">给会计师的年度报税交接包</span><span class="m-cell-sub">一页汇总说明 + 试算表与税表 CSV</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
          <button type="button" class="m-cell" onclick="window.OBB.app.openDeliveriesModal()">
            <span class="m-cell-icon">${icons.render('muse-mail', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">待发送</span><span class="m-cell-sub">你批准过的发票、会计资料，交给系统分享或邮件草稿</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
          <button type="button" class="m-cell" onclick="window.OBB.app.openInvoiceDeliveries()">
            <span class="m-cell-icon">${icons.render('muse-mail', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">发票发送记录</span><span class="m-cell-sub">已发出/送达/退信/客户打开状态与发信身份设置</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
          <button type="button" class="m-cell" onclick="window.OBB.app.exportLedger()">
            <span class="m-cell-icon tone-tax">${icons.render('download', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">下载完整账本备份</span><span class="m-cell-sub">导出 .sqlite 文件保存到本机留底</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
          <button type="button" class="m-cell" onclick="window.OBB.app.importLedger()">
            <span class="m-cell-icon tone-gray">${icons.render('archive', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">从备份文件恢复账本</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
          <button type="button" class="m-cell" onclick="window.OBB.app.openBackupRestore()">
            <span class="m-cell-icon tone-tax">${icons.render('refresh', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">备份与还原</span><span class="m-cell-sub">云端与本机历史备份，选一份还原；删除这本账也在这里</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
          <button type="button" class="m-cell" data-settings-nav="probes" onclick="window.OBB.app.navSettings('probes')">
            <span class="m-cell-icon tone-amber">${icons.render('shield', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">提醒策略与商家记忆</span><span class="m-cell-sub">管理自动分类规则与已归档提醒</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>
          ${legacy ? `<button type="button" class="m-cell" onclick="window.OBB.app.jmUpgradeLegacyBP()">
            <span class="m-cell-icon tone-gray">${icons.render('refresh', 17)}</span>
            <div class="m-cell-body"><span class="m-cell-label">恢复旧版档案</span><span class="m-cell-sub">把旧版发票、工资单模板补齐到这本账</span></div>
            <span class="m-chevron" aria-hidden="true"></span>
          </button>` : ''}
        </div>
      </div>`;
  }
  if (settingsPage === 'probes') {
    return `
      <div class="m-sheet-nav">
        <button type="button" class="m-nav-back" onclick="window.OBB.app.navSettings('data')">‹ 数据管理</button>
        <span class="m-nav-title">提醒与拍板记忆</span>
        <span></span>
      </div>
      <div class="m-group" style="padding:14px var(--space-4);" id="probe-policies-box">${probePoliciesBodyHtml()}</div>`;
  }
  if (settingsPage === 'cloud') {
    return `
      <div class="m-sheet-nav">
        <button type="button" class="m-nav-back" onclick="window.OBB.app.navSettings('root')">‹ 设置</button>
        <span class="m-nav-title">账号与外部连接</span>
        <span></span>
      </div>
      <div id="cloud-section">${cloudSectionHtml()}</div>`;
  }
  return renderSettingsRootHtml();
}

export function navSettings(page = 'root') {
  settingsPage = ['root', 'profile', 'contacts', 'probes', 'cloud', 'data', 'prefs'].includes(page) ? page : 'root';
  if (settingsPage !== 'contacts') {
    contactEditing = null;
    contactCreating = false;
  }
  modal('obb-settings', renderSettingsModalContent(), '520px');
  const win = $('obb-settings')?.querySelector?.('.modal-window');
  if (win) win.scrollTop = 0;
  if (settingsPage === 'root' || settingsPage === 'prefs') NATIVE?.post({ type: 'appLockStatus' });
}

export function openSettings(initialPage = 'root') {
  navSettings(typeof initialPage === 'string' ? initialPage : 'root');
  if (wb.cloud?.signedIn) {
    wb.cloud.entitlements().then((e) => {
      const el = document.getElementById('entitlements-line');
      if (el && e) el.textContent = `${e.label || 'Free to start'} · 今日 AI 已用 ${e.usage?.aiCallsToday ?? 0} / ${e.usage?.aiCallsPerDay ?? 300} 次`;
    }).catch(() => {});
  }
}

export function refreshContacts(filter = '') {
  if (settingsPage === 'contacts' && !filter) {
    navSettings('contacts');
    return;
  }
  const box = $('contacts-box');
  if (box) box.innerHTML = contactsHtml(filter);
}

export function openNewContactForm() {
  contactEditing = null;
  contactCreating = true;
  navSettings('contacts');
}

export function editContact(id) {
  contactEditing = id || null;
  contactCreating = false;
  navSettings('contacts');
}

export function filterContacts(text) {
  const box = $('contacts-box');
  if (!box) return;
  box.innerHTML = contactsHtml(text);
  const inp = box.querySelector('input');
  if (inp) { inp.focus(); inp.setSelectionRange(text.length, text.length); }
}

export function saveContact() {
  const v = (id) => $(id)?.value.trim() || undefined;
  const role = v('ct-role') || 'customer';
  const contact = {
    id: contactEditing || undefined, name: v('ct-name') || '', role, email: v('ct-email'), phone: v('ct-phone'),
    address: v('ct-address'), region: v('ct-region'), taxId: v('ct-taxid'), isContractor: role === 'contractor',
  };
  if (!contact.name) { toast('请先填联系人名字。', 'error'); return; }
  const ok = act(() => { const r = rpc('contact.upsert', { bookId: wb.book, contact }); persist(); return r; }, contactEditing ? '联系人已更新 ✓' : '联系人已新增 ✓');
  if (ok) { contactEditing = null; contactCreating = false; navSettings('contacts'); }
}

export function exportLedger() {
  const bytes = wb.k.exportDb();
  if (NATIVE) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    NATIVE.post({ type: 'saveFile', name: `openbizbooks-${today()}.sqlite`, base64: btoa(bin) });
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.sqlite3' }));
  a.download = `openbizbooks-${today()}.sqlite`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export function importLedger() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.sqlite,.db,application/vnd.sqlite3,application/octet-stream';
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    try {
      wb.k.importDb(new Uint8Array(await f.arrayBuffer()));
      tool('get_system_manifest');
      await idbSet('ledger', wb.k.exportDb());
      closeModal('obb-setup');
      closeModal('obb-settings');
      wb.selected = null;
      wb.onRenderAll();
      toast('账本已恢复导入 ✓', 'ok');
    } catch (e) {
      toast(`导入失败：${esc(e.message)}`, 'error');
    }
  };
  input.click();
}
