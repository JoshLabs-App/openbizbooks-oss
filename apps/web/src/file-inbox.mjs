// 用途：设置「外部 AI 连接」里的文件收件箱——外部 AI 经 MCP 上传的小票/发票/PDF/CSV
// 在这里看状态（待处理/已出确认卡/已保存/失败）、看原图、重试、删除，并设置保留天数。
// 文件只存在云端私有存储，只有老板（与授权会计链接）能打开原文件。

import { wb, $, esc, toast, modal, localDateStr } from './wb-state.mjs';
import { fileSizeText, fileSummary } from './file-inbox-format.mjs';

function fileRowHtml(f) {
  const when = f.createdAt ? localDateStr(new Date(f.createdAt)) : '';
  const canView = f.state !== 'awaiting_upload' && f.state !== 'duplicate';
  const view = canView
    ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.viewMcpFileUi('${esc(f.fileId)}')">看原图</button>`
    : '';
  const retry = f.state === 'failed' && f.error?.retryable
    ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.retryMcpFileUi('${esc(f.fileId)}')">重试</button>`
    : '';
  const del = `<button type="button" class="btn btn-secondary btn-xs" style="color:var(--expense-text);" onclick="window.OBB.app.deleteMcpFileUi('${esc(f.fileId)}')">删除</button>`;
  return `
    <div class="m-cell">
      <div class="m-cell-body">
        <span class="m-cell-label" style="font-weight:700;">${esc(f.filename || '文件')}</span>
        <span class="m-cell-sub">${esc(fileSummary(f))}</span>
        <span class="m-cell-sub">${esc(f.clientLabel || '外部 AI')} · ${esc(when)} · ${esc(fileSizeText(f.sizeBytes))}${f.note ? ` · ${esc(f.note)}` : ''}</span>
      </div>
      ${view}${retry}${del}
    </div>`;
}

export function fileInboxSectionHtml() {
  return `
    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">文件收件箱</div>
      <div class="m-section-foot" style="margin-bottom:var(--space-2);">外部 AI 可以把小票照片、PDF 发票、银行 CSV 发进账本，识别后出确认卡等你批准；识别不了的先存这里。原文件只有你和授权会计能打开。</div>
      <div class="m-group" id="mcp-files-list"><div class="m-cell"><span class="m-cell-sub">正在读取…</span></div></div>
      <div class="m-group" style="margin-top:var(--space-2);">
        <label class="m-cell"><span class="m-cell-label">文件保留</span>
          <select id="mcp-file-retention" class="m-cell-input" onchange="window.OBB.app.saveMcpFileRetentionUi(this.value)">
            <option value="30">30 天</option>
            <option value="90">90 天</option>
            <option value="365">1 年</option>
            <option value="1825">5 年</option>
          </select></label>
      </div>
      <button type="button" class="btn btn-secondary" style="width:100%;margin-top:10px;" onclick="window.OBB.app.cleanupMcpFilesUi()">清理过期与失败文件</button>
    </div>`;
}

export async function refreshFileInbox() {
  const box = $('mcp-files-list');
  if (!box || !wb.cloud?.signedIn) return;
  try {
    const data = await wb.cloud.mcpFiles(wb.book);
    const files = data.files || [];
    box.innerHTML = files.length
      ? files.map(fileRowHtml).join('')
      : '<div class="m-cell"><span class="m-cell-sub">还没有外部 AI 发来的文件。在 Claude、ChatGPT 或 Muse 里把小票照片发给它，它就能送进这里。</span></div>';
    const sel = $('mcp-file-retention');
    if (sel && data.retentionDays) sel.value = String(data.retentionDays);
  } catch (e) {
    box.innerHTML = `<div class="m-cell"><span class="m-cell-sub">文件列表读取失败：${esc(e.message || e)}</span></div>`;
  }
}

export async function viewMcpFileUi(fileId) {
  try {
    const blob = await wb.cloud.mcpFileBlob(fileId);
    const url = URL.createObjectURL(blob);
    if (blob.type.startsWith('image/')) {
      modal('obb-file-preview', `
        <div class="m-sheet-nav"><span></span><span class="m-nav-title">原文件</span>
        <button type="button" class="m-nav-act is-close" onclick="window.OBB.app.closeModal('obb-file-preview')" aria-label="关闭">✕</button></div>
        <div style="padding:var(--space-3);"><img src="${url}" alt="原文件" style="max-width:100%;border-radius:var(--radius-md);"></div>`);
    } else {
      window.open(url, '_blank', 'noopener');
    }
  } catch (e) {
    toast(`原文件打开失败：${e.message || e}`, 'error');
  }
}

export async function retryMcpFileUi(fileId) {
  try {
    await wb.cloud.retryMcpFile(fileId);
    toast('已重新识别。');
    await refreshFileInbox();
  } catch (e) {
    toast(`重试失败：${e.message || e}`, 'error');
  }
}

export async function deleteMcpFileUi(fileId) {
  try {
    await wb.cloud.deleteMcpFile(fileId);
    toast('文件已删除。');
    await refreshFileInbox();
  } catch (e) {
    toast(`删除失败：${e.message || e}`, 'error');
  }
}

export async function saveMcpFileRetentionUi(days) {
  try {
    await wb.cloud.saveMcpFileRetention(Number(days));
    toast('文件保留天数已保存，过期文件会自动清理。');
  } catch (e) {
    toast(`保存失败：${e.message || e}`, 'error');
  }
}

export async function cleanupMcpFilesUi() {
  try {
    const a = await wb.cloud.cleanupMcpFiles('expired');
    const b = await wb.cloud.cleanupMcpFiles('failed');
    toast(`已清理 ${(a.deleted || 0) + (b.deleted || 0)} 个文件。`);
    await refreshFileInbox();
  } catch (e) {
    toast(`清理失败：${e.message || e}`, 'error');
  }
}
