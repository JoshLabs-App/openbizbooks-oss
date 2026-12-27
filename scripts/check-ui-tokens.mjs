#!/usr/bin/env node
// 用途：界面令牌体检与门禁——统计业务层硬编码字号/圆角/间距/内联 style，存量水位线只减不增（scripts/ui-token-budgets.json）。
// 用法：node scripts/check-ui-tokens.mjs [--report] [--update]   --report 打印明细分布；--update 把当前值写成新水位（只允许变小）。
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'apps/web');
const budgetPath = join(root, 'scripts/ui-token-budgets.json');
const files = [...readdirSync(join(web, 'src')).filter((f) => /\.(css|mjs)$/.test(f)).map((f) => join(web, 'src', f)), join(web, 'app.html')]
  .filter((f) => !/tokens\.css$|theme-palette\.mjs$|jm-print-(docs|i18n|ca-statement)\.mjs$|site\.(css|js)$/.test(f));

const rules = {
  rawFontSize: /font-size:\s*[0-9.]+(?:px|rem|em)/g,
  rawRadius: /border-radius:\s*[0-9.]+px/g,
  rawSpacing: /(?:padding|margin|gap)(?:-[a-z]+)?:\s*[0-9.]+px/g,
  inlineStyle: /style="/g,
  hoverOnly: /:hover/g,
  smallTap: /(?:min-)?(?:height|width):\s*(?:2[0-9]|3[0-9]|4[0-3])px/g,
};
const total = Object.fromEntries(Object.keys(rules).map((k) => [k, 0]));
const dist = { rawFontSize: {}, rawRadius: {} };
const perFile = {};
for (const f of files) {
  const s = readFileSync(f, 'utf8');
  for (const [k, re] of Object.entries(rules)) {
    const m = s.match(re) || [];
    total[k] += m.length;
    perFile[f.replace(root + '/', '')] = (perFile[f.replace(root + '/', '')] || 0) + (k === 'rawFontSize' ? m.length : 0);
    if (dist[k]) for (const x of m) { const v = x.replace(/.*:\s*/, ''); dist[k][v] = (dist[k][v] || 0) + 1; }
  }
}
const args = process.argv.slice(2);
if (args.includes('--report')) {
  console.log(JSON.stringify({ total, distinctFontSizes: Object.keys(dist.rawFontSize).length, fontSizeTop: Object.entries(dist.rawFontSize).sort((a, b) => b[1] - a[1]).slice(0, 30), radiusTop: Object.entries(dist.rawRadius).sort((a, b) => b[1] - a[1]).slice(0, 15), fontSizeByFile: Object.entries(perFile).filter(([, n]) => n).sort((a, b) => b[1] - a[1]).slice(0, 15) }, null, 1));
}
const budget = existsSync(budgetPath) ? JSON.parse(readFileSync(budgetPath, 'utf8')) : null;
if (args.includes('--update') || !budget) {
  const next = budget ? Object.fromEntries(Object.keys(total).map((k) => [k, Math.min(total[k], budget[k] ?? Infinity)])) : total;
  writeFileSync(budgetPath, JSON.stringify(next, null, 2) + '\n');
  console.log('ui-token budgets written', next);
  process.exit(0);
}
let bad = 0;
for (const k of Object.keys(total)) {
  if (total[k] > (budget[k] ?? Infinity)) { console.error(`ui-tokens: ${k} ${total[k]} > 水位线 ${budget[k]}（新增了硬编码，请改用令牌）`); bad++; }
  else if (total[k] < budget[k]) console.log(`ui-tokens: ${k} 已降到 ${total[k]}（水位线 ${budget[k]}，可 --update 收紧）`);
}
if (bad) process.exit(1);
console.log('ui-tokens: ok', JSON.stringify(total));
