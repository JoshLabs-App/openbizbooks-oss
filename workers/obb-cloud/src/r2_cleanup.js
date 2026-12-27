// 用途：P0-7 R2 对象清理——按前缀分页删干净（R2 list 一页最多 1000 个，
// 只删第一页会漏）。删单本账与删账号共用这一套，删完返回删掉的对象数。

export const bookDbKey = (userId, bookId) => `users/${userId}/books/${encodeURIComponent(bookId)}.sqlite`;
export const bookBackupPrefix = (userId, bookId) => `users/${userId}/backups/${encodeURIComponent(bookId)}/`;
export const bookSnapshotKey = (userId, bookId) =>
  `users/${userId}/snapshots/${encodeURIComponent(bookId)}.json`;

/**
 * 按前缀分页删除全部对象，返回删除个数。删一页再重新列第一页，直到列空为止：
 * 不依赖 cursor 在删除过程中的语义（边删边翻页可能跳过对象），>1000 也不漏。
 */
export async function deleteR2Prefix(env, prefix) {
  if (!env.BOOKS) return 0;
  let deleted = 0;
  for (;;) {
    const page = await env.BOOKS.list({ prefix, limit: 1000 });
    const keys = (page.objects || []).map((o) => o.key);
    if (!keys.length) return deleted;
    await env.BOOKS.delete(keys.length === 1 ? keys[0] : keys);
    deleted += keys.length;
  }
}

/**
 * 删单本账的全部 R2 对象：当前备份 + 全部历史备份（backups/<book>/ 前缀下）
 * + JSON 同步快照。返回删除个数，验收口径是「删账后 R2 无该账对象」。
 */
export async function deleteBookR2Objects(env, userId, bookId) {
  if (!env.BOOKS) return 0;
  let deleted = await deleteR2Prefix(env, bookBackupPrefix(userId, bookId));
  deleted += await deleteR2Prefix(env, `users/${userId}/files/${encodeURIComponent(bookId)}/`);
  for (const key of [bookDbKey(userId, bookId), bookSnapshotKey(userId, bookId)]) {
    const head = env.BOOKS.head ? await env.BOOKS.head(key).catch(() => null) : null;
    await env.BOOKS.delete(key);
    if (head) deleted += 1;
  }
  return deleted;
}
