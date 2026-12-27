// 用途：首跑引导纯函数（省份/货币/财年默认值、英文示例句、漏斗埋点事件构造；无金额/商家/PII）。

export const MEET_STEPS = ['ownerName', 'regionTax', 'industry', 'taxRegistered', 'fiscalCurrency', 'moneyChannels', 'firstEntry', 'connectAi'];

const CA_TZ = {
  Vancouver: 'BC', Edmonton: 'AB', Regina: 'SK', Winnipeg: 'MB',
  Toronto: 'ON', Montreal: 'QC', Halifax: 'NS', St_Johns: 'NL',
  Moncton: 'NB', Charlottetown: 'PE', Whitehorse: 'YT', Yellowknife: 'NT', Iqaluit: 'NU',
  // 同省其它常见时区城市
  Calgary: 'AB', Dawson: 'YT', Inuvik: 'NT', Rankin_Inlet: 'NU', Cambridge_Bay: 'NU',
  Goose_Bay: 'NL', Glace_Bay: 'NS', Blanc_Sablon: 'QC', Atikokan: 'ON', Thunder_Bay: 'ON',
  Nipigon: 'ON', Rainy_River: 'ON', Swift_Current: 'SK', Dawson_Creek: 'BC', Fort_Nelson: 'BC',
  Creston: 'BC', Atlin: 'BC',
};

export function provinceFromTimeZone(tz) {
  const city = String(tz || '').split('/').pop() || '';
  return CA_TZ[city] || '';
}

export function inferBookDefaults({ timeZone = '', language = '' } = {}) {
  const prov = provinceFromTimeZone(timeZone);
  if (prov) return { country: 'CA', region: prov, currency: 'CAD', taxRegistered: true };
  if (/-CA$/i.test(language)) return { country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true };
  const US_TZ = { New_York: 'NY', Chicago: 'IL', Denver: 'CO', Los_Angeles: 'CA', Phoenix: 'AZ', Seattle: 'WA', Houston: 'TX', Detroit: 'MI', Miami: 'FL' };
  const city = String(timeZone || '').split('/').pop() || '';
  if (US_TZ[city] || /-US$/i.test(language)) {
    return { country: 'US', region: US_TZ[city] || 'NY', currency: 'USD', taxRegistered: false };
  }
  return { country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true };
}

export const CURRENCY_OPTIONS = ['CAD', 'USD', 'GBP', 'AUD', 'EUR', 'CNY'];
export function defaultCurrencyForCountry(country) {
  return { CA: 'CAD', US: 'USD', GB: 'GBP', AU: 'AUD', SG: 'SGD', CN: 'CNY' }[country] || 'CAD';
}

// 销售税口径说明（与内核 P0-1 分税种一致，只做展示不算钱）
export const CA_TAX_LABELS = {
  ON: '13% HST', BC: '5% GST + 7% PST', AB: '5% GST', QC: '5% GST + 9.975% QST',
  MB: '5% GST + 7% PST', SK: '5% GST + 6% PST', NS: '14% HST', NB: '15% HST',
  NL: '15% HST', PE: '15% HST', NT: '5% GST', NU: '5% GST', YT: '5% GST',
};

export const EN_EXAMPLES = ['Home Depot materials 226 tax included', 'Received 2260 from Acme'];
export const ZH_EXAMPLES = ['Home Depot 买材料 226 含税', '收到 Acme 2260'];
const CJK = /[㐀-鿿]/;
export function localizedExamples(rawExamples, lang) {
  const list = Array.isArray(rawExamples) ? rawExamples.filter(Boolean) : [];
  if (lang !== 'en') return list.length ? list.slice(0, 2) : [...ZH_EXAMPLES];
  const clean = list.filter((s) => !CJK.test(String(s)));
  return clean.length ? clean.slice(0, 2) : [...EN_EXAMPLES];
}

export function defaultBookName(lang) {
  return lang === 'en' ? 'My Books' : '我的账本';
}
export function defaultBusinessName(lang) {
  return lang === 'en' ? 'My Business' : '我的生意';
}

// 漏斗埋点：只记步骤 + 语言 + 省份大类，绝不带金额/商家/邮箱/账本名
export const FUNNEL_STEPS = [
  'meet_start', 'step_ownerName', 'step_regionTax', 'step_industry', 'step_taxRegistered',
  'step_fiscalCurrency', 'step_moneyChannels', 'step_firstEntry', 'step_connectAi',
  'meet_done', 'meet_later', 'first_entry_typed', 'first_entry_receipt', 'connect_ai_opened',
  'login_code_requested',
];
export function funnelEvent(step, { lang = 'en', region = '' } = {}) {
  if (!FUNNEL_STEPS.includes(step)) return null;
  const regionClass = /^[A-Z]{2}$/.test(String(region || '').toUpperCase()) ? String(region).toUpperCase() : 'other';
  return { step, lang: lang === 'zh' ? 'zh' : 'en', regionClass };
}

export function sendFunnel(step, ctx = {}) {
  const ev = funnelEvent(step, ctx);
  if (!ev || typeof fetch === 'undefined') return;
  try {
    const base = (typeof localStorage !== 'undefined' && localStorage.getItem('obb_cloud_url')) || 'https://cloud.openbizbooks.com';
    fetch(`${base.replace(/\/$/, '')}/v1/funnel/events`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [ev] }), keepalive: true,
    }).catch(() => {});
  } catch { /* 埋点失败绝不打扰记账 */ }
}
