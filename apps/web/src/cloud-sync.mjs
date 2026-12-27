// 用途：网页端云同步客户端（邮件确认链接 + 验证码兜底登录、全账本 OpLog 推拉、R2 快照恢复、小票纯内存识图与 mcp_inbox 拉取）。
// Web client for workers/obb-cloud: email-code sign-in, OpLog push/pull (multi-device merge
// by the kernel's idempotent replay), R2 ledger backup (read source for Remote MCP), the
// Remote-MCP intent inbox (staged locally as ExternalMcp proposal cards), and the AI intent
// gateway. Pure transport: the kernel decides every ledger change.
import { backupHealth } from './backup-health.mjs';
import { getUiLang } from './i18n.mjs';
import { evaluateTrustPolicy } from './trust-policy.mjs';

const DEFAULT_CLOUD = 'https://cloud.openbizbooks.com';

function read(key, fallback = '') {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function write(key, val) {
  try { val === null ? localStorage.removeItem(key) : localStorage.setItem(key, val); } catch { /* private mode */ }
}

// P0-4：批准/拒绝立即回报云端（外部 AI 不等备份上传）。离线/未登录时先排本机队列，同步时补发。
const RESOLUTION_QUEUE_KEY = 'obb_pending_resolutions';
const INBOX_MAP_KEY = 'obb_inbox_map';

export function queueResolution(item, store = null) {
  const readQ = () => { try { return JSON.parse((store || localStorage).getItem(RESOLUTION_QUEUE_KEY) || '[]'); } catch { return []; } };
  const q = readQ().filter((x) => x.proposalId !== item.proposalId || x.bookId !== item.bookId);
  q.push(item);
  try { (store || localStorage).setItem(RESOLUTION_QUEUE_KEY, JSON.stringify(q.slice(-100))); } catch { /* private mode */ }
  return q.length;
}

export function pendingResolutions(store = null) {
  try { return JSON.parse((store || localStorage).getItem(RESOLUTION_QUEUE_KEY) || '[]'); } catch { return []; }
}

export function clearResolutions(sent, store = null) {
  const keys = new Set(sent.map((x) => `${x.bookId}:${x.proposalId}`));
  const rest = pendingResolutions(store).filter((x) => !keys.has(`${x.bookId}:${x.proposalId}`));
  try { (store || localStorage).setItem(RESOLUTION_QUEUE_KEY, JSON.stringify(rest)); } catch { /* private mode */ }
  return rest.length;
}

/** 深链 confirm=<inboxId> 时靠这张本机映射找到设备上的卡片 id。 */
export function rememberInboxCard(inboxId, proposalId, bookId, store = null, meta = {}) {
  let map = {};
  try { map = JSON.parse((store || localStorage).getItem(INBOX_MAP_KEY) || '{}'); } catch { map = {}; }
  map[inboxId] = { proposalId, bookId, at: Date.now(), ...meta };
  const entries = Object.entries(map).sort((a, b) => b[1].at - a[1].at).slice(0, 200);
  try { (store || localStorage).setItem(INBOX_MAP_KEY, JSON.stringify(Object.fromEntries(entries))); } catch { /* private mode */ }
}

export function inboxCardFor(inboxId, store = null) {
  try { return JSON.parse((store || localStorage).getItem(INBOX_MAP_KEY) || '{}')[inboxId] || null; } catch { return null; }
}

// P1 信任策略：策略缓存（离线用最后已知版本，永不放宽）+ 自动入账审计待回报队列。
const TRUST_POLICY_CACHE_KEY = 'obb_trust_policy_cache';
const TRUST_AUDIT_QUEUE_KEY = 'obb_pending_trust_audit';

export function cacheTrustPolicy(data, store = null) {
  try { (store || localStorage).setItem(TRUST_POLICY_CACHE_KEY, JSON.stringify(data)); } catch { /* private mode */ }
}
export function cachedTrustPolicy(store = null) {
  try { return JSON.parse((store || localStorage).getItem(TRUST_POLICY_CACHE_KEY) || 'null'); } catch { return null; }
}
export function queueTrustAudit(items, store = null) {
  let q = [];
  try { q = JSON.parse((store || localStorage).getItem(TRUST_AUDIT_QUEUE_KEY) || '[]'); } catch { q = []; }
  const seen = new Set(q.map((x) => x.inboxId || x.kernelProposalId));
  for (const item of items || []) {
    const key = item.inboxId || item.kernelProposalId;
    if (key && seen.has(key)) continue;
    q.push(item); seen.add(key);
  }
  try { (store || localStorage).setItem(TRUST_AUDIT_QUEUE_KEY, JSON.stringify(q.slice(-200))); } catch { /* private mode */ }
  return q.length;
}
export function pendingTrustAudit(store = null) {
  try { return JSON.parse((store || localStorage).getItem(TRUST_AUDIT_QUEUE_KEY) || '[]'); } catch { return []; }
}
export function clearTrustAudit(sent, store = null) {
  const keys = new Set((sent || []).map((x) => x.inboxId || x.kernelProposalId));
  const rest = pendingTrustAudit(store).filter((x) => !keys.has(x.inboxId || x.kernelProposalId));
  try { (store || localStorage).setItem(TRUST_AUDIT_QUEUE_KEY, JSON.stringify(rest)); } catch { /* private mode */ }
  return rest.length;
}

export class CloudSync {
  constructor({ kernel, bookId, capsules }) {
    this.k = kernel;
    this.bookId = bookId;
    this.capsules = capsules;
    this.baseUrl = read('obb_cloud_url', DEFAULT_CLOUD).replace(/\/$/, '');
    this.token = read('obb_cloud_token') || null;
    this.email = read('obb_cloud_email') || null;
    this.lastSync = null;
    this.busy = false;
  }

  get signedIn() { return !!this.token; }

  async #fetch(path, { method = 'GET', body, raw, headers = {} } = {}) {
    const h = { ...headers };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const ct = res.headers.get('Content-Type') || '';
    const data = ct.includes('json') ? await res.json() : await res.arrayBuffer();
    if (res.status === 401) { this.signOut(); }
    if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, code: data?.code });
    return data;
  }

  async requestCode(email) {
    this.email = email.trim();
    const r = await this.#fetch('/v1/auth/request-code', { method: 'POST', body: { email: this.email, uiLang: getUiLang() } });
    this.pendingId = r.pendingId || null;
    return r;
  }

  /** 邮件确认链接（D-53）：确认了就登进返回 true；还没确认 false；失效抛 code=link_login_expired */
  async checkEmailLink() {
    if (!this.pendingId || this.token) return false;
    try {
      const r = await this.#fetch('/v1/auth/verify-code', {
        method: 'POST',
        body: { pendingId: this.pendingId, deviceId: this.#deviceId(), deviceName: navigator.userAgent.includes('Mobile') ? 'Phone browser' : 'Browser', platform: 'web' },
      });
      this.pendingId = null;
      this.token = r.token;
      if (r.email) this.email = r.email;
      write('obb_cloud_token', r.token);
      write('obb_cloud_email', this.email);
      return true;
    } catch (e) {
      if (e.status === 409) return false;
      if (e.status === 401) { this.pendingId = null; throw Object.assign(e, { code: 'link_login_expired' }); }
      return false; // 网络瞬断：下一轮再问
    }
  }

  async verifyCode(code) {
    const r = await this.#fetch('/v1/auth/verify-code', {
      method: 'POST',
      body: { email: this.email, code: code.trim(), deviceId: this.#deviceId(), deviceName: navigator.userAgent.includes('Mobile') ? 'Phone browser' : 'Browser', platform: 'web' },
    });
    this.pendingId = null;
    this.token = r.token;
    write('obb_cloud_token', r.token);
    write('obb_cloud_email', this.email);
    return r;
  }

  signOut() {
    this.token = null;
    write('obb_cloud_token', null);
  }

  async deleteAccount() {
    const r = await this.#fetch('/v1/account', { method: 'DELETE' });
    this.token = null;
    this.email = null;
    this.pendingId = null;
    write('obb_cloud_token', null);
    write('obb_cloud_email', null);
    return r;
  }

  #deviceId() {
    let id = read('obb_device_id');
    if (!id) { id = `web_${crypto.randomUUID()}`; write('obb_device_id', id); }
    return id;
  }

  /** Books on the cloud account: [{bookId,name,country,currency,headSeq,snapshotSeq,hasSnapshot}]. */
  async listBooks() {
    return (await this.#fetch('/v1/books')).books || [];
  }

  /**
   * One full round over EVERY book (multi-device): push all local ops (+ book list), list cloud
   * books, pull each one (a book never seen here starts from its snapshot), upload a snapshot
   * where the cloud has none or it is far behind, then stage the current book's MCP inbox and
   * upload its backup. report.books = cloud ∪ local books after the round; report.restored = book
   * ids rebuilt from a cloud snapshot this round (treat like pulled > 0: re-render).
   */
  async syncOnce() {
    if (!this.signedIn || this.busy) return { skipped: true };
    this.busy = true;
    const report = { pushed: 0, pulled: 0, restored: [], inbox: 0, inboxErrors: [], books: [], snapshots: 0, backups: [], backupErrors: [] };
    try {
      // 1. Push everything (all books), in batches; always send the book list so new books register.
      let prep = this.k.call('sync.preparePush', { limit: 200 });
      const mine = new Set();
      for (let guard = 0; guard < 100; guard++) {
        prep.ops.forEach((o) => mine.add(o.opId ?? o.op_id));
        const r = await this.#fetch('/v1/sync/push', { method: 'POST', body: { ops: prep.ops, books: prep.books } });
        if (prep.ops.length) {
          this.k.call('sync.markPushed', { acked: r.acked });
          report.pushed += r.acked.length;
        }
        if (prep.ops.length < 200 || !r.acked?.length) break;
        prep = this.k.call('sync.preparePush', { limit: 200 });
      }

      // 2. Pull every book the account has (cloud ∪ local).
      let cloudBooks = await this.listBooks();
      const ids = [...new Set([...cloudBooks.map((b) => b.bookId), ...prep.books.map((b) => b.id)])];
      for (const bookId of ids) {
        let cursor = Number(this.k.call('sync.preparePush', { limit: 0 }).cursors?.[bookId] ?? 0);
        for (let guard = 0; guard < 200; guard++) {
          const p = await this.#fetch(`/v1/sync/pull?bookId=${encodeURIComponent(bookId)}&afterSeq=${cursor}`);
          if (p.snapshot || (p.ops?.length && p.headSeq > cursor)) {
            this.k.call('sync.applyPull', { bookId, headSeq: p.headSeq, snapshot: p.snapshot, ops: p.ops, now: new Date().toISOString() });
            // A book (re)built from its cloud snapshot changed wholesale: callers must re-render.
            if (p.snapshot && !report.restored.includes(bookId)) report.restored.push(bookId);
            // Our own just-pushed ops come back; only count other devices' changes.
            report.pulled += (p.ops || []).filter((o) => !mine.has(o.opId ?? o.op_id)).length;
          }
          cursor = Math.max(cursor, p.headSeq || 0);
          if (!p.hasMore) break;
        }
      }

      // 3. Checkpoint: a book with no cloud snapshot (or 100+ ops behind) gets one from this device,
      //    now that it holds exactly the cloud head. That is what lets the next device open it.
      const local = this.k.call('sync.preparePush', { limit: 0 });
      for (const b of local.books) {
        const c = cloudBooks.find((x) => x.bookId === b.id);
        const head = Number(local.cursors?.[b.id] ?? 0);
        if (c?.hasSnapshot && head - Number(c.snapshotSeq || 0) < 100) continue;
        const snapshot = this.k.call('sync.exportSnapshot', { bookId: b.id });
        const r = await this.#fetch('/v1/sync/snapshot', { method: 'PUT', body: { bookId: b.id, baseSeq: head, snapshot } });
        if (!r.stale) report.snapshots++;
      }
      cloudBooks = report.snapshots ? await this.listBooks() : cloudBooks;
      const localIds = new Set(local.books.map((b) => b.id));
      const seen = new Set();
      for (const b of [...local.books.map((x) => ({ bookId: x.id, name: x.name, country: x.country, currency: x.currency })), ...cloudBooks]) {
        if (seen.has(b.bookId)) continue;
        seen.add(b.bookId);
        report.books.push({ bookId: b.bookId, name: b.name, country: b.country, currency: b.currency, local: localIds.has(b.bookId) });
      }

      // 4. P0-4：Remote-MCP 意图跨账本拉取——不再只拉当前打开的账本。每条卡出到它自己的账本里，
      //    确认时写回正确账本；本机还没有的账本先留队列（不确认掉），等它同步下来再出卡。
      let inboxItems = null;
      try {
        inboxItems = (await this.#fetch('/v1/mcp-inbox')).items || [];
      } catch (e) {
        if (e.status !== 404) throw e;
        // 旧版云端没有跨账本接口：退回只拉当前账本（行为与以前一致）
        const legacy = await this.#fetch(`/v1/books/${encodeURIComponent(this.bookId)}/mcp-inbox`);
        inboxItems = (legacy.items || []).map((i) => ({ ...i, bookId: this.bookId }));
      }
      const localBookIds = new Set(local.books.map((b) => b.id));
      const done = [];
      const results = [];
      for (const item of inboxItems) {
        const targetBook = item.bookId || this.bookId;
        if (!localBookIds.has(targetBook)) { report.inboxWaiting = (report.inboxWaiting || 0) + 1; continue; }
        try {
          const out = this.k.call('tools.call', {
            bookId: targetBook, name: item.tool, arguments: item.args,
            callerOrigin: { type: 'external_mcp', client_id: item.clientId }, capsules: this.capsules,
            now: new Date().toISOString(), deviceId: 'web', localDate: this.#localToday(),
          });
          report.inbox++;
          if (out?.proposalId) rememberInboxCard(item.id, out.proposalId, targetBook, null, {
            sourceKey: item.sourceKey || item.connectionId || item.clientId || '',
            tool: item.tool, payloadHash: item.payloadHash || '',
          });
          if (!item.redeliver) results.push({ id: item.id, bookId: targetBook, outcome: 'staged', proposalId: out?.proposalId || null });
        } catch (e) {
          // 失败不再悄悄确认掉：把原因回报云端，外部 AI 用 get_proposal_status 能读到（O-25 / D-323）。
          if (!item.redeliver) { report.inboxErrors.push(`${item.tool}: ${e.code || ''} ${e.message}`);
            results.push({ id: item.id, bookId: targetBook, outcome: 'failed', retryable: !e.code, errorCode: e.code || '', errorMessage: String(e.message || '').slice(0, 300) }); }
        }
        if (!item.redeliver) done.push(item.id);
      }
      if (done.length) {
        try {
          await this.#fetch('/v1/mcp-inbox/ack', { method: 'POST', body: { ids: done, results } });
        } catch (e) {
          if (e.status !== 404) throw e;
          await this.#fetch(`/v1/books/${encodeURIComponent(this.bookId)}/mcp-inbox/ack`, { method: 'POST', body: { ids: done, results } });
        }
      }
      // 批准/拒绝回报补发（离线时排的队）；失败留队下一轮再发，不挡同步。
      await this.flushResolutions().catch(() => {});
      // P1 信任策略扫批：新出卡 + 之前待确认的外部卡，按老板策略自动批准额度内小额。
      // 策略拉不到就整批跳过（保守人工），绝不凭旧缓存放宽在线判定。
      try {
        const sweep = await this.trustAutoSweep(local.books);
        report.trustAuto = sweep.autoPosted;
        report.trustBatchId = sweep.batchId;
      } catch (e) {
        report.trustAuto = 0;
        report.trustSkipped = String(e?.code || e?.message || e).slice(0, 120);
      }
      await this.flushTrustAudit().catch(() => {});
      await this.flushResolutions().catch(() => {});

      // 5. P0-2：刷全部账本的云备份，不只当前打开的这本——外部 AI / 会计读的是备份，
      //    只刷当前账本会让其它账本在外部读到旧账。当前账本照旧每轮都传（行为不变）；
      //    其它账本内容没变就跳过（省流量/电量），变了才传。逐本失败只记 report、
      //    下一轮自动重试（哈希只在成功后记录）；当前账本失败仍照旧抛出，让界面提示。
      let currentBackupError = null;
      const backupOrder = [this.bookId, ...local.books.map((b) => b.id).filter((id) => id !== this.bookId)];
      for (const id of backupOrder) {
        if (!localIds.has(id)) continue;
        try {
          const r = await this.uploadBackup(id, { skipUnchanged: id !== this.bookId, cloudSha: cloudBooks.find((x) => x.bookId === id)?.backupSha256 });
          if (r) report.backups.push({ bookId: id, skipped: !!r.skipped, updatedAt: r.updatedAt ?? null, seq: r.seq ?? null });
        } catch (e) {
          report.backupErrors.push(`${id}: ${e.code || ''} ${e.message}`);
          if (id === this.bookId) currentBackupError = e;
        }
      }
      if (currentBackupError) throw currentBackupError;
      this.lastSync = new Date();
      this.lastBooks = report.books;
      return report;
    } finally {
      this.busy = false;
    }
  }

  /** 本机「今天」（本地时区），缺省日期不再按 UTC 算。 */
  #localToday() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /** 会计只读查看链接（O-26 / D-325）：老板批准「生成会计链接」后，由手机向云端要一条（只读，可撤销）。 */
  async createCpaLink({ bookId = this.bookId, year, ttlDays = 30, label = '' } = {}) {
    return this.#fetch('/v1/cpa/links', { method: 'POST', body: { bookId, year, ttlDays, label } });
  }

  /** 这本账是不是「仅在本机」（换账号登录后另存的上一个账号的账）。判断不了就当「是」。 */
  #isLocalOnly(bookId = this.bookId) {
    try {
      const r = this.k.call('sync.preparePush', { limit: 0, includeLocalOnly: true });
      const b = (r.books || []).find((x) => (x.id || x.bookId) === bookId);
      return !b || !!b.localOnly;
    } catch { return true; }
  }

  /** 这本账的同步状态：是不是仅在本机 + 本机已拉到的 OpLog 序号（游标）。判断不了按仅在本机处理。 */
  #bookSyncState(bookId = this.bookId) {
    try {
      const r = this.k.call('sync.preparePush', { limit: 0, includeLocalOnly: true });
      const b = (r.books || []).find((x) => (x.id || x.bookId) === bookId);
      const cursor = Number(r.cursors?.[bookId]);
      return { localOnly: !b || !!b.localOnly, cursor: Number.isInteger(cursor) && cursor >= 0 ? cursor : null };
    } catch { return { localOnly: true, cursor: null }; }
  }

  // 上次成功上传的备份哈希（按账号+账本记）：内容没变的账本不用每轮重传整库。
  #backupHashKey(bookId) { return `obb_backup_sha:${this.email || ''}:${bookId}`; }

  async uploadBackup(bookId = this.bookId, { skipUnchanged = false, cloudSha } = {}) {
    if (!this.signedIn) return null;
    // H2：仅在本机的账本不得上传（守卫放在这里，所有调用方——同步、热更前备份——都过这一关）
    const state = this.#bookSyncState(bookId);
    if (state.localOnly) return null;
    // D-315 备份格式 v2：只上传这本账自己的数据（内核切片），不再带上同一台设备上的其它账本；切不出来就不传（宁可不备份也不多传）。
    const slice = this.k.call('backup.bookSlice', { bookId });
    const bin = atob(slice.bytesBase64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    // 跳过以云端现状为准：云端哈希与本机切片一致才跳（别的设备覆盖过旧备份时哈希对不上，会重传自愈）；
    // 服务端没给哈希（旧版）才退回本机上次成功上传的记录。
    if (skipUnchanged && (cloudSha !== undefined ? cloudSha === hex : read(this.#backupHashKey(bookId)) === hex)) {
      return { ok: true, skipped: true, bookId, sha256: hex, seq: state.cursor };
    }
    try {
      const r = await this.#fetch(`/v1/books/${encodeURIComponent(bookId)}/db`, { method: 'PUT', raw: bytes, headers: { 'Content-Type': 'application/vnd.sqlite3', 'X-Content-Sha256': hex, 'X-OBB-Backup-Format': String(slice.format), 'X-OBB-Backup-Scope': slice.scope, ...(state.cursor !== null ? { 'X-OBB-Backup-Seq': String(state.cursor) } : {}) } });
      write(this.#backupHashKey(bookId), hex);
      if (bookId === this.bookId) backupHealth.record('cloud', { ok: true });
      return r;
    } catch (error) {
      if (bookId === this.bookId) backupHealth.record('cloud', { ok: false, error });
      throw error;
    }
  }

  /** H5：云端这本账的备份清单（最新在前，最多 8 份，第一份是 current）。 */
  async listBackups(bookId = this.bookId) {
    return (await this.#fetch(`/v1/books/${encodeURIComponent(bookId)}/backups`)).backups || [];
  }

  /** P0-7：下载某一份云备份的整库字节（version 来自 listBackups，current = 最新一份）。 */
  async downloadBackup(bookId, version) {
    const q = version && version !== 'current' ? `?version=${encodeURIComponent(version)}` : '';
    const data = await this.#fetch(`/v1/books/${encodeURIComponent(bookId)}/db${q}`);
    return data instanceof Uint8Array ? data : new Uint8Array(data);
  }

  /**
   * P0-7：请云端把某一份备份还原为这本账的当前状态（归档还原前备份、推进同步代次，
   * 其它设备下次同步整体换账）。返回 { headSeq, sha256, stats } 供本机还原后逐项对照。
   */
  async restoreCloudBackup(bookId, version) {
    return this.#fetch(`/v1/books/${encodeURIComponent(bookId)}/backups/restore`, { method: 'POST', body: { version } });
  }

  /** P0-7：删除这本账的云端副本（同步记录 + 全部云备份含历史 + 快照 + 授权）。本机副本由调用方随后删。 */
  async deleteCloudBook(bookId) {
    return this.#fetch(`/v1/books/${encodeURIComponent(bookId)}`, { method: 'DELETE' });
  }

  /** 高级选项：静态 MCP 令牌（scoped + 过期 + 可撤销）。主流连接器优先走 OAuth 一键连接。 */
  async mcpToken(label = 'MCP connector', { scopes, expiresInDays } = {}) {
    if (this.#isLocalOnly()) throw new Error('这本账仅在本机，不能连接外部 AI（它不属于当前登录的账号）。请先切到账号自己的账本。');
    return this.#fetch('/v1/mcp/tokens', { method: 'POST', body: { label, bookId: this.bookId, scopes, expiresInDays } });
  }

  async cpaNotes(bookId) { return (await this.#fetch(`/v1/cpa/notes?bookId=${encodeURIComponent(bookId)}`)).notes || []; }
  async cpaReply(noteId, reply) { return this.#fetch(`/v1/cpa/notes/${encodeURIComponent(noteId)}/reply`, { method: 'POST', body: { reply } }); }
  async cpaAudit(bookId) { return (await this.#fetch(`/v1/cpa/audit?bookId=${encodeURIComponent(bookId)}`)).audit || []; }

  async invoiceSender(bookId) { return this.#fetch(`/v1/invoices/sender?bookId=${encodeURIComponent(bookId)}`); }
  async saveInvoiceSender(body) { return this.#fetch('/v1/invoices/sender', { method: 'PUT', body }); }
  async sendInvoice(body) { return this.#fetch('/v1/invoices/send', { method: 'POST', body }); }
  async invoiceDeliveries(bookId) { return this.#fetch(`/v1/invoices/deliveries?bookId=${encodeURIComponent(bookId)}`); }
  async revokeInvoiceShare(id) { return this.#fetch(`/v1/invoices/share/${encodeURIComponent(id)}`, { method: 'DELETE' }); }

  async entitlements() { return this.#fetch('/v1/entitlements'); }

  /** 外部 AI 连接列表（OAuth + 静态 + 旧版令牌）：scope/过期/状态/最近使用。 */
  async mcpConnections() {
    return (await this.#fetch('/v1/mcp/connections')).connections || [];
  }

  /** 撤销一个连接，立即生效。 */
  async revokeMcpConnection(id) {
    return this.#fetch(`/v1/mcp/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** P0-4：批准/拒绝立即回报云端，外部 AI 马上知道结果（不等备份上传）。先入本机队列再发，断网不丢。 */
  async reportResolution(item) {
    queueResolution(item);
    return this.flushResolutions();
  }

  async flushResolutions() {
    if (!this.signedIn) return { sent: 0 };
    const queued = pendingResolutions();
    if (!queued.length) return { sent: 0 };
    await this.#fetch('/v1/mcp/proposal-resolutions', { method: 'POST', body: { resolutions: queued } });
    clearResolutions(queued);
    return { sent: queued.length };
  }

  /** P0-4：云端排队卡摘要（前台轻量轮询用，不拉全量同步）。 */
  async inboxSummary() {
    return this.#fetch('/v1/mcp-inbox/summary');
  }

  /** P0-4：给某个连接登记/清除状态回调 Webhook（secret 只回显一次）。 */
  async setConnectionWebhook(connectionId, url) {
    if (!url) return this.#fetch(`/v1/mcp/connections/${encodeURIComponent(connectionId)}/webhook`, { method: 'DELETE' });
    return this.#fetch(`/v1/mcp/connections/${encodeURIComponent(connectionId)}/webhook`, { method: 'PUT', body: { url } });
  }

  /** P0-4：Web Push（浏览器/PWA）公钥与订阅登记。 */
  async pushVapidKey() {
    return this.#fetch('/v1/push/vapid-public-key');
  }

  async savePushSubscription(subscription) {
    const json = typeof subscription?.toJSON === 'function' ? subscription.toJSON() : subscription;
    return this.#fetch('/v1/push/subscriptions', { method: 'POST', body: json });
  }

  async deletePushSubscription(endpoint) {
    return this.#fetch('/v1/push/subscriptions', { method: 'DELETE', body: { endpoint } });
  }

  /** P0-5 死信：过期/出卡失败的外部提议（跨账本），老板可重提或清除。 */
  async deadProposals() {
    return (await this.#fetch('/v1/mcp-inbox/dead')).items || [];
  }

  async requeueDeadProposal(id) {
    return this.#fetch(`/v1/mcp-inbox/dead/${encodeURIComponent(id)}/requeue`, { method: 'POST', body: {} });
  }

  async clearDeadProposal(id) {
    return this.#fetch(`/v1/mcp-inbox/dead/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** P1-2 MCP 文件收件箱：外部 AI 上传的文件（待处理/已出卡/失败）+ 保留天数。 */
  async mcpFiles(bookId = this.bookId) {
    return this.#fetch(`/v1/mcp-files?book=${encodeURIComponent(bookId)}`);
  }

  async mcpFileBlob(fileId) {
    const res = await fetch(`${this.baseUrl}/v1/mcp-files/${encodeURIComponent(fileId)}/content`, {
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
    });
    if (!res.ok) throw new Error(`文件读取失败（${res.status}）`);
    return res.blob();
  }

  async retryMcpFile(fileId) {
    return this.#fetch(`/v1/mcp-files/${encodeURIComponent(fileId)}/retry`, { method: 'POST', body: {} });
  }

  async deleteMcpFile(fileId) {
    return this.#fetch(`/v1/mcp-files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
  }

  async saveMcpFileRetention(retentionDays) {
    return this.#fetch('/v1/mcp-files/settings', { method: 'POST', body: { retentionDays } });
  }

  async cleanupMcpFiles(scope = 'expired') {
    return this.#fetch('/v1/mcp-files/cleanup', { method: 'POST', body: { scope } });
  }

  /** MCP 使用审计（谁/何时/工具/结果，不含参数）。 */
  async mcpAudit(limit = 30) {
    return (await this.#fetch(`/v1/mcp/audit?limit=${limit}`)).audit || [];
  }

  // ---- P1 信任策略（老板专属接口；外部 AI 令牌调不到） ----

  async trustPolicy(day = this.#localToday()) {
    const data = await this.#fetch(`/v1/trust/policy?day=${encodeURIComponent(day)}`);
    cacheTrustPolicy(data);
    return data;
  }

  async saveTrustPolicy(policy, expectedVersion) {
    const data = await this.#fetch('/v1/trust/policy', {
      method: 'PUT', body: { policy, expectedVersion, confirm: true },
    });
    cacheTrustPolicy({ ...data, usageByRule: cachedTrustPolicy()?.usageByRule || {} });
    return data;
  }

  async trustStats() {
    return (await this.#fetch('/v1/trust/stats')).stats || { bySource: [], byTool: [], byMerchant: [], byAccount: [] };
  }

  async trustAudit(limit = 100) {
    return this.#fetch(`/v1/trust/audit?limit=${limit}`);
  }

  async reportTrustUndo(batchId, results) {
    return this.#fetch('/v1/trust/audit/undo-report', { method: 'POST', body: { batchId, results } });
  }

  async flushTrustAudit() {
    if (!this.signedIn) return { sent: 0 };
    const queued = pendingTrustAudit();
    if (!queued.length) return { sent: 0 };
    await this.#fetch('/v1/trust/audit', { method: 'POST', body: { items: queued } });
    clearTrustAudit(queued);
    return { sent: queued.length };
  }

  /**
   * P1 自动入账扫批：对每本本地账本的待确认外部卡逐张判定。
   * 只批准老板策略额度内的小额普通支出/新收入（走内核 resolve_proposal 老板确认路径，
   * 不绕内核/硬锁）；其余留卡人工。整批共用 batchId，审计先入本机队列再回报云端。
   * 策略必须本轮新鲜拉取（跨设备一致 + 今日额度以云端审计为准），拉不到抛错由调用方跳过。
   */
  async trustAutoSweep(localBooks = null) {
    const today = this.#localToday();
    const data = await this.trustPolicy(today);
    const policy = { version: data.version, rules: data.policy?.rules || [], directPost: data.policy?.directPost === true };
    if (!policy.directPost && !policy.rules.some((r) => r.enabled)) return { autoPosted: 0, batchId: null };
    const usageByRule = { ...(data.usageByRule || {}) };
    for (const item of pendingTrustAudit()) {
      if (item.dayKey === today && item.ruleId) usageByRule[item.ruleId] = (usageByRule[item.ruleId] || 0) + Number(item.amountCents || 0);
    }
    const books = localBooks || this.k.call('sync.preparePush', { limit: 0 }).books || [];
    let inboxMap = {};
    try { inboxMap = JSON.parse(localStorage.getItem(INBOX_MAP_KEY) || '{}'); } catch { inboxMap = {}; }
    const sourceByProposal = new Map();
    for (const [inboxId, v] of Object.entries(inboxMap)) {
      if (v?.proposalId) sourceByProposal.set(v.proposalId, { inboxId, ...v });
    }
    const batchId = `auto_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const auditItems = [];
    let autoPosted = 0;
    for (const book of books) {
      const bookId = book.id || book.bookId;
      let pending = [];
      try {
        pending = this.k.call('tools.call', {
          bookId, name: 'list_pending_proposals', arguments: {},
          callerOrigin: { type: 'in_app_owner', actor_id: 'owner-web' }, capsules: this.capsules,
          now: new Date().toISOString(), deviceId: 'web', localDate: today,
        }).proposals || [];
      } catch { continue; }
      for (const card of pending) {
        const src = sourceByProposal.get(card.proposalId);
        if (!src?.sourceKey) continue; // 只自动处理外部排队进来的卡，本机 Bibi 卡走原有自动保存策略
        const verdict = evaluateTrustPolicy({
          policy, usageByRule, card, sourceKey: src.sourceKey,
          bookCurrency: book.currency || card.currency, today,
        });
        if (verdict.decision !== 'auto') continue;
        try {
          const res = this.k.call('tools.call', {
            bookId, name: 'resolve_proposal',
            arguments: { proposal_id: card.proposalId, decision: 'approve' },
            callerOrigin: { type: 'in_app_owner', actor_id: 'owner-web' }, capsules: this.capsules,
            now: new Date().toISOString(), deviceId: 'web', localDate: today,
          });
          usageByRule[verdict.ruleId] = verdict.usageAfterCents;
          autoPosted++;
          auditItems.push({
            batchId, bookId, inboxId: src.inboxId, kernelProposalId: card.proposalId,
            sourceKey: src.sourceKey, sourceLabel: src.sourceKey === 'email-agent' ? '专属收票邮箱' : '',
            toolName: card.toolName, category: verdict.facts.category,
            merchantNorm: verdict.facts.merchantNorm, merchantLabel: verdict.facts.merchant,
            accountCode: verdict.facts.accountCode, amountCents: verdict.facts.amountCents,
            currency: verdict.facts.currency, policyVersion: verdict.policyVersion,
            ruleId: verdict.ruleId, reason: verdict.reason, payloadHash: src.payloadHash || '',
            entityType: res?.proposal?.resolvedEntityType || null,
            entityId: res?.proposal?.resolvedEntityId || null,
            dayKey: today, usageBeforeCents: verdict.usageBeforeCents,
            usageAfterCents: verdict.usageAfterCents, createdAt: Date.now(),
          });
          queueResolution({
            bookId, proposalId: card.proposalId, decision: 'approved', auto: true, batchId,
            resolvedEntityType: res?.proposal?.resolvedEntityType || null,
            resolvedEntityId: res?.proposal?.resolvedEntityId || null,
            summary: String(res?.summary || '').slice(0, 300), resolvedAt: Date.now(),
          });
        } catch { /* 单张批准失败留卡人工，不挡整批 */ }
      }
    }
    if (auditItems.length) queueTrustAudit(auditItems);
    return { autoPosted, batchId: auditItems.length ? batchId : null };
  }

  /** L2: AI-drafted regional tax pack, validated by the kernel in the cloud; returns { validated, capsule, sourceChecks }. */
  async taxpackDraft(country, region) {
    return this.#fetch('/v1/taxpacks/draft', { method: 'POST', body: { country, region, uiLang: getUiLang() } });
  }

  /** JoshMoney account link (same email / Apple / Google sign-in) — read-only. */
  async jmBooks() {
    return this.#fetch('/v1/joshmoney/books');
  }

  async jmExport(bookId) {
    return this.#fetch(`/v1/joshmoney/export?bookId=${encodeURIComponent(bookId)}`);
  }

  /** Reads lightweight, zero-PII active screen context so AI knows which tab/period the owner is viewing. */
  #activeViewContext() {
    if (typeof document === 'undefined') return null;
    const tab = document.body?.dataset?.activeTab || 'home';
    const search = document.querySelector?.('#wb-ledger-search, #jm-search-input')?.value?.trim()?.slice(0, 60) || '';
    const period = document.querySelector?.('#jm-tax-fy-select, #wb-period-select')?.value?.trim()?.slice(0, 24) || '';
    return { activeTab: tab, uiLang: getUiLang(), ...(getUiLang() === 'en' ? { replyLanguage: 'English (en-CA)' } : {}), ...(search ? { searchFilter: search } : {}), ...(period ? { period } : {}) };
  }

  /** Natural-language fallback (L1 model behind the redacting gateway + Stage-1 progressive routing). */
  async intent(text, today, capabilityDirectory, activeAlerts = [], recentContext = null) {
    const activeViewContext = this.#activeViewContext();
    const r = await this.#fetch('/v1/ai/intent', {
      method: 'POST',
      body: {
        text,
        today,
        capabilityDirectory,
        activeAlerts,
        ...(activeViewContext ? { activeViewContext } : {}),
        ...(recentContext ? { recentContext } : {}),
      },
    });
    return r.intent;
  }

  /** L2: Dialogue-to-Capsule synthesizer verified by the cloud WASM 6-gate sandbox. */
  async synthesizeCapsule(prompt) {
    return this.#fetch('/v1/capsules/synthesize', { method: 'POST', body: { prompt, uiLang: getUiLang(), ...(getUiLang() === 'en' ? { replyLanguage: 'English (en-CA)' } : {}) } });
  }

  /** Pushes zero-PII evolution digest to aggregate friction signals. */
  async pushEvolutionTelemetry(digest) {
    return this.#fetch('/v1/evolve/telemetry', { method: 'POST', body: { digest } });
  }

  /** Requests an AI Co-Designer software evolution RFC mapped to exact code slices. */
  async requestEvolutionRfc(focus = '') {
    return this.#fetch('/v1/evolve/rfc', { method: 'POST', body: { focus, uiLang: getUiLang() } });
  }

  /** AI colleague reasoning reply under COLLEAGUE_REPLY_RULES (L1 model, PII redacted, kernel numbers verbatim). */
  async colleagueReply(facts, question = '') {
    const activeViewContext = this.#activeViewContext();
    const r = await this.#fetch('/v1/ai/colleague', { method: 'POST', body: { facts, question, uiLang: getUiLang(), ...(getUiLang() === 'en' ? { replyLanguage: 'English (en-CA)' } : {}), ...(activeViewContext ? { activeViewContext } : {}) } });
    return r.reply;
  }

  /** First-principles self-solving orchestrator: multi-step tool_plan or synthesized SQL/formula/journal wheel. */
  async solve({ text, today, bookContext, priorAttempt = null, compileError = null }) {
    const activeViewContext = this.#activeViewContext();
    const r = await this.#fetch('/v1/ai/solve', {
      method: 'POST',
      body: { text, today, bookContext, priorAttempt, compileError, ...(activeViewContext ? { activeViewContext } : {}) },
    });
    return r.solution;
  }

  /** Short voice command transcription via Cloudflare Whisper-v3-turbo (ephemeral, zero audio storage). */
  async transcribeAudio(bytes, mimeType = 'audio/webm', lang = 'auto', vocab = '') {
    const params = new URLSearchParams();
    if (lang) params.set('lang', lang);
    if (vocab) params.set('vocab', String(vocab).slice(0, 240));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.#fetch(`/v1/ai/stt${qs}`, {
      method: 'POST',
      raw: bytes,
      headers: { 'Content-Type': mimeType || 'audio/webm' },
    });
  }

  /** Ephemeral zero-storage cloud vision receipt transcription (POST /v1/ai/receipt). */
  async recognizeReceipt(payload = {}) {
    const body = { imageBase64: payload.imageBase64, mime: payload.mime || 'image/jpeg', uiLang: getUiLang() };
    if (payload.bookCurrency) body.bookCurrency = payload.bookCurrency;
    if (payload.today) body.today = payload.today;
    return this.#fetch('/v1/ai/receipt', { method: 'POST', body });
  }

  /** Infers a declarative ColumnMappingSpec from redacted header + up to 3 sample rows. */
  async mapTable(payload) {
    const r = await this.#fetch('/v1/ai/map-table', { method: 'POST', body: { ...payload, uiLang: getUiLang() } });
    return r.mapping;
  }

  /** Fire-and-forget anonymized structural wheel blueprint counter (zero PII, zero customer amounts). */
  async reportWheelBlueprint(meta) {
    try {
      return await this.#fetch('/v1/ai/wheel-blueprint', { method: 'POST', body: meta });
    } catch {
      return null;
    }
  }

  /** Automatic zero-PII software capability-gap / unresolved-friction issue reporter to D1 `evolution_issues`. */
  async reportSoftwareIssue(issue) {
    try {
      return await this.#fetch('/v1/evolve/issues', { method: 'POST', body: issue });
    } catch {
      return null;
    }
  }

  /** Checks whether any locally reported software issues have been shipped in the background self-heal loop. */
  async checkIssueUpdates(issueHashes) {
    try {
      return await this.#fetch('/v1/evolve/issues/check-updates', { method: 'POST', body: { issueHashes } });
    } catch {
      return { shipped: [] };
    }
  }

  /** D-52: 24x7 colleague mailbox, async work items, morning brief, and L2 trust cage rules. */
  async getAgentInbox() {
    return this.#fetch(`/v1/books/${encodeURIComponent(this.bookId)}/agent/inbox`);
  }

  async rotateAgentMailbox() {
    return this.#fetch(`/v1/books/${encodeURIComponent(this.bookId)}/agent/mailbox/rotate`, { method: 'POST', body: {} });
  }

  async ingestBillEmail({ from = '', subject = '', text = '' }) {
    return this.#fetch(`/v1/books/${encodeURIComponent(this.bookId)}/agent/ingest-email`, {
      method: 'POST',
      body: { from, subject, text },
    });
  }

  async refreshMorningBrief(asOf) {
    return this.#fetch(`/v1/books/${encodeURIComponent(this.bookId)}/agent/morning-brief/refresh`, {
      method: 'POST',
      body: asOf ? { asOf } : {},
    });
  }

  async toggleTrustRule(payload) {
    return this.#fetch(`/v1/books/${encodeURIComponent(this.bookId)}/agent/trust/toggle`, {
      method: 'POST',
      body: payload,
    });
  }
}
