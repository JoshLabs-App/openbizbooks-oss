// 用途：设置页里的「字号」「Bibi 自动保存」「单据语言与模板」三块偏好；就地生效、记在本机，不另开设置页。
import { wb, icons, esc } from './wb-state.mjs';
import { getAutoSavePolicy, setAutoSavePolicy } from './auto-save-policy.mjs';
import { haptic } from './haptic.mjs';
import { getUiLang, setUiLang } from './i18n.mjs';

const FS_KEY = 'obb_font_scale';
const FS_CHOICES = [['standard', '标准'], ['large', '大'], ['xlarge', '特大']];
const LIMITS = [[0, '关闭'], [10000, '$100'], [20000, '$200'], [50000, '$500'], [100000, '$1,000']];

export function applyFontScale(v) {
  const val = FS_CHOICES.some(([k]) => k === v) ? v : 'standard';
  if (val === 'standard') document.documentElement.removeAttribute('data-fs'); else document.documentElement.setAttribute('data-fs', val);
  try { localStorage.setItem(FS_KEY, val); } catch { /* 私密模式不存 */ }
  return val;
}
export function initFontScale() { try { applyFontScale(localStorage.getItem(FS_KEY) || 'standard'); } catch { /* ignore */ } }
const getFontScale = () => { try { return localStorage.getItem(FS_KEY) || 'standard'; } catch { return 'standard'; } };

const bk = () => wb.book || 'default';
const lsGet = (k, d) => { try { return localStorage.getItem(`${k}_${bk()}`) || d; } catch { return d; } };

function seg(label, items, cur, handler) {
  return `<div class="ui-field-seg"><span class="ui-field-seg-label">${label}</span>
    <div class="ui-seg" role="radiogroup" aria-label="${esc(label)}">${items.map(([v, t]) => `<button type="button" role="radio" aria-checked="${String(v) === String(cur)}" aria-selected="${String(v) === String(cur)}" onclick="${handler}('${v}')">${t}</button>`).join('')}</div></div>`;
}

export function prefsSectionsHtml() {
  const pol = getAutoSavePolicy();
  const country = wb.manifest?.book?.country;
  const tpl = lsGet('obb_paystub_template', country === 'US' ? 'standard' : 'ca_stub');
  return `
    <div class="m-section">
      <div class="m-section-label">界面语言</div>
      <div class="m-group ui-pref-group">${seg('界面语言', [['zh', '中文'], ['en', 'English']], getUiLang(), 'window.OBB.app.setUiLangPref')}</div>
    </div>
    <div class="m-section">
      <div class="m-section-label">字号</div>
      <div class="m-group ui-pref-group">${seg('文字大小', FS_CHOICES, getFontScale(), 'window.OBB.app.setFontScale')}</div>
    </div>
    <div class="m-section">
      <div class="m-section-label">Bibi 自动保存</div>
      <div class="m-group ui-pref-group">
        ${seg('金额不超过这个数才自动存', LIMITS, pol.maxCents, 'window.OBB.app.setAutoSaveLimit')}
        <label class="m-cell"><span class="m-cell-icon tone-tax">${icons.render('shield', 17)}</span>
          <div class="m-cell-body"><span class="m-cell-label">涉及税务分类先问我</span><span class="m-cell-sub">餐饮娱乐、差旅、车辆混用、个人支出，一律出确认卡片</span></div>
          <input type="checkbox" class="m-switch" ${pol.taxGuard ? 'checked' : ''} onchange="window.OBB.app.setAutoSaveTaxGuard(this.checked)"></label>
        <p class="ui-pref-note">缺金额、日期、账户不明或口气含糊的，不论设多少都会先问你。自动存的每一笔都能撤销。</p>
      </div>
    </div>
    <div class="m-section">
      <div class="m-section-label">单据语言与模板</div>
      <div class="m-group ui-pref-group">
        ${seg('发票语言', [['zh', '中文'], ['en', 'EN'], ['bi', '双语']], lsGet('obb_invoice_locale', 'bi'), 'window.OBB.app.setDocPref.bind(null,\'inv\')')}
        ${seg('工资单语言', [['zh', '中文'], ['en', 'EN'], ['bi', '双语']], lsGet('obb_paystub_locale', 'bi'), 'window.OBB.app.setDocPref.bind(null,\'payloc\')')}
        ${seg('工资单模板', [['ca_stub', '加拿大版'], ['ca_statement', '加拿大表格版'], ['standard', '标准版']], tpl, 'window.OBB.app.setDocPref.bind(null,\'paytpl\')')}
      </div>
    </div>`;
}

function rerenderSettings() { window.OBB?.app?.navSettings?.('prefs'); }

export const prefsActions = {
  setUiLangPref(v) { setUiLang(v); haptic('select'); rerenderSettings(); },
  setFontScale(v) { applyFontScale(v); haptic('select'); rerenderSettings(); },
  setAutoSaveLimit(v) { setAutoSavePolicy({ maxCents: Number(v) }); haptic('select'); rerenderSettings(); },
  setAutoSaveTaxGuard(on) { setAutoSavePolicy({ taxGuard: Boolean(on) }); haptic('select'); },
  setDocPref(kind, v) {
    const app = window.OBB?.app;
    if (kind === 'inv') app?.jmInvSetLocale?.(v);
    else if (kind === 'payloc') app?.jmPaySetLocale?.(v);
    else if (kind === 'paytpl') app?.jmPaySetTemplate?.(v);
    haptic('select'); rerenderSettings();
  },
};
