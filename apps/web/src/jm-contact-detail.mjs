// 用途：客户/供应商详情下钻弹窗（资料编辑、私密备注 merchantNote、税号脱敏展示、关联发票与收支流水、一键导航/记里程/开发票）。

import { maskTaxId, openExternalUrl } from './jm-doc-export.mjs';
import { wb, $, esc, fmt, toast, modal, closeModal, persist, rpc, tool, act } from './wb-state.mjs';

let activeContactId = null;
let editing = false;
let createRole = 'customer';
let savedCallback = null;

function noteStorageKey(contactId) {
  return `obb_contact_note:${wb.book || 'default'}:${contactId}`;
}

export function getContactMerchantNote(contact) {
  if (!contact) return '';
  const fromMeta = contact.metadata?.merchantNote ?? contact.merchantNote;
  if (typeof fromMeta === 'string' && fromMeta.trim()) return fromMeta.trim();
  try {
    if (contact.id && typeof localStorage !== 'undefined') {
      return localStorage.getItem(noteStorageKey(contact.id)) || '';
    }
  } catch { /* ignore */ }
  return '';
}

export function setContactMerchantNote(contactId, note) {
  if (!contactId || typeof localStorage === 'undefined') return;
  try {
    const clean = String(note ?? '').trim();
    if (clean) localStorage.setItem(noteStorageKey(contactId), clean);
    else localStorage.removeItem(noteStorageKey(contactId));
  } catch { /* ignore */ }
}

function findContact(id) {
  if (!id) return null;
  try {
    return (rpc('contact.list', { bookId: wb.book }).contacts || []).find((c) => c.id === id) || null;
  } catch { return null; }
}

function relatedDocsAndTx(contact) {
  const nameLc = String(contact?.name || '').trim().toLowerCase();
  if (!nameLc) return { invoices: [], txs: [] };
  let invoices = [], txs = [];
  try {
    invoices = (tool('query_ledger', { scope: 'documents', doc_type: 'invoice', limit: 150 }).items || [])
      .filter((d) => String(d.payload?.customerName || '').trim().toLowerCase() === nameLc && d.status !== 'void');
  } catch { /* ignore */ }
  try {
    txs = (tool('query_ledger', { scope: 'transactions', text: contact.name, limit: 40 }).items || [])
      .filter((t) => t.status === 'posted');
  } catch { /* ignore */ }
  return { invoices, txs };
}

function renderEditView(c) {
  const isNew = !c;
  const role = c?.role || createRole || 'customer';
  const note = c ? getContactMerchantNote(c) : '';
  const maskedTax = c?.taxId ? maskTaxId(c.taxId) : '';
  return `
    <div class="mf-head">
      <div style="font-weight:700;font-size:var(--fs-lg);">${isNew ? '新增联系人' : `编辑 · ${esc(c.name)}`}</div>
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.closeModal('obb-contact-detail')">关闭</button>
    </div>
    <div class="mf-form">
      <div class="mf-row">
        <label class="mf-field">
          <span class="mf-label">姓名 / 公司名称 *</span>
          <input class="mf-input" id="cd-name" placeholder="例如 Maple Kitchens" value="${esc(c?.name || '')}">
        </label>
        <label class="mf-field">
          <span class="mf-label">往来身份</span>
          <select class="mf-input" id="cd-role">
            <option value="customer" ${role === 'customer' ? 'selected' : ''}>客户 (Customer)</option>
            <option value="vendor" ${role === 'vendor' ? 'selected' : ''}>供应商 (Vendor)</option>
            <option value="contractor" ${role === 'contractor' ? 'selected' : ''}>分包合同工 (T5018 / 1099)</option>
          </select>
        </label>
      </div>
      <div class="mf-row">
        <label class="mf-field">
          <span class="mf-label">联系电话</span>
          <input class="mf-input" id="cd-phone" placeholder="例如 416-555-0188" value="${esc(c?.phone || '')}">
        </label>
        <label class="mf-field">
          <span class="mf-label">电子邮箱</span>
          <input class="mf-input" id="cd-email" placeholder="name@example.com" value="${esc(c?.email || '')}">
        </label>
      </div>
      <label class="mf-field">
        <span class="mf-label">街道地址（填写后可在地图定位与路线规划）</span>
        <input class="mf-input" id="cd-addr" placeholder="例如 120 King St W, Toronto, ON" value="${esc(c?.address || '')}">
      </label>
      <div class="mf-row">
        <label class="mf-field">
          <span class="mf-label">税号 / SIN（仅展示脱敏末位，留空保持原值）</span>
          <input class="mf-input" id="cd-tax" autocomplete="off"
            placeholder="${maskedTax ? `已保存 ${maskedTax}（留空保持不变）` : '选填，例如 GST/HST 或分包税号'}" value="">
        </label>
        <label class="mf-field">
          <span class="mf-label">老板私密备注（仅本机可见，不印上发票）</span>
          <input class="mf-input" id="cd-note" placeholder="例如 熟客九折 / 门禁码 3021" value="${esc(note)}">
        </label>
      </div>
      <div class="mf-actions">
        ${isNew
          ? '<button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal(\'obb-contact-detail\')">取消</button>'
          : '<button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.jmCdToggleEdit()">取消编辑</button>'}
        <button type="button" class="btn btn-approve btn-sm" onclick="window.OBB.app.jmCdSave()">保存资料</button>
      </div>
    </div>`;
}

