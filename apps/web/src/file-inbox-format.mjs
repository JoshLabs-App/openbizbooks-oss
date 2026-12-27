// 用途：文件收件箱纯格式化（状态标签/摘要/大小），无 DOM 依赖可单测。

export const FILE_STATE_LABELS = {
  awaiting_upload: '等待上传',
  processing: '识别中',
  proposal_queued: '已出确认卡',
  stored: '已保存待看',
  duplicate: '重复文件',
  failed: '处理失败',
};

export function fileStateLabel(state) {
  return FILE_STATE_LABELS[state] || state || '';
}

export function fileSizeText(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 一行文件摘要（状态 + 识别结果/错误），供 UI 与测试共用。 */
export function fileSummary(f) {
  const parts = [fileStateLabel(f.state)];
  if (f.extracted?.summary) parts.push(f.extracted.summary);
  if (f.extracted?.duplicateWarning) parts.push('疑似重复账单，请核对');
  if (f.error?.message) parts.push(f.error.message);
  return parts.filter(Boolean).join(' · ');
}
