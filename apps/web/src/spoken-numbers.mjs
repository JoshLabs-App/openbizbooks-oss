// 用途：中文口语数字确定性转写（两百二十六块五 / 48块5 / 一万六千二 / 1.5万）与一口气连报多笔子句切分器（本地精确按分转写）。

const CN_DIGIT = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

const SMALL_UNIT = { 十: 10, 百: 100, 千: 1000 };

const PROTECTED_RE = new RegExp([
  '(?:三|3)\\s*万\\s*(?:登记线|门槛)',
  '(?:星期|礼拜|周)[一二三四五六日天]',
  '(?:十[一二]|[一二三四五六七八九十])\\s*月份?',
  '第\\s*[一二三四五六七八九十百0-9]+\\s*(?:季度?|笔|次|个|天|周|月|年|页)?',
  '(?:过去|最近|近|未来|下|接下来)\\s*(?:十二|[一二两三四五六七八九十]+)\\s*个?(?:月|天|周|星期|年)',
  '[一二两三四五六七八九十百]+\\s*(?:个(?:月|人|员工|师傅|帮手|学徒|客户|星期|礼拜|小时|店|项目)|(?:员工|师傅|帮手|学徒|天|周|年|笔|张|趟|次|页|家|位|名))',
  '(?:五金|三明治|七喜|四季|百事|百货|万事|千万|万一|十分|一般|一直|一起|一共|一定|一下|一些|一样|一页|一键|一口气|二选一|三选一)',
].join('|'), 'g');

function localTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseSubWan(str) {
  const s = String(str || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s);

  // Colloquial shorthand with omitted trailing unit: e.g. "三千五" / "3千5" = 3500, "两百五" = 250
  const shortQian = s.match(/^([一二两三四五六七八九1-9])千([一二两三四五六七八九1-9])$/);
  if (shortQian) {
    const a = CN_DIGIT[shortQian[1]] ?? Number(shortQian[1]);
    const b = CN_DIGIT[shortQian[2]] ?? Number(shortQian[2]);
    return a * 1000 + b * 100;
  }
  const shortBai = s.match(/^([一二两三四五六七八九1-9])百([一二两三四五六七八九1-9])$/);
  if (shortBai) {
    const a = CN_DIGIT[shortBai[1]] ?? Number(shortBai[1]);
    const b = CN_DIGIT[shortBai[2]] ?? Number(shortBai[2]);
    return a * 100 + b * 10;
  }
  const qianBaiShort = s.match(/^([一二两三四五六七八九1-9])千([一二两三四五六七八九1-9])百([一二两三四五六七八九1-9])$/);
  if (qianBaiShort) {
    const a = CN_DIGIT[qianBaiShort[1]] ?? Number(qianBaiShort[1]);
    const b = CN_DIGIT[qianBaiShort[2]] ?? Number(qianBaiShort[2]);
    const c = CN_DIGIT[qianBaiShort[3]] ?? Number(qianBaiShort[3]);
    return a * 1000 + b * 100 + c * 10;
  }

  let total = 0;
  let cur = 0;
  let hadZero = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch >= '0' && ch <= '9') {
      cur = cur * 10 + Number(ch);
    } else if (ch in CN_DIGIT) {
      const d = CN_DIGIT[ch];
      if (d === 0) hadZero = true;
      else cur = d;
    } else if (ch in SMALL_UNIT) {
      const u = SMALL_UNIT[ch];
      const mult = cur === 0 && ch === '十' && !hadZero ? 1 : cur;
      total += mult * u;
      cur = 0;
      hadZero = false;
    } else {
      return null;
    }
  }
  return total + cur;
}