function renderDetailView(c) {
  const roleZh = { customer: '客户', vendor: '供应商', contractor: '分包工' }[c.role] || '联系人';
  const note = getContactMerchantNote(c);
  const maskedTax = maskTaxId(c.taxId);
  const { invoices, txs } = relatedDocsAndTx(c);
  const billedCents = invoices.reduce((s, d) => s + Number(d.totalCents || 0), 0);
  const openCents = invoices.reduce((s, d) => s + (['issued', 'sent', 'partial'].includes(d.status) ? Math.max(0, Number(d.openCents || 0)) : 0), 0);

  return `
    <div class="mf-head">
      <div>
        <div style="font-weight:700;font-size:var(--fs-xl);display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;">
          <span>${esc(c.name)}</span>
          <span class="pill pill-subtle">${esc(roleZh)}</span>
        </div>
        <div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-top:2px;">
          ${esc([c.phone, c.email].filter(Boolean).join(' · ') || '暂无电话或邮箱')}
        </div>
      </div>
      <div style="display:flex;gap:6px;">
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmCdToggleEdit()">编辑</button>
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.closeModal('obb-contact-detail')">关闭</button>
      </div>
    </div>

    <div class="jm-subcard" style="margin-bottom:10px;">
      ${c.address ? `<div style="font-size:var(--fs-sm);margin-bottom:6px;"><strong>地址：</strong>${esc(c.address)}</div>` : '<div class="mf-hint" style="margin-bottom:6px;">暂无街道地址，点右上角「编辑」补充后即可地图导航。</div>'}
      ${maskedTax ? `<div style="font-size:var(--fs-xs);color:var(--text-secondary);margin-bottom:var(--space-1);">税号：<span class="mono">${esc(maskedTax)}</span></div>` : ''}
      ${note ? `<div class="jm-cd-note"><strong>私密备注：</strong>${esc(note)}</div>` : ''}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:var(--space-2);">
        ${c.address ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmCdNavigate(${esc(JSON.stringify(c.address))})">地图导航</button>` : ''}
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmCdMileage(${esc(JSON.stringify(c.name))})">顺手记里程</button>
        <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.jmCdNewInvoice('${esc(c.id)}')">给 TA 开发票</button>
      </div>
    </div>

    <div class="jm-kpi-grid3" style="margin-bottom:10px;">
      <div class="jm-kpi-card"><div class="jm-kpi-k">累计开票 (${invoices.length})</div><div class="jm-kpi-v num" style="color:var(--income-text);">${fmt(billedCents)}</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">当前待收</div><div class="jm-kpi-v num" style="color:${openCents > 0 ? 'var(--expense-text)' : 'var(--income-text)'};">${fmt(openCents)}</div></div>
      <div class="jm-kpi-card"><div class="jm-kpi-k">往来流水</div><div class="jm-kpi-v num">${txs.length} 笔</div></div>
    </div>

    <div class="mf-row">
      <div class="jm-subcard">
        <div style="font-weight:700;font-size:var(--fs-sm);margin-bottom:6px;">关联发票 (${invoices.length})</div>
        ${invoices.length ? invoices.slice(0, 8).map((d) => `
          <div class="mf-preview-row" style="cursor:pointer;" onclick="window.OBB.app.jmCdOpenInvoice('${esc(d.id)}')">
            <span><span class="mono">${esc(d.docNumber)}</span> · ${esc(d.docDate)}</span>
            <strong class="num" style="color:var(--income-text);">${fmt(d.totalCents)}</strong>
          </div>`).join('') : '<div class="mf-hint">暂无关联发票</div>'}
      </div>
      <div class="jm-subcard">
        <div style="font-weight:700;font-size:var(--fs-sm);margin-bottom:6px;">近期收支流水 (${txs.length})</div>
        ${txs.length ? txs.slice(0, 8).map((t) => `
          <div class="mf-preview-row">
            <span>${esc(t.date)} · ${esc(t.memo || t.contact || '往来记录')}</span>
            <strong class="num" style="color:${t.entryKind === 'income' || t.entryKind === 'payment' ? 'var(--income-text)' : 'var(--expense-text)'};">${fmt(t.totalCents)}</strong>
          </div>`).join('') : '<div class="mf-hint">暂无往来收支流水</div>'}
      </div>
    </div>`;
}

function render() {
  const c = activeContactId ? findContact(activeContactId) : null;
  if (!editing && !c) { closeModal('obb-contact-detail'); return; }
  modal('obb-contact-detail', editing ? renderEditView(c) : renderDetailView(c), '680px');
}

export function openContactDetailModal(contactId, opts = {}) {
  activeContactId = contactId;
  editing = Boolean(opts.edit);
  savedCallback = typeof opts.onSaved === 'function' ? opts.onSaved : null;
  render();
}

export function openContactCreateModal(role = 'customer', onSaved = null) {
  activeContactId = null;
  createRole = role || 'customer';
  editing = true;
  savedCallback = typeof onSaved === 'function' ? onSaved : null;
  render();
}

export const jmContactDetailActions = {
  jmCdOpen(id) { openContactDetailModal(id, { edit: false }); },
  jmCdNew(role = 'customer') { openContactCreateModal(role); },
  jmCdToggleEdit() { editing = !editing; render(); },
  jmCdSave() {
    const name = ($('cd-name')?.value || '').trim();
    if (!name) { toast('请输入联系人名称。', 'error'); return; }
    const existing = activeContactId ? findContact(activeContactId) : null;
    const role = $('cd-role')?.value || 'customer';
    const rawTax = ($('cd-tax')?.value || '').trim();
    const merchantNote = ($('cd-note')?.value || '').trim();
    const res = act(() => {
      const saved = rpc('contact.upsert', {
        bookId: wb.book,
        id: existing?.id || undefined,
        name,
        role,
        phone: ($('cd-phone')?.value || '').trim(),
        email: ($('cd-email')?.value || '').trim(),
        address: ($('cd-addr')?.value || '').trim(),
        taxId: rawTax || (existing?.taxId || ''),
        isContractor: role === 'contractor',
        metadata: { ...(existing?.metadata || {}), merchantNote },
      });
      persist();
      return saved;
    }, '联系人资料已保存 ✓');
    const savedId = res?.id || res?.contact?.id || existing?.id;
    if (savedId) {
      setContactMerchantNote(savedId, merchantNote);
      activeContactId = savedId;
    }
    editing = false;
    if (savedCallback) savedCallback(savedId);
    if (activeContactId) render();
    else closeModal('obb-contact-detail');
  },
  jmCdNavigate(address) {
    const q = encodeURIComponent(String(address || '').trim());
    if (!q) return;
    openExternalUrl(`https://www.google.com/maps/search/?api=1&query=${q}`, '地图导航');
  },
  jmCdMileage(name) {
    closeModal('obb-contact-detail');
    window.OBB.manual.open('mileage', { purpose: `拜访 ${name}` });
  },
  jmCdNewInvoice(id) {
    closeModal('obb-contact-detail');
    window.OBB.app.jmInvOpenCreateFor(id);
  },
  jmCdOpenInvoice(docId) {
    closeModal('obb-contact-detail');
    window.OBB.app.jmInvOpenDetail(docId);
  },
};
