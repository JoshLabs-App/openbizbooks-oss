#!/usr/bin/env node
// 用途：每晚速度体检（JOSHUA 2026-12-04）：由 ~/bin/speed-nightly.mjs 调用；只读线上正式站。
// stdout 最后一行：{"items":[{"name","ms","limit"}]}。公用测法见 ~/bin/speed-lib.mjs。
import { homedir } from 'node:os';
const { run } = await import(`${homedir()}/bin/speed-lib.mjs`);
await run(async t => {
  await t.page('官网首页可交互', 'https://openbizbooks.com/', { limit: 2000 });
  await t.page('记账应用打开可交互', 'https://openbizbooks.com/app', { limit: 2500 });
  await t.page('记账应用打开（手机）', 'https://openbizbooks.com/app', { limit: 3000, mobile: true });
  await t.api('云同步接口响应', 'https://cloud.openbizbooks.com/health', { limit: 500 });
});