export function parseChineseCardinal(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  // Decimal + 万: e.g. "1.5万" / "一点五万" / "两点二五万"
  const decWan = s.match(/^(\d+(?:\.\d+)?|[一二两三四五六七八九十]+点[零〇一二三四五六七八九\d]+)万$/);
  if (decWan) {
    let head = decWan[1];
    if (head.includes('点')) {
      const [intPart, fracPart] = head.split('点');
      const iv = parseSubWan(intPart);
      if (iv === null) return null;
      const fv = [...fracPart].map((c) => (c in CN_DIGIT ? CN_DIGIT[c] : c)).join('');
      head = `${iv}.${fv}`;
    }
    const [iStr, fStr = ''] = head.split('.');
    const padded = (fStr + '0000').slice(0, 4);
    const val = Number(iStr) * 10000 + Number(padded);
    return Number.isFinite(val) ? val : null;
  }

  if (s.includes('万')) {
    const [wanStr, restStr = ''] = s.split('万');
    const wanVal = parseSubWan(wanStr);
    if (wanVal === null || wanVal <= 0) return null;
    if (!restStr) return wanVal * 10000;
    // "一万二" / "1万2" = 12000; "一万六千二" = 16200; "一万零二" = 10002
    if (/^[一二两三四五六七八九1-9]$/.test(restStr)) {
      const d = CN_DIGIT[restStr] ?? Number(restStr);
      return wanVal * 10000 + d * 1000;
    }
    const shortQianAfterWan = restStr.match(/^([一二两三四五六七八九1-9])千([一二两三四五六七八九1-9])$/);
    if (shortQianAfterWan) {
      const q = CN_DIGIT[shortQianAfterWan[1]] ?? Number(shortQianAfterWan[1]);
      const b = CN_DIGIT[shortQianAfterWan[2]] ?? Number(shortQianAfterWan[2]);
      return wanVal * 10000 + q * 1000 + b * 100;
    }
    const restVal = parseSubWan(restStr);
    if (restVal === null) return null;
    return wanVal * 10000 + restVal;
  }

  return parseSubWan(s);
}

function digitVal(ch) {
  if (ch >= '0' && ch <= '9') return Number(ch);
  return ch in CN_DIGIT ? CN_DIGIT[ch] : null;
}

/**
 * Deterministically normalizes spoken Chinese / mixed numbers into standard Arabic digits
 * so L0 `parseCommand` understands voice transcripts in 0ms with 0 tokens.
 */
export function normalizeSpokenNumbers(input) {
  let s = String(input ?? '');
  if (!s || !/[零〇一二两俩三四五六七八九十百千万块元毛角分半]/.test(s)) return s;

  const masks = [];
  s = s.replace(PROTECTED_RE, (m) => {
    const idx = masks.length;
    masks.push(m);
    return `\uE000${idx}\uE001`;
  });

  // 1. Decimal "X点Y" (e.g. "二十八点五" -> "28.5")
  s = s.replace(/([一二两三四五六七八九十百千\d]+)点([零〇一二三四五六七八九\d]+)/g, (full, ip, fp) => {
    const iv = parseChineseCardinal(ip);
    if (iv === null) return full;
    const fDigits = [...fp].map((c) => digitVal(c)).join('');
    return `${iv}.${fDigits}`;
  });

  // 2. Currency with spoken cents/dimes/half:
  //    e.g. "两百二十六块五", "48块5", "八十八块八毛五分", "二十八块半", "五百块钱"
  s = s.replace(
    /([零〇一二两俩三四五六七八九十百千万\d]+)\s*(?:块|元|圆|刀)(?:(半)|([零〇一二三四五六七八九\d])\s*(?:毛|角)(?:\s*([零〇一二三四五六七八九\d])\s*分?)?|零([一二三四五六七八九\d])\s*分?|([一二三四五六七八九\d])(?![0-9十百千万年月日天笔个]))?\s*钱?/g,
    (full, mainPart, half, jiao, fenAfterJiao, zeroFen, bareJiao) => {
      const base = parseChineseCardinal(mainPart);
      if (base === null) return full;
      if (half) return `${base}.5元`;
      if (jiao !== undefined) {
        const j = digitVal(jiao);
        const f = fenAfterJiao !== undefined ? digitVal(fenAfterJiao) : 0;
        return f ? `${base}.${j}${f}元` : `${base}.${j}元`;
      }
      if (zeroFen !== undefined) {
        const f = digitVal(zeroFen);
        return `${base}.0${f}元`;
      }
      if (bareJiao !== undefined) {
        const j = digitVal(bareJiao);
        return `${base}.${j}元`;
      }
      return `${base}元`;
    },
  );

  // 3. Spoken distance: e.g. "开车四十公里" / "三十五点五英里"
  s = s.replace(/([一二两三四五六七八九十百千]+)\s*(公里|千米|英里|km|miles?)/gi, (full, numPart, unit) => {
    const v = parseChineseCardinal(numPart);
    return v !== null && v > 0 ? `${v} ${unit}` : full;
  });

  // 4. Multi-unit cardinal amounts with 万/千/百 (e.g. "一万六千二", "1万2", "三千五", "1.5万", "五百")
  s = s.replace(/(?:\d+\.\d+万|[零〇一二两三四五六七八九1-9][零〇一二两三四五六七八九十百千万0-9]*[万千百][零〇一二两三四五六七八九十百0-9]*)/g, (full) => {
    const v = parseChineseCardinal(full);
    return v !== null && v > 0 ? String(v) : full;
  });

  // 5. Pure tens (10..99) after bookkeeping action context: e.g. "加油六十五", "买咖啡十八", "花了九十"
  s = s.replace(/(加油|花了?|付了?|支付|买[^\d，。；,\s]{0,8}?|收到[^\d，。；,\s]{0,8}?|收款|进账|定金|尾款|月薪|工资)\s*(十[一二三四五六七八九]?|[二三四五六七八九]十[一二三四五六七八九]?)(?![0-9十百千万个年月日天笔])/g, (full, prefix, tensPart) => {
    const v = parseSubWan(tensPart);
    return v !== null && v >= 10 ? `${prefix} ${v}` : full;
  });

  return s.replace(/\uE000(\d+)\uE001/g, (_, idx) => masks[Number(idx)] ?? '');
}

