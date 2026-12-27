#!/usr/bin/env node
// 用途：一次性把业务层裸写的字号 / 圆角 / 间距换成令牌（字号 9 档、圆角 5 档+全圆、间距精确命中档位才换）。可重复运行（已换的不再动）。
// 用法：node scripts/codemod-tokens.mjs [--dry]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, 'apps/web');
const SKIP = /tokens\.css$|ui-base\.css$|theme-palette\.mjs$|jm-print-(docs|i18n)\.mjs$|jm-doc-export\.mjs$|site\.(css|js)$/;
const files = [...readdirSync(join(web, 'src')).filter((f) => /\.(css|mjs)$/.test(f)).map((f) => join(web, 'src', f)), join(web, 'app.html')].filter((f) => !SKIP.test(f));

const fs = (n) => (n <= 11.5 ? '--fs-2xs' : n <= 12.5 ? '--fs-xs' : n <= 13.5 ? '--fs-sm' : n <= 15.5 ? '--fs-md' : n <= 17 ? '--fs-lg' : n <= 20 ? '--fs-xl' : n <= 26 ? '--fs-2xl' : n <= 30 ? '--fs-3xl' : '--fs-hero');
const rad = (n) => (n >= 99 ? '--radius-full' : n <= 5 ? null : n <= 6 ? '--radius-xs' : n <= 9 ? '--radius-sm' : n <= 13 ? '--radius-md' : n <= 18 ? '--radius-lg' : '--radius-xl');
const SP = { 4: 1, 8: 2, 12: 3, 16: 4, 20: 5, 24: 6, 32: 8, 40: 10, 48: 12, 64: 16 };
let total = { font: 0, radius: 0, space: 0 };
const dry = process.argv.includes('--dry');

for (const f of files) {
  const src = readFileSync(f, 'utf8');
  let out = src.replace(/font-size:(\s*)(\d+(?:\.\d+)?)px/g, (_, sp, n) => { total.font++; return `font-size:${sp}var(${fs(Number(n))})`; });
  out = out.replace(/(border(?:-[a-z]+)*-radius:\s*)([^;"'}]+)/g, (m, head, val) => {
    if (/[%$]/.test(val)) return m;
    const next = val.replace(/(?<![\w.-])(\d+(?:\.\d+)?)px/g, (mm, n) => { const t = rad(Number(n)); if (!t) return mm; total.radius++; return `var(${t})`; });
    return head + next;
  });
  out = out.replace(/((?:^|[\s;"'{])(?:padding|margin|gap|row-gap|column-gap)(?:-(?:top|right|bottom|left|inline|block))?:\s*)([^;"'}]+)/g, (m, head, val) => {
    if (/[$]/.test(val) && /\$\{/.test(val)) return m;
    const next = val.replace(/(?<![\w.$-])(\d+)px/g, (mm, n) => { const k = SP[Number(n)]; if (!k) return mm; total.space++; return `var(--space-${k})`; });
    return head + next;
  });
  if (out !== src && !dry) writeFileSync(f, out);
}
console.log(dry ? '[dry]' : '[done]', total);
