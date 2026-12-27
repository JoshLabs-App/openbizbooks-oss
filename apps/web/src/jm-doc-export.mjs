// 用途：方案 A 外部链接拉起（原生 openExternal + Web 兜底）、应用内只读预览/打印/saveFile 导出（含固定比例 A4 缩放查看器）、税号脱敏与 Google Maps 10 站路线构造。

export const MAX_ROUTE_STOPS = 10;
const A4_PAGE_WIDTH = 794;
const A4_PAGE_HEIGHT = 1123;
const MIN_A4_ZOOM = 0.28;
const MAX_A4_ZOOM = 2.5;

let activePreview = null;
let uiHooks = { modal: null, closeModal: null, toast: null };
let a4State = {
  isA4: false,
  mode: 'fit-width', // 'fit-width' | 'fit-page' | 'custom'
  zoom: 1,
  docHeight: A4_PAGE_HEIGHT,
};
let a4Observer = null;

const ICON_MINUS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/></svg>';
const ICON_PLUS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
const ICON_PRINT = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>';
const ICON_SHARE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>';
const ICON_CLOSE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';

export function setDocExportUi(hooks = {}) {
  uiHooks = { ...uiHooks, ...hooks };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

const byId = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

function clampZoom(z) {
  return Math.min(MAX_A4_ZOOM, Math.max(MIN_A4_ZOOM, Math.round(z * 1000) / 1000));
}

function addEmbedClassToHtml(html) {
  const src = String(html ?? '');
  if (!src) return '';
  if (/<body\b[^>]*class="/i.test(src)) {
    return src.replace(/<body([^>]*?)class="([^"]*)"/i, (m, pre, cls) => (
      /\bis-embed\b/.test(cls) ? m : `<body${pre}class="${cls} is-embed"`
    ));
  }
  return src.replace(/<body\b/i, '<body class="is-embed"');
}

function getNativeBridge() {
  if (typeof window === 'undefined') return null;
  if (typeof window.OBB?.native?.post === 'function') return { post: (m) => window.OBB.native.post(m) };
  if (window.webkit?.messageHandlers?.obb) {
    return { post: (m) => window.webkit.messageHandlers.obb.postMessage(m) };
  }
  if (window.ObbAndroid) {
    return { post: (m) => window.ObbAndroid.postMessage(JSON.stringify(m)) };
  }
  return null;
}

function showToast(msg, kind = 'info') {
  if (typeof uiHooks.toast === 'function') uiHooks.toast(msg, kind);
}

function showModal(id, html, width = '480px') {
  if (typeof uiHooks.modal === 'function') { uiHooks.modal(id, html, width); return; }
  if (typeof document === 'undefined') return;
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.className = 'modal-overlay';
    document.body.appendChild(el);
  }
  el.innerHTML = `<div class="modal-window" style="max-width:${width}">${html}</div>`;
  el.classList.add('active', 'open');
  el.style.display = 'flex';
}

function computePresetZoom(mode) {
  const vp = byId('jm-a4-viewport');
  const vpW = Math.max(240, (vp?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 390)) - 24);
  const vpH = Math.max(260, (vp?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight - 130 : 620)) - 24);
  if (mode === 'fit-page') {
    return clampZoom(Math.min(vpW / A4_PAGE_WIDTH, vpH / A4_PAGE_HEIGHT));
  }
  if (mode === '100') return 1;
  return clampZoom(Math.min(1.35, vpW / A4_PAGE_WIDTH));
}

