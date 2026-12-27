// 用途：真实交互式 Web Mercator (EPSG:3857) 客户地图（离线经纬网格基底、并发<=4 OSM 瓦片、水滴图钉+名称胶囊、拖拽缩放/双指捏合、子集筛选、节流地理编码）。

import { openContactDetailModal } from './jm-contact-detail.mjs';
import { openExternalUrl } from './jm-doc-export.mjs';
import { CONTACT_ROLE_LABELS, buildClientMapLinks } from './toolbox.mjs';
import { wb, $, esc, nowIso, toast, explain, modal, closeModal, persist, rpc } from './wb-state.mjs';

export const MAX_MERCATOR_LAT = 85.0511;
export const TILE_MAX_CONCURRENCY = 4;
export const GEOCODE_THROTTLE_MS = 1100;
export const GEOCODE_TIMEOUT_MS = 5000;

const DEFAULT_CENTER = { lat: 43.6532, lng: -79.3832, zoom: 11 };

let mapScope = 'all'; // 'all' | 'inbox'
let scopeContactIds = new Set();
let scopeContactNames = new Set();
let roleFilter = 'all'; // 'all' | 'customer' | 'vendor'
let mapSearch = '';
let selectedPinId = null;
let viewport = { lat: DEFAULT_CENTER.lat, lng: DEFAULT_CENTER.lng, zoom: DEFAULT_CENTER.zoom };
let geocodeBusy = false;
const geocodeAttempted = new Map(); // `${bookId}:${contactId}` -> normalizedAddress
const tileCache = new Map(); // `z/x/y` -> 'loading' | 'ok' | 'err'

/** Strict coordinate validation: excludes non-finite, Null Island (0,0), and |lat| > 85.0511. */
export function isValidMapCoord(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false;
  if (Math.abs(la) > MAX_MERCATOR_LAT || Math.abs(ln) > 180) return false;
  if (la === 0 && ln === 0) return false;
  return true;
}

export function filterPlottablePins(pins) {
  return (pins || []).filter((p) => p && p.status === 'ok' && isValidMapCoord(p.lat, p.lng));
}

export function projectMercator(lat, lng, zoom) {
  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, Number(lat)));
  const worldSize = 256 * Math.pow(2, zoom);
  const x = ((Number(lng) + 180) / 360) * worldSize;
  const sin = Math.sin((clampedLat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * worldSize;
  return { x, y };
}

export function unprojectMercator(px, py, zoom) {
  const worldSize = 256 * Math.pow(2, zoom);
  const lng = (px / worldSize) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * py) / worldSize;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return {
    lat: Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat)),
    lng: Math.max(-180, Math.min(180, lng)),
  };
}

export function computeFitBounds(pins, width = 640, height = 360) {
  const valid = filterPlottablePins(pins);
  if (!valid.length) return { ...DEFAULT_CENTER };
  if (valid.length === 1) return { lat: Number(valid[0].lat), lng: Number(valid[0].lng), zoom: 13 };
  let minLat = valid[0].lat, maxLat = valid[0].lat, minLng = valid[0].lng, maxLng = valid[0].lng;
  for (const p of valid) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;
  const padW = Math.max(120, width - 96);
  const padH = Math.max(120, height - 96);
  for (let z = 16; z >= 2; z -= 1) {
    const nw = projectMercator(maxLat, minLng, z);
    const se = projectMercator(minLat, maxLng, z);
    if (Math.abs(se.x - nw.x) <= padW && Math.abs(se.y - nw.y) <= padH) {
      return { lat: centerLat, lng: centerLng, zoom: z };
    }
  }
  return { lat: centerLat, lng: centerLng, zoom: 2 };
}

