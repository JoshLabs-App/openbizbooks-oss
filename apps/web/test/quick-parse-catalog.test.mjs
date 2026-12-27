// 用途：离线解析器（L0）不能再手写出和内核对不上的工具名——它吐出的每个工具要么是内核目录里的真工具，要么在下面的「只在网页里存在的动作」白名单里。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INTENT_CATALOG } from '../../../workers/obb-cloud/src/intent-catalog.generated.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// 网页里的界面动作（打开弹窗、应用行业包等），不是内核工具，也不会交给云端
const APP_LOCAL = new Set(['apply_industry_pack', 'open_cpa_handover', 'open_goal_modal', 'open_industry_meet', 'review_duplicate_expenses', 'upsert_owner_goal']);

test('离线解析器吐出的工具名都对得上内核目录（或是网页本地动作）', () => {
  const names = new Set(INTENT_CATALOG.map((e) => e.name));
  for (const f of ['quick-parse.mjs', 'quick-parse-guard.mjs', 'self-evolve-ui.mjs']) {
    const src = fs.readFileSync(path.join(here, '../src', f), 'utf8');
    for (const m of src.matchAll(/\btool:\s*'([a-z_]+)'/g)) {
      assert.ok(names.has(m[1]) || APP_LOCAL.has(m[1]), `${f} 里的工具名 ${m[1]} 不在内核目录里，也不在网页本地动作白名单`);
    }
  }
});
