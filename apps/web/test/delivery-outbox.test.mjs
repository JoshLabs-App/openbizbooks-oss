// 用途：O-26 / D-325——批准后的发送在设备上交给系统分享 / 邮件草稿，只记「已交给系统分享」，从不写「已发出」。
import test from 'node:test';
import assert from 'node:assert/strict';

if (typeof globalThis.window === 'undefined') {
  globalThis.window = globalThis;
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.addEventListener = () => {};
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
}
const { runDelivery, handOffToSystem, OUTBOUND_TOOLS } = await import('../src/delivery-outbox.mjs');

const DOC = { id: 'd1', docNumber: 'INV-001', docType: 'invoice', status: 'issued', totalCents: 33900, subtotalCents: 30000, taxCents: 3900, paidCents: 0, currency: 'CAD', docDate: '2026-12-01', dueDate: '2026-12-31', payload: { customerName: 'Smith Co', documentLocale: 'zh', lines: [{ description: 'Design', quantity: 3, unitPriceCents: 10000, amountCents: 30000, taxCents: 3900, taxRate: 0.13 }] } };
const BOOK = { id: 'b1', name: 'Acme Reno', country: 'CA', region: 'ON', currency: 'CAD' };

function mkEnv(over = {}) {
  const calls = { marks: [], downloads: [], opened: [], shares: [] };
  const env = {
    tool: (name, args) => { if (name === 'get_document_detail') return { document: DOC }; if (name === 'mark_delivery') { calls.marks.push(args); return { ok: true }; } throw new Error(name); },
    rpc: (m) => { if (m === 'book.get') return BOOK; if (m === 'cfo.cpaExport') return { summary: { year: 2026, revenueCents: 100000 }, files: [{ filename: 'trial_balance.csv', content: 'a,b', mimeType: 'text/csv' }] }; throw new Error(m); },
    fmt: (c) => `$${(c / 100).toFixed(2)}`,
    download: async (f) => { calls.downloads.push(f.name); },
    openUrl: (u) => calls.opened.push(u),
    navigator: { canShare: () => true, share: async (d) => { calls.shares.push(d); } },
    ...over,
  };
  return { env, calls };
}
const inv = { id: 'out_1', channel: 'email_document', target: 'ap@smith.example', payload: { doc_id: 'd1', doc_number: 'INV-001', to_email: 'ap@smith.example', message: '' } };

test('发票：系统分享面板走完 → 记为「已交给系统分享」，不写已发出', async () => {
  const { env, calls } = mkEnv();
  const r = await runDelivery(inv, env);
  assert.equal(r.state, 'handed_off');
  assert.match(r.message, /已交给系统分享/);
  assert.doesNotMatch(r.message, /已发出|已发送|已发给/);
  assert.deepEqual(calls.marks.map((m) => [m.delivery_id, m.status, m.method]), [['out_1', 'handed_off', 'share']]);
  assert.equal(calls.shares[0].files[0].name, 'INV-001.html');
  assert.match(calls.shares[0].text, /ap@smith\.example/);
  assert.match(calls.shares[0].title, /INV-001/);
});

test('老板关掉分享面板：不记任何状态，回执写「已取消，还没有发出」', async () => {
  const { env, calls } = mkEnv({ navigator: { canShare: () => true, share: async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); } } });
  const r = await runDelivery(inv, env);
  assert.equal(r.state, 'cancelled');
  assert.match(r.message, /已取消，还没有发出/);
  assert.equal(calls.marks.length, 0);
});

test('浏览器不能分享文件：下载附件 + 打开带好收件人、主题、正文的邮件草稿', async () => {
  const { env, calls } = mkEnv({ navigator: {} });
  const r = await runDelivery(inv, env);
  assert.equal(r.state, 'handed_off');
  assert.match(r.message, /已打开邮件草稿，待你检查后点发送/);
  assert.deepEqual(calls.downloads, ['INV-001.html']);
  const u = decodeURIComponent(calls.opened[0]);
  assert.match(u, /^mailto:ap@smith\.example\?subject=发票 INV-001（Acme Reno）&body=/);
  assert.match(u, /请在这封邮件里添加/);
  assert.equal(calls.marks[0].method, 'mailto+download');
});

test('会计包：文件逐个交给系统；会计链接没登录云端 → 留在队列并说清楚', async () => {
  const { env, calls } = mkEnv();
  const pack = await runDelivery({ id: 'out_2', channel: 'cpa_pack', target: '', payload: { year: 2026 } }, env);
  assert.equal(pack.state, 'handed_off');
  assert.equal(calls.shares[0].files[0].name, 'trial_balance.csv');
  const link = await runDelivery({ id: 'out_3', channel: 'cpa_link', target: 'lee@cpa.example', payload: { email: 'lee@cpa.example', accountant_name: 'Lee', expires_days: 30 } }, mkEnv({ cloud: { signedIn: false } }).env);
  assert.equal(link.state, 'needs_signin');
  assert.match(link.message, /登录/);
  assert.equal(calls.marks.length, 1, '没登录不记状态');
});

test('会计链接登录后：向云端要只读链接，带收件人走邮件草稿', async () => {
  let asked = null;
  const { env, calls } = mkEnv({ cloud: { signedIn: true, createCpaLink: async (a) => { asked = a; return { shareUrl: 'https://cloud.example/cpa/tok', ttlDays: 30 }; } } });
  const r = await runDelivery({ id: 'out_4', channel: 'cpa_link', target: 'lee@cpa.example', payload: { email: 'lee@cpa.example', accountant_name: 'Lee', expires_days: 30 } }, env);
  assert.equal(r.state, 'handed_off');
  assert.equal(asked.ttlDays, 30);
  const u = decodeURIComponent(calls.opened[0]);
  assert.match(u, /^mailto:lee@cpa\.example/);
  assert.match(u, /https:\/\/cloud\.example\/cpa\/tok/);
});

test('handOffToSystem：什么都不支持也不抛错；发送工具集合固定三个', async () => {
  const opened = [];
  const r = await handOffToSystem({ to: 'a@b.co', subject: 's', body: 'b', files: [] }, { navigator: {}, openUrl: (u) => opened.push(u), download: async () => {} });
  assert.equal(r.state, 'draft_opened');
  assert.deepEqual([...OUTBOUND_TOOLS].sort(), ['create_cpa_link', 'deliver_document', 'export_cpa_pack']);
});