/** Bounded concurrency tile loader queue (<= 4 active requests). */
export function createTileQueue(maxConcurrency = TILE_MAX_CONCURRENCY) {
  let active = 0;
  const pending = [];
  let maxObserved = 0;
  function pump() {
    while (active < maxConcurrency && pending.length > 0) {
      const job = pending.shift();
      active += 1;
      if (active > maxObserved) maxObserved = active;
      Promise.resolve()
        .then(() => job.run())
        .catch(() => {})
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  }
  return {
    enqueue(run) { pending.push({ run }); pump(); },
    clear() { pending.length = 0; },
    stats: () => ({ active, queued: pending.length, maxObserved }),
  };
}

const tileQueue = createTileQueue(TILE_MAX_CONCURRENCY);

function getPinsForCurrentView() {
  let data;
  try { data = rpc('map.contactPins', { bookId: wb.book }); }
  catch (e) { toast(explain(e), 'error'); return null; }
  let pins = data.pins || [];
  if (mapScope === 'inbox') {
    pins = pins.filter((p) => scopeContactIds.has(p.id) || scopeContactNames.has(String(p.name || '').trim().toLowerCase()));
  } else if (roleFilter === 'customer') {
    pins = pins.filter((p) => p.role === 'customer' || !p.role);
  } else if (roleFilter === 'vendor') {
    pins = pins.filter((p) => p.role === 'vendor' || p.role === 'contractor');
  }
  if (mapSearch) {
    pins = pins.filter((p) => `${p.name} ${p.address}`.toLowerCase().includes(mapSearch));
  }
  const plottable = filterPlottablePins(pins);
  const plottableIds = new Set(plottable.map((p) => p.id));
  const unlocated = pins.filter((p) => !plottableIds.has(p.id));
  return { allPins: data.pins || [], pins, plottable, unlocated, totalWithAddress: data.totalWithAddress || 0 };
}

function buildGraticuleSvg(w, h, centerPx, zoom) {
  const step = 80;
  const offsetX = ((w / 2 - centerPx.x) % step + step) % step;
  const offsetY = ((h / 2 - centerPx.y) % step + step) % step;
  const lines = [];
  for (let x = offsetX; x < w; x += step) {
    lines.push(`<line x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${h}" class="jm-map-grid-line"/>`);
  }
  for (let y = offsetY; y < h; y += step) {
    lines.push(`<line x1="0" y1="${y.toFixed(1)}" x2="${w}" y2="${y.toFixed(1)}" class="jm-map-grid-line"/>`);
  }
  return `<svg class="jm-map-graticule" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">${lines.join('')}</svg>`;
}

function mountTiles(layerEl, w, h, centerPx, zoom) {
  if (!layerEl) return;
  tileQueue.clear();
  layerEl.innerHTML = '';
  const online = typeof navigator === 'undefined' || navigator.onLine !== false;
  if (!online || typeof document === 'undefined') return;
  const z = Math.max(2, Math.min(18, Math.round(zoom)));
  const maxTile = Math.pow(2, z);
  const leftWorld = centerPx.x - w / 2;
  const topWorld = centerPx.y - h / 2;
  const minTx = Math.floor(leftWorld / 256);
  const maxTx = Math.floor((leftWorld + w) / 256);
  const minTy = Math.max(0, Math.floor(topWorld / 256));
  const maxTy = Math.min(maxTile - 1, Math.floor((topWorld + h) / 256));

  for (let ty = minTy; ty <= maxTy; ty += 1) {
    for (let tx = minTx; tx <= maxTx; tx += 1) {
      const normX = ((tx % maxTile) + maxTile) % maxTile;
      const key = `${z}/${normX}/${ty}`;
      if (tileCache.get(key) === 'err') continue;
      const left = Math.round(tx * 256 - leftWorld);
      const top = Math.round(ty * 256 - topWorld);
      const url = `https://tile.openstreetmap.org/${z}/${normX}/${ty}.png`;
      tileQueue.enqueue(() => new Promise((resolve) => {
        if (!layerEl.isConnected || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
          resolve(); return;
        }
        const img = document.createElement('img');
        img.className = 'jm-map-tile';
        img.alt = '';
        img.decoding = 'async';
        img.draggable = false;
        img.style.left = `${left}px`;
        img.style.top = `${top}px`;
        img.onload = () => {
          tileCache.set(key, 'ok');
          img.classList.add('is-ready');
          resolve();
        };
        img.onerror = () => {
          tileCache.set(key, 'err');
          img.remove();
          resolve();
        };
        layerEl.appendChild(img);
        img.src = url;
      }));
    }
  }
}

function renderViewportContents() {
  const stage = $('jm-map-stage');
  if (!stage) return;
  const st = getPinsForCurrentView();
  if (!st) return;
  const w = Math.max(320, stage.clientWidth || 640);
  const h = Math.max(300, stage.clientHeight || 380);
  const z = Math.max(2, Math.min(18, Math.round(viewport.zoom)));
  const centerPx = projectMercator(viewport.lat, viewport.lng, z);

  const gridEl = $('jm-map-grid');
  if (gridEl) gridEl.innerHTML = buildGraticuleSvg(w, h, centerPx, z);

  const tilesEl = $('jm-map-tiles');
  mountTiles(tilesEl, w, h, centerPx, z);

  const pinsEl = $('jm-map-pins');
  if (pinsEl) {
    pinsEl.innerHTML = st.plottable.map((pin) => {
      const p = projectMercator(pin.lat, pin.lng, z);
      const x = w / 2 + (p.x - centerPx.x);
      const y = h / 2 + (p.y - centerPx.y);
      if (x < -80 || x > w + 80 || y < -60 || y > h + 60) return '';
      const isVendor = pin.role === 'vendor' || pin.role === 'contractor';
      const active = selectedPinId === pin.id;
      return `
        <button type="button" class="jm-map-pin ${isVendor ? 'is-vendor' : 'is-customer'} ${active ? 'is-selected' : ''}"
          style="left:${x.toFixed(1)}px;top:${y.toFixed(1)}px;"
          onclick="event.stopPropagation(); window.OBB.app.jmMapSelectPin('${esc(pin.id)}')"
          title="${esc(pin.name)} · ${esc(pin.address)}">
          <span class="jm-map-pill">${esc(pin.name)}</span>
          <span class="jm-map-drop" aria-hidden="true"></span>
        </button>`;
    }).join('');
  }
}

function bindStageInteractions() {
  const stage = $('jm-map-stage');
  if (!stage || stage.dataset.bound === '1') return;
  stage.dataset.bound = '1';
  const pointers = new Map();
  let dragOrigin = null;
  let pinchDist = 0;

  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    stage.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      const centerPx = projectMercator(viewport.lat, viewport.lng, viewport.zoom);
      dragOrigin = { x: e.clientX, y: e.clientY, px: centerPx.x, py: centerPx.y };
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      dragOrigin = null;
    }
  });

  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1 && dragOrigin) {
      const dx = e.clientX - dragOrigin.x;
      const dy = e.clientY - dragOrigin.y;
      const next = unprojectMercator(dragOrigin.px - dx, dragOrigin.py - dy, viewport.zoom);
      viewport.lat = next.lat;
      viewport.lng = next.lng;
      renderViewportContents();
    } else if (pointers.size === 2 && pinchDist > 0) {
      const [a, b] = [...pointers.values()];
      const nextDist = Math.hypot(a.x - b.x, a.y - b.y);
      if (Math.abs(nextDist - pinchDist) > 28) {
        viewport.zoom = Math.max(2, Math.min(18, viewport.zoom + (nextDist > pinchDist ? 1 : -1)));
        pinchDist = nextDist;
        renderViewportContents();
      }
    }
  });

  const endPtr = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchDist = 0;
    if (pointers.size === 0) dragOrigin = null;
  };
  stage.addEventListener('pointerup', endPtr);
  stage.addEventListener('pointercancel', endPtr);
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 1 : -1;
    viewport.zoom = Math.max(2, Math.min(18, viewport.zoom + delta));
    renderViewportContents();
  }, { passive: false });
}

