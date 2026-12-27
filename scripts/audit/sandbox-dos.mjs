// 用途：被 kernel-probes.mjs 以子进程运行：无限递归 CTE 应被内核拒绝或限时，否则本进程一直不返回。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ObbKernel } from '../../apps/web/kernel/obb-kernel.mjs';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(root, 'apps/web/kernel/obb_core.wasm')));
const now = '2026-12-23T12:00:00.000Z';
const k = await ObbKernel.load(wasm, { dbPath: 'dos.sqlite' });
k.call('book.create', { bookId: 'b1', name: 'A', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 0, now });
try {
  const r = k.call('tools.call', { bookId: 'b1', name: 'run_wheel_sandbox', arguments: { wheel_kind: 'readonly_sql', sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) AS n FROM c WHERE :book_id IS NOT NULL' }, callerOrigin: { type: 'external_mcp', client_id: 'p' }, now });
  console.log('returned', JSON.stringify(r).slice(0, 80));
} catch (e) { console.log('rejected', e.code); }