function applyA4Transform() {
  if (!a4State.isA4 || typeof document === 'undefined') return;
  const sizer = byId('jm-a4-canvas-sizer');
  const stage = byId('jm-a4-stage');
  const frame = byId('jm-doc-preview-frame');
  const label = byId('jm-a4-zoom-label');
  const z = a4State.zoom;
  const docH = Math.max(A4_PAGE_HEIGHT, a4State.docHeight || A4_PAGE_HEIGHT);
  const scaledW = Math.round(A4_PAGE_WIDTH * z);
  const scaledH = Math.round(docH * z);
  if (sizer) {
    sizer.style.width = `${scaledW}px`;
    sizer.style.height = `${scaledH}px`;
  }
  if (stage) {
    stage.style.width = `${scaledW}px`;
    stage.style.height = `${scaledH}px`;
  }
  if (frame) {
    frame.style.width = `${A4_PAGE_WIDTH}px`;
    frame.style.height = `${docH}px`;
    frame.style.transform = `scale(${z})`;
  }
  if (label) label.textContent = `${Math.round(z * 100)}%`;
  const bar = byId('jm-a4-zoombar');
  if (bar) {
    for (const btn of bar.querySelectorAll?.('[data-zoom-mode]') || []) {
      const m = btn.getAttribute('data-zoom-mode');
      const is100 = m === '100' && a4State.mode === 'custom' && Math.abs(z - 1) < 0.015;
      btn.classList.toggle('active', m === a4State.mode || is100);
    }
  }
}

function syncA4FrameHeight(frame) {
  if (!frame) return;
  frame.addEventListener?.('load', () => {
    try {
      const docEl = frame.contentDocument?.documentElement;
      const bodyEl = frame.contentDocument?.body;
      const h = Math.max(A4_PAGE_HEIGHT, Number(docEl?.scrollHeight || 0), Number(bodyEl?.scrollHeight || 0));
      if (Number.isFinite(h) && h > 0) {
        a4State.docHeight = h;
        if (a4State.mode === 'fit-width' || a4State.mode === 'fit-page') {
          a4State.zoom = computePresetZoom(a4State.mode);
        }
        applyA4Transform();
      }
    } catch { /* ignore */ }
  }, { once: true });
}

function bindA4ViewerInteractions() {
  if (a4Observer) {
    try { a4Observer.disconnect(); } catch { /* ignore */ }
    a4Observer = null;
  }
  if (typeof document === 'undefined') return;
  const vp = byId('jm-a4-viewport');
  const frame = byId('jm-doc-preview-frame');
  if (!vp || !frame) return;

  syncA4FrameHeight(frame);

  if (typeof ResizeObserver === 'function') {
    a4Observer = new ResizeObserver(() => {
      if (!byId('obb-doc-preview')?.classList?.contains('active')) {
        try { a4Observer?.disconnect(); } catch { /* ignore */ }
        a4Observer = null;
        return;
      }
      if (a4State.mode === 'fit-width' || a4State.mode === 'fit-page') {
        a4State.zoom = computePresetZoom(a4State.mode);
        applyA4Transform();
      }
    });
    a4Observer.observe(vp);
  }

  let pinch = null;
  const touchDist = (t0, t1) => Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
  vp.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      const d = touchDist(e.touches[0], e.touches[1]);
      if (d > 10) {
        const rect = vp.getBoundingClientRect();
        const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
        const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - rect.top;
        pinch = { d0: d, z0: a4State.zoom, cx, cy, sx: vp.scrollLeft, sy: vp.scrollTop };
      }
    }
  }, { passive: true });
  vp.addEventListener('touchmove', (e) => {
    if (pinch && e.touches.length === 2) {
      const d = touchDist(e.touches[0], e.touches[1]);
      if (d <= 0) return;
      e.preventDefault();
      const nextZ = clampZoom(pinch.z0 * (d / pinch.d0));
      const ratio = nextZ / pinch.z0;
      a4State.mode = 'custom';
      a4State.zoom = nextZ;
      applyA4Transform();
      vp.scrollLeft = Math.max(0, (pinch.sx + pinch.cx) * ratio - pinch.cx);
      vp.scrollTop = Math.max(0, (pinch.sy + pinch.cy) * ratio - pinch.cy);
    }
  }, { passive: false });
  vp.addEventListener('touchend', (e) => {
    if (e.touches.length < 2) pinch = null;
  }, { passive: true });

  vp.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    a4State.mode = 'custom';
    a4State.zoom = clampZoom(a4State.zoom * factor);
    applyA4Transform();
  }, { passive: false });

  vp.addEventListener('dblclick', () => {
    const fitZ = computePresetZoom('fit-width');
    if (a4State.mode === 'fit-width' || a4State.zoom <= fitZ + 0.08) {
      a4State.mode = 'custom';
      a4State.zoom = clampZoom(Math.max(1, fitZ * 1.9));
    } else {
      a4State.mode = 'fit-width';
      a4State.zoom = fitZ;
    }
    applyA4Transform();
  });
}