const LEADING_FILLER_RE = /^(?:bibi|你好|嗨|帮我记(?:一下|几笔|账)?|记一下|记几笔|今天(?:的账)?)[，,：:\s]*/i;
const TIME_OF_DAY_RE = /^(?:今天|昨天|前天)?\s*(?:一大早|早上|上午|中午|下午|傍晚|晚上|夜里|刚才|刚刚)\s*/;
const CLAUSE_SPLIT_RE = /(?:[，；;。\n]+|(?<!\d),(?!\d)|\s+(?:然后|另外|还有|接着|再记一笔|顺便)\s*)/;

/**
 * Splits a multi-entry breath ("早上加油 65，中午买胶水 48块5，下午收到老张 3000")
 * into validated independent write tool calls. Returns `null` if not a multi-entry batch.
 */
export function parseMultiEntryBatch(rawText, parseSingle, opts = {}) {
  const norm = normalizeSpokenNumbers(String(rawText || '').trim());
  if (!norm) return null;

  const stripped = norm.replace(LEADING_FILLER_RE, '').trim();
  const rawClauses = stripped
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);

  if (rawClauses.length < 2 || rawClauses.length > 8) return null;

  const today = opts.today || localTodayStr();
  let inheritedDatePrefix = '';
  const leadIso = rawClauses[0].match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (leadIso) inheritedDatePrefix = leadIso[1];
  else if (/前天/.test(rawClauses[0])) inheritedDatePrefix = '前天';
  else if (/昨天|yesterday/i.test(rawClauses[0])) inheritedDatePrefix = '昨天';

  const items = [];
  for (const rawClause of rawClauses) {
    if (/^(?:好了|没了|就这样|谢谢|没别的了)$/.test(rawClause)) continue;
    const hasOwnDate = /\b20\d{2}-\d{2}-\d{2}\b|今天|昨天|前天|yesterday|today/i.test(rawClause);
    const cleaned = rawClause.replace(TIME_OF_DAY_RE, (m) => {
      if (/昨天/.test(m)) return '昨天 ';
      if (/前天/.test(m)) return '前天 ';
      if (/今天/.test(m)) return '今天 ';
      return '';
    }).trim();
    const withDate = !hasOwnDate && inheritedDatePrefix ? `${inheritedDatePrefix} ${cleaned}` : cleaned;
    const parsed = parseSingle(withDate, { ...opts, today });
    if (!parsed || parsed.error || !String(parsed.tool || '').startsWith('propose_')) {
      return null;
    }
    items.push(parsed);
  }

  return items.length >= 2 ? items : null;
}