function renderPopupCard(pin) {
  if (!pin) return '';
  const links = buildClientMapLinks(pin);
  const roleLabel = CONTACT_ROLE_LABELS[pin.role] || pin.role || '客户';
  const purpose = `拜访${roleLabel} ${pin.name}`;
  return `
    <div class="jm-map-popup">
      <div class="jm-map-popup-head">
        <div>
          <strong>${esc(pin.name)}</strong>
          <span class="pill pill-subtle">${esc(roleLabel)}</span>
        </div>
        <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.jmMapSelectPin('')">✕</button>
      </div>
      <div class="jm-map-popup-addr">${esc(pin.address || '未填写地址')}</div>
      <div class="jm-map-popup-actions">
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmMapOpenNav(${esc(JSON.stringify(links.googleMapsUrl))})">Google 导航</button>
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmMapOpenNav(${esc(JSON.stringify(links.appleMapsUrl))})">Apple 地图</button>
        <button type="button" class="btn btn-primary btn-xs" onclick="window.OBB.app.mileageForClient(${esc(JSON.stringify(purpose))})">顺手记里程</button>
        <button type="button" class="btn btn-ghost btn-xs" onclick="window.OBB.app.jmMapEditContact('${esc(pin.id)}')">查看/改地址</button>
      </div>
    </div>`;
}