/** Masks SIN / SSN / tax registration numbers, keeping only the last 3 digits. */
export function maskTaxId(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^\*+[-*]*\d{3,4}$/.test(s)) return s;
  const digits = s.replace(/\D/g, '');
  if (digits.length >= 4) {
    const tail = digits.slice(-3);
    return `***-***-${tail}`;
  }
  if (s.length <= 3) return '***';
  return `***${s.slice(-3)}`;
}

function uint8ToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** Opens an external URL via native host bridge (`openExternal`) or Web `window.open` fallback. */
export function openExternalUrl(url, { label = '外部链接' } = {}) {
  const clean = String(url ?? '').trim();
  if (!clean) {
    showToast(`没有可打开的${esc(label)}。`, 'error');
    return false;
  }
  const bridge = getNativeBridge();
  if (bridge) {
    try {
      bridge.post({ type: 'openExternal', url: clean });
      return true;
    } catch { /* fall through to web fallback */ }
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    const w = window.open(clean, '_blank', 'noopener');
    if (w) return true;
  }
  showCopyableLinkFallback(clean, label);
  return false;
}

function showCopyableLinkFallback(url, label) {
  showModal('obb-ext-link', `
    <div class="mf-head">
      <div style="font-weight:700;font-size:16px;">${esc(label)}</div>
      <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.closeModal('obb-ext-link')">关闭</button>
    </div>
    <p class="mf-hint" style="margin:0 0 8px;">浏览器拦截了新窗口弹出，你可以直接点击打开或复制链接。</p>
    <input id="jm-ext-url-inp" class="mf-input" readonly value="${esc(url)}">
    <div class="mf-actions" style="margin-top:10px;">
      <a class="btn btn-secondary btn-sm" href="${esc(url)}" target="_blank" rel="noopener">直接打开</a>
      <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.jmCopyExternalLink()">复制链接</button>
    </div>
  `, '480px');
}

export function jmCopyExternalLink() {
  const val = byId('jm-ext-url-inp')?.value || '';
  if (!val) return;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(val).then(
      () => showToast('链接已复制 ✓', 'ok'),
      () => showToast('请手动全选复制上方链接。', 'info'),
    );
  } else {
    showToast('请手动全选复制上方链接。', 'info');
  }
}

