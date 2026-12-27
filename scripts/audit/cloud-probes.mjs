#!/usr/bin/env node
// 用途：反审探针（只读诊断，不进门禁）：在本机内存版 D1/R2 上起云端 Worker，
// 验证「给外部 AI 的 MCP 令牌」到底能做什么（文档承诺：只能读账 + 排队提案，永远不能确认）。
//   node scripts/audit/cloud-probes.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../../workers/obb-cloud/src/index.js';
import { createLocalD1, createLocalR2, loadSchema } from '../../workers/obb-cloud/test/local-env.mjs';
import { ObbKernel } from '../../workers/obb-cloud/kernel/obb-kernel.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cloudDir = path.join(root, 'workers/obb-cloud');
const wasm = new WebAssembly.Module(fs.readFileSync(path.join(cloudDir, 'kernel/obb_core.wasm')));
const capsules = JSON.parse(fs.readFileSync(path.join(cloudDir, 'kernel/capsules.json'), 'utf8'));
const env = { DB: createLocalD1(loadSchema(path.join(cloudDir, 'test'))), BOOKS: createLocalR2(), DEV_MODE: '1', OBB_WASM: wasm, OBB_CAPSULES: capsules };
async function req(method, url, { token, body, raw, headers = {} } = {}) {
  const h = { ...headers }; if (token) h.Authorization = `Bearer ${token}`; if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await worker.fetch(new Request(`https://cloud.openbizbooks.local${url}`, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) }), env);
  const ct = res.headers.get('Content-Type') || '';
  return { status: res.status, data: ct.includes('json') ? await res.json() : null };
}
const code = (await req('POST', '/v1/auth/request-code', { body: { email: 'owner@example.com' } })).data.devCode;
const token = (await req('POST', '/v1/auth/verify-code', { body: { email: 'owner@example.com', code, deviceId: 'phone', deviceName: 'Phone', platform: 'web' } })).data.token;
const NOW = '2026-12-23T12:00:00.000Z';
const k = await ObbKernel.load(wasm, { dbPath: 'cp.sqlite' });
k.call('book.create', { bookId: 'default', name: 'Cloud Co', country: 'CA', region: 'ON', currency: 'CAD', taxRegistered: true, openingBankCents: 300000, now: NOW });
await req('PUT', '/v1/books/default/db', { token, raw: k.exportDb() });
const mcpToken = (await req('POST', '/v1/mcp/tokens', { token, body: { label: 'External AI' } })).data.token;

const rows = [];
const rec = (id, verdict, finding, ev) => { rows.push({ id, verdict, finding, ev }); console.log(`${verdict.padEnd(4)} ${id}  ${finding}\n       ${ev}`); };
// 1) MCP 令牌能否越过 /mcp 去碰普通同步接口
const emptyDb = new Uint8Array(k.exportDb());
const put = await req('PUT', '/v1/books/default/db', { token: mcpToken, raw: emptyDb });
rec('MCP-scope-putdb', put.status === 200 ? 'GAP' : 'PASS', 'MCP 令牌覆盖云端账本备份 PUT /v1/books/:id/db', `HTTP ${put.status}`);
const push = await req('POST', '/v1/sync/push', { token: mcpToken, body: { bookId: 'default', ops: [] } });
rec('MCP-scope-syncpush', push.status < 400 ? 'GAP' : 'PASS', 'MCP 令牌直接向同步通道推变更（绕过「提案→老板确认」）', `HTTP ${push.status}`);
const mk = await req('POST', '/v1/mcp/tokens', { token: mcpToken, body: { label: 'child' } });
rec('MCP-scope-mint', mk.status === 200 ? 'GAP' : 'PASS', 'MCP 令牌再给自己签发更多令牌', `HTTP ${mk.status}`);
const dev = await req('GET', '/v1/devices', { token: mcpToken });
rec('MCP-scope-devices', dev.status === 200 ? 'GAP' : 'PASS', 'MCP 令牌列出/下线其它设备', `HTTP ${dev.status}`);
const del = await req('DELETE', '/v1/books/default', { token: mcpToken });
rec('MCP-scope-delbook', del.status === 200 ? 'GAP' : 'PASS', 'MCP 令牌删除整本云端账本', `HTTP ${del.status}`);
const acct = await req('DELETE', '/v1/account', { token: mcpToken });
rec('MCP-scope-delaccount', acct.status === 200 ? 'GAP' : 'PASS', 'MCP 令牌删除整个账号及全部云端数据', `HTTP ${acct.status} ${JSON.stringify(acct.data || {}).slice(0, 80)}`);
console.log(`\n[cloud-probes] GAP=${rows.filter((r) => r.verdict === 'GAP').length} PASS=${rows.filter((r) => r.verdict === 'PASS').length}`);
