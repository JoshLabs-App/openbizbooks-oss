import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bankProviderStatus, createLinkToken } from '../src/bank_provider.js';
import { buildFreshness } from '../src/backup_freshness.js';

test('bank provider disabled by default, never collects credentials', async () => {
  assert.equal(bankProviderStatus({}).configured, false);
  const r = await createLinkToken({}, 'u1');
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'BANK_PROVIDER_NOT_CONFIGURED');
  assert.match(r.error.message, /CSV\/OFX/);
});

test('freshness carries materialized_ops', () => {
  const f = buildFreshness({ bookId: 'b', backupAtMs: 1000, seq: 7, cloudHeadSeq: 7, materializedOps: 3, nowMs: 2000 });
  assert.equal(f.pending_ops, 0);
  assert.equal(f.materialized_ops, 3);
});