function renderModal(refit = false) {
  const st = getPinsForCurrentView();
  if (!st) return;
  if (refit) viewport = computeFitBounds(st.plottable, 680, 380);
  const selectedPin = selectedPinId ? st.pins.find((p) => p.id === selectedPinId) || null : null;
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;

  modal('obb-clients-map', `
    <div class="mf-head">
      <div>
        <div style="font-weight:700;font-size:var(--fs-lg);">客户地图</div>
        <div style="font-size:var(--fs-xs);color:var(--text-secondary);">已钉 ${st.plottable.length} 个，无法定位 ${st.unlocated.length} 个${offline ? ' · 当前离线（显示经纬网格）' : ''}</div>
      </div>
      <div style="display:flex;gap:6px;align-items:center;">
        ${st.unlocated.length > 0 && !offline ? `<button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.geocodeMissingClientPins()">${geocodeBusy ? '定位中…' : '自动定位坐标'}</button>` : ''}
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.closeModal('obb-clients-map')">关闭</button>
      </div>
    </div>

    <div class="jm-map-bar">
      ${mapScope === 'inbox' ? `
        <div style="display:flex;align-items:center;gap:var(--space-2);">
          <span class="pill pill-income">发票勾选子集 (${st.pins.length})</span>
          <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmMapClearScope()">清除子集筛选</button>
        </div>` : `
        <div class="jm-chip-strip" role="group" aria-label="联系人身份筛选">
          ${[['customer', '客户'], ['vendor', '供应商'], ['all', '全部']].map(([id, lbl]) =>
            `<button type="button" class="jm-chip ${roleFilter === id ? 'active' : ''}" onclick="window.OBB.app.jmMapSetRole('${id}')">${lbl}</button>`).join('')}
        </div>`}
      <input id="clients-map-search" class="jm-cat-search" value="${esc(mapSearch)}" placeholder="搜名称或地址…" oninput="window.OBB.app.filterClientsMap(this.value)">
    </div>

    <div class="jm-map-viewport" id="jm-map-stage">
      <div class="jm-map-layer" id="jm-map-grid"></div>
      <div class="jm-map-layer" id="jm-map-tiles"></div>
      <div class="jm-map-layer jm-map-pins-layer" id="jm-map-pins"></div>
      <div class="jm-map-controls">
        <button type="button" class="jm-map-ctrl" aria-label="放大" onclick="window.OBB.app.jmMapZoom(1)">+</button>
        <button type="button" class="jm-map-ctrl" aria-label="缩小" onclick="window.OBB.app.jmMapZoom(-1)">−</button>
        <button type="button" class="jm-map-ctrl is-fit" aria-label="重置视野" onclick="window.OBB.app.jmMapFit()">全览</button>
      </div>
      <button type="button" class="jm-map-attr" onclick="window.OBB.app.jmMapOpenNav('https://www.openstreetmap.org/copyright')">© OpenStreetMap</button>
      ${!st.plottable.length ? '<div class="jm-map-empty-hint">当前筛选下还没有可钉坐标，可点下方地址卡编辑或联网定位</div>' : ''}
    </div>

    ${renderPopupCard(selectedPin)}

    ${st.unlocated.length ? `
      <details class="jm-map-unlocated" ${st.plottable.length === 0 ? 'open' : ''}>
        <summary>无法定位 / 待补全地址 (${st.unlocated.length})</summary>
        <div class="jm-list-stack" style="margin-top:6px;">
          ${st.unlocated.map((pin) => `
            <div class="tx-item-row">
              <div style="flex:1;min-width:0;">
                <div style="font-weight:600;">${esc(pin.name)} <span class="pill pill-subtle">${esc(CONTACT_ROLE_LABELS[pin.role] || '联系人')}</span></div>
                <div style="font-size:var(--fs-xs);color:var(--text-secondary);">${esc(pin.address || '无地址')}</div>
              </div>
              <div style="display:flex;gap:6px;">
                <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.jmMapEditContact('${esc(pin.id)}')">改地址</button>
              </div>
            </div>`).join('')}
        </div>
      </details>` : ''}
  `, '920px');

  bindStageInteractions();
  renderViewportContents();

  if (st.unlocated.some((p) => p.status === 'miss') && !offline && !geocodeBusy) {
    geocodeMissingClientPins();
  }
}

export async function geocodeMissingClientPins(opts = {}) {
  const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch : null);
  const sleepFn = opts.sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const online = opts.online !== undefined ? opts.online : (typeof navigator === 'undefined' || navigator.onLine !== false);
  if (geocodeBusy || !fetchFn || !online) return { resolved: 0, skipped: true };
  let data;
  try { data = rpc('map.contactPins', { bookId: wb.book }); } catch { return { resolved: 0, skipped: true }; }
  const misses = (data.pins || []).filter((p) => {
    if (p.status !== 'miss' || !String(p.address || '').trim()) return false;
    const key = `${wb.book}:${p.id}`;
    const normAddr = String(p.address).trim().toLowerCase();
    return geocodeAttempted.get(key) !== normAddr;
  });
  if (!misses.length) return { resolved: 0, skipped: false };

  geocodeBusy = true;
  const region = wb.manifest?.book?.region || '';
  const country = wb.manifest?.book?.country || 'CA';
  let resolved = 0;
  try {
    for (let i = 0; i < Math.min(misses.length, 15); i += 1) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
      const pin = misses[i];
      const normAddr = String(pin.address || '').trim().toLowerCase();
      geocodeAttempted.set(`${wb.book}:${pin.id}`, normAddr);
      const cleanAddr = String(pin.address || '').replace(/thank you\.?/ig, '').replace(/\n+/g, ', ').trim();
      const q = [cleanAddr, region, country === 'CA' ? 'Canada' : country === 'US' ? 'USA' : country]
        .filter((part) => part && !cleanAddr.toLowerCase().includes(part.toLowerCase()))
        .join(', ');
      let ac = null;
      let timer = null;
      try {
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(GEOCODE_TIMEOUT_MS)
          : (() => { ac = new AbortController(); timer = setTimeout(() => ac.abort(), GEOCODE_TIMEOUT_MS); return ac.signal; })();
        const res = await fetchFn(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`, {
          headers: { Accept: 'application/json' },
          signal,
        });
        if (res && res.ok) {
          const hits = await res.json();
          const hit = Array.isArray(hits) ? hits[0] : null;
          const lat = hit ? Number(hit.lat) : NaN;
          const lng = hit ? Number(hit.lon) : NaN;
          const valid = isValidMapCoord(lat, lng);
          rpc('map.saveGeocode', {
            bookId: wb.book,
            now: nowIso(),
            pins: [{ contactId: pin.id, address: pin.address, lat: valid ? lat : null, lng: valid ? lng : null }],
          });
          if (valid) resolved += 1;
        }
      } catch { /* offline / timeout / rate limit */ }
      finally { if (timer) clearTimeout(timer); }
      if (i + 1 < Math.min(misses.length, 15)) await sleepFn(GEOCODE_THROTTLE_MS);
    }
    if (resolved > 0) {
      persist();
      if ($('obb-clients-map')?.classList.contains('active')) renderModal(true);
    }
    return { resolved, skipped: false };
  } finally {
    geocodeBusy = false;
  }
}