/** Deduplicates ordered stops and builds a Google Maps multi-stop route URL (capped at 10 stops). */
export function buildGoogleMapsRouteUrl(rawStops, { regionHint = '' } = {}) {
  const seen = new Set();
  const deduped = [];
  for (const item of rawStops || []) {
    const addr = String(typeof item === 'string' ? item : (item?.address || '')).trim();
    if (!addr) continue;
    const key = addr.toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(addr);
  }
  const truncatedCount = Math.max(0, deduped.length - MAX_ROUTE_STOPS);
  const usedStops = deduped.slice(0, MAX_ROUTE_STOPS);
  if (!usedStops.length) return { url: '', usedStops: [], truncatedCount: 0 };

  const qualify = (addr) => {
    const clean = addr.replace(/\n+/g, ', ').trim();
    if (!regionHint || clean.toLowerCase().includes(regionHint.toLowerCase())) return clean;
    return `${clean}, ${regionHint}`;
  };
  const qs = usedStops.map(qualify);
  if (qs.length === 1) {
    return {
      url: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(qs[0])}&travelmode=driving`,
      usedStops,
      truncatedCount,
    };
  }
  const dest = qs[qs.length - 1];
  const waypoints = qs.slice(0, -1).join('|');
  const url = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&waypoints=${encodeURIComponent(waypoints)}&travelmode=driving`;
  return { url, usedStops, truncatedCount };
}

/** Opens an in-app read-only document preview modal (with fixed-scale A4 zoom viewer when pageFormat is A4). */
export function openDocPreviewModal({
  title = '单据预览',
  html = '',
  filename = 'document.html',
  mimeType = 'text/html;charset=utf-8',
  isDraft = false,
  pageFormat = '',
  locales = null,
  templates = null,
} = {}) {
  const isA4 = pageFormat === 'a4' || (pageFormat !== 'flow' && /data-page-format="A4"|class="sheet"/i.test(html));
  const locOpts = Array.isArray(locales?.options) ? locales.options : [];
  const normLocales = locOpts.length ? {
    value: locales.value || locOpts[0].value,
    label: locales.label || '语言',
    options: locOpts,
    onChange: locales.onChange,
  } : null;
  const tplOpts = Array.isArray(templates?.options) ? templates.options : [];
  const normTemplates = tplOpts.length ? {
    value: templates.value || tplOpts[0].value,
    label: templates.label || '模板',
    options: tplOpts,
    onChange: templates.onChange,
  } : null;
  activePreview = { title, html, filename, mimeType, isDraft, isA4, locales: normLocales, templates: normTemplates };
  a4State = { isA4, mode: 'fit-width', zoom: 1, docHeight: A4_PAGE_HEIGHT };
  const hasNative = Boolean(getNativeBridge());
  const templateSegHtml = normTemplates ? `
    <div id="jm-a4-tpl-seg" class="jm-a4-lang-seg" role="group" aria-label="${esc(normTemplates.label)}">
      ${normTemplates.options.map((opt) => {
        const on = opt.value === normTemplates.value;
        return `<button type="button" class="jm-a4-lang-btn${on ? ' active' : ''}" data-doc-template="${esc(opt.value)}" aria-pressed="${on ? 'true' : 'false'}" onclick="window.OBB.app.jmDocPreviewSetTemplate('${esc(opt.value)}')">${esc(opt.label)}</button>`;
      }).join('')}
    </div>` : '';
  const localeSegHtml = normLocales ? `
    <div id="jm-a4-lang-seg" class="jm-a4-lang-seg" role="group" aria-label="${esc(normLocales.label)}">
      ${normLocales.options.map((opt) => {
        const on = opt.value === normLocales.value;
        return `<button type="button" class="jm-a4-lang-btn${on ? ' active' : ''}" data-doc-locale="${esc(opt.value)}" aria-pressed="${on ? 'true' : 'false'}" onclick="window.OBB.app.jmDocPreviewSetLocale('${esc(opt.value)}')">${esc(opt.label)}</button>`;
      }).join('')}
    </div>` : '';
  const segGroupHtml = (templateSegHtml || localeSegHtml)
    ? `<div class="jm-a4-seg-group">${templateSegHtml}${localeSegHtml}</div>`
    : '';

  if (isA4) {
    const embedHtml = addEmbedClassToHtml(html);
    showModal('obb-doc-preview', `
      <div class="jm-a4-topbar">
        <div class="jm-a4-title-wrap">
          <span class="jm-a4-title">${esc(title)}</span>
          ${isDraft ? '<span class="pill pill-locked">DRAFT 草稿</span>' : ''}
        </div>
        ${segGroupHtml}
        <div class="jm-a4-head-acts">
          <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmDocPreviewPrint()">${ICON_PRINT}<span>打印</span></button>
          <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.jmDocPreviewSave()">${ICON_SHARE}<span>${hasNative ? '分享' : '下载'}</span></button>
          <button type="button" class="btn btn-ghost btn-xs jm-a4-close-btn" aria-label="关闭" onclick="window.OBB.app.closeModal('obb-doc-preview')">${ICON_CLOSE}</button>
        </div>
      </div>
      <div id="jm-a4-viewport" class="jm-a4-viewport">
        <div id="jm-a4-canvas-sizer" class="jm-a4-canvas-sizer">
          <div id="jm-a4-stage" class="jm-a4-stage">
            <iframe id="jm-doc-preview-frame" class="jm-doc-preview-frame" title="${esc(title)}"
              sandbox="allow-same-origin allow-modals allow-scripts" srcdoc="${esc(embedHtml)}"></iframe>
          </div>
        </div>
      </div>
      <div id="jm-a4-zoombar" class="jm-a4-zoombar">
        <button type="button" class="jm-a4-zbtn" aria-label="缩小" onclick="window.OBB.app.jmDocPreviewZoom('out')">${ICON_MINUS}</button>
        <button type="button" id="jm-a4-zoom-label" class="jm-a4-zpct" title="点击重置为适应页宽" onclick="window.OBB.app.jmDocPreviewZoom('fit-width')">100%</button>
        <button type="button" class="jm-a4-zbtn" aria-label="放大" onclick="window.OBB.app.jmDocPreviewZoom('in')">${ICON_PLUS}</button>
        <span class="jm-a4-zsep" aria-hidden="true"></span>
        <button type="button" class="jm-a4-zpill active" data-zoom-mode="fit-width" onclick="window.OBB.app.jmDocPreviewZoom('fit-width')">适应页宽</button>
        <button type="button" class="jm-a4-zpill" data-zoom-mode="fit-page" onclick="window.OBB.app.jmDocPreviewZoom('fit-page')">整页</button>
        <button type="button" class="jm-a4-zpill" data-zoom-mode="100" onclick="window.OBB.app.jmDocPreviewZoom('100')">100%</button>
      </div>
    `, '1080px');
    const overlay = byId('obb-doc-preview');
    overlay?.classList?.add('is-a4-viewer');
    a4State.zoom = computePresetZoom('fit-width');
    applyA4Transform();
    bindA4ViewerInteractions();
    return activePreview;
  }

  byId('obb-doc-preview')?.classList?.remove('is-a4-viewer');
  showModal('obb-doc-preview', `
    <div class="mf-head">
      <div style="display:flex;align-items:center;gap:8px;min-width:0;">
        <span style="font-weight:700;font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(title)}</span>
        ${isDraft ? '<span class="pill pill-locked">DRAFT 草稿</span>' : ''}
      </div>
      <div style="display:flex;gap:6px;flex-shrink:0;">
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmDocPreviewPrint()">打印</button>
        <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.jmDocPreviewSave()">${hasNative ? '分享 / 保存' : '下载文件'}</button>
        <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.closeModal('obb-doc-preview')">关闭</button>
      </div>
    </div>
    <iframe id="jm-doc-preview-frame" class="jm-doc-preview-frame" title="${esc(title)}"
      sandbox="allow-same-origin allow-modals allow-scripts" srcdoc="${esc(html)}"></iframe>
  `, '900px');
  return activePreview;
}

export function jmDocPreviewSetLocale(nextLocale) {
  if (!activePreview?.locales || !nextLocale || nextLocale === activePreview.locales.value) return activePreview?.locales?.value || '';
  const next = activePreview.locales.onChange?.(nextLocale);
  const nextHtml = typeof next === 'string' ? next : next?.html;
  if (!nextHtml) return activePreview.locales.value;
  activePreview.html = nextHtml;
  if (next && typeof next === 'object') {
    if (next.filename) activePreview.filename = next.filename;
    if (next.title) activePreview.title = next.title;
  }
  activePreview.locales.value = nextLocale;
  const frame = byId('jm-doc-preview-frame');
  if (frame) {
    if (activePreview.isA4) {
      a4State.docHeight = A4_PAGE_HEIGHT;
      syncA4FrameHeight(frame);
      frame.srcdoc = addEmbedClassToHtml(nextHtml);
    } else {
      frame.srcdoc = nextHtml;
    }
  }
  const seg = byId('jm-a4-lang-seg');
  if (seg) {
    for (const btn of seg.querySelectorAll?.('[data-doc-locale]') || []) {
      const on = btn.getAttribute('data-doc-locale') === nextLocale;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  const titleEl = byId('obb-doc-preview')?.querySelector?.('.jm-a4-title');
  if (titleEl && activePreview.title) titleEl.textContent = activePreview.title;
  return nextLocale;
}

export function jmDocPreviewSetTemplate(nextTemplate) {
  if (!activePreview?.templates || !nextTemplate || nextTemplate === activePreview.templates.value) return activePreview?.templates?.value || '';
  const next = activePreview.templates.onChange?.(nextTemplate);
  const nextHtml = typeof next === 'string' ? next : next?.html;
  if (!nextHtml) return activePreview.templates.value;
  activePreview.html = nextHtml;
  if (next && typeof next === 'object') {
    if (next.filename) activePreview.filename = next.filename;
    if (next.title) activePreview.title = next.title;
  }
  activePreview.templates.value = nextTemplate;
  const frame = byId('jm-doc-preview-frame');
  if (frame) {
    if (activePreview.isA4) {
      a4State.docHeight = A4_PAGE_HEIGHT;
      syncA4FrameHeight(frame);
      frame.srcdoc = addEmbedClassToHtml(nextHtml);
    } else {
      frame.srcdoc = nextHtml;
    }
  }
  const seg = byId('jm-a4-tpl-seg');
  if (seg) {
    for (const btn of seg.querySelectorAll?.('[data-doc-template]') || []) {
      const on = btn.getAttribute('data-doc-template') === nextTemplate;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  const titleEl = byId('obb-doc-preview')?.querySelector?.('.jm-a4-title');
  if (titleEl && activePreview.title) titleEl.textContent = activePreview.title;
  return nextTemplate;
}

export function jmDocPreviewZoom(action = 'fit-width') {
  if (!a4State.isA4) return a4State.zoom;
  if (action === 'fit-width' || action === 'fit-page') {
    a4State.mode = action;
    a4State.zoom = computePresetZoom(action);
  } else if (action === '100') {
    a4State.mode = 'custom';
    a4State.zoom = 1;
  } else if (action === 'in') {
    a4State.mode = 'custom';
    a4State.zoom = clampZoom(a4State.zoom + 0.15);
  } else if (action === 'out') {
    a4State.mode = 'custom';
    a4State.zoom = clampZoom(a4State.zoom - 0.15);
  } else if (typeof action === 'number' && Number.isFinite(action)) {
    a4State.mode = 'custom';
    a4State.zoom = clampZoom(action);
  }
  applyA4Transform();
  return a4State.zoom;
}

export function jmDocPreviewPrint() {
  if (!activePreview?.html) return;
  if (!a4State.isA4) {
    const frame = byId('jm-doc-preview-frame');
    try {
      if (frame?.contentWindow?.print) {
        frame.contentWindow.focus?.();
        frame.contentWindow.print();
        return;
      }
    } catch { /* fallback below */ }
  }
  if (typeof document !== 'undefined') {
    const tmp = document.createElement('iframe');
    tmp.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
    document.body.appendChild(tmp);
    try {
      const doc = tmp.contentDocument || tmp.contentWindow?.document;
      if (doc) {
        doc.open();
        doc.write(activePreview.html);
        doc.close();
        tmp.contentWindow?.focus?.();
        tmp.contentWindow?.print?.();
      }
    } catch {
      showToast('当前环境不支持直接打印，请点「下载文件」保存后再打印。', 'info');
    } finally {
      setTimeout(() => tmp.remove(), 1200);
    }
  }
}

export function jmDocPreviewSave() {
  if (!activePreview?.html) return;
  const bytes = new TextEncoder().encode(activePreview.html);
  const name = activePreview.filename || 'document.html';
  const bridge = getNativeBridge();
  if (bridge) {
    bridge.post({ type: 'saveFile', name, base64: uint8ToBase64(bytes) });
    showToast(`已导出「${esc(name)}」`, 'ok');
    return;
  }
  if (typeof document !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = new Blob([bytes], { type: activePreview.mimeType || 'text/html;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    showToast(`已下载「${esc(name)}」`, 'ok');
  }
}

export const jmDocExportActions = {
  jmDocPreviewPrint,
  jmDocPreviewSave,
  jmDocPreviewZoom,
  jmDocPreviewSetLocale,
  jmDocPreviewSetTemplate,
  jmCopyExternalLink,
};