export function openClientsMapModal(arg = {}) {
  selectedPinId = null;
  if (typeof arg === 'string') {
    mapScope = 'all';
    scopeContactIds = new Set();
    scopeContactNames = new Set();
    roleFilter = (arg === 'customer' || arg === 'vendor') ? arg : 'all';
  } else if (arg && typeof arg === 'object') {
    mapScope = arg.scope === 'inbox' ? 'inbox' : 'all';
    scopeContactIds = new Set(arg.contactIds || []);
    scopeContactNames = new Set((arg.contactNames || []).map((n) => String(n).trim().toLowerCase()).filter(Boolean));
    if (arg.role) roleFilter = arg.role;
  }
  renderModal(true);
}

export function setClientsMapFilter(filter) {
  roleFilter = (filter === 'customer' || filter === 'vendor') ? filter : 'all';
  renderModal(true);
}

export function filterClientsMap(raw) {
  mapSearch = String(raw ?? '').trim().toLowerCase();
  renderModal(false);
  const inp = $('clients-map-search');
  if (inp) { inp.focus(); inp.setSelectionRange?.(inp.value.length, inp.value.length); }
}

export function mileageForClient(purpose) {
  closeModal('obb-clients-map');
  window.OBB.manual.open('mileage', { purpose });
}

export const jmMapActions = {
  openClientsMapModal,
  setClientsMapFilter,
  filterClientsMap,
  geocodeMissingClientPins,
  mileageForClient,
  jmMapSetRole(role) { roleFilter = role; mapScope = 'all'; selectedPinId = null; renderModal(true); },
  jmMapClearScope() { mapScope = 'all'; scopeContactIds = new Set(); scopeContactNames = new Set(); selectedPinId = null; renderModal(true); },
  jmMapZoom(delta) { viewport.zoom = Math.max(2, Math.min(18, viewport.zoom + Number(delta || 0))); renderViewportContents(); },
  jmMapFit() {
    const st = getPinsForCurrentView();
    if (st) { viewport = computeFitBounds(st.plottable, 680, 380); renderViewportContents(); }
  },
  jmMapSelectPin(id) { selectedPinId = id || null; renderModal(false); },
  jmMapOpenNav(url) { openExternalUrl(url, '地图导航'); },
  jmMapEditContact(id) {
    openContactDetailModal(id, { edit: true, onSaved: () => { if ($('obb-clients-map')?.classList.contains('active')) renderModal(true); } });
  },
};
