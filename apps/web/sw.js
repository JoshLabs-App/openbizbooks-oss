// 用途：网页离线优先 Service Worker（预缓存核心 UI、拆分模块与 WASM 内核，确保断网 0ms 秒开）。

const CACHE_NAME = 'obb-core-ui-2d876277';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './app.html',
  './src/adaptive-ui.mjs',
  './src/agent-inbox-ui.mjs',
  './src/ai-answers.mjs',
  './src/ai-chat.mjs',
  './src/ai-wheels-local.mjs',
  './src/ai-wheels-view.mjs',
  './src/ai-wheels.mjs',
  './src/assist-sheet.mjs',
  './src/auto-save-policy.mjs',
  './src/backup-health.mjs',
  './src/backup-restore.mjs',
  './src/backup-rotation.mjs',
  './src/bank-import-core.mjs',
  './src/bank-import.mjs',
  './src/book-settings.mjs',
  './src/breathe-dock.mjs',
  './src/capsule-views.mjs',
  './src/charts.mjs',
  './src/chat-history.mjs',
  './src/chat-timeline.mjs',
  './src/cloud-intent-exec.mjs',
  './src/cloud-sync.mjs',
  './src/colleague-batch.mjs',
  './src/colleague.mjs',
  './src/connect-guide.mjs',
  './src/cpa-handover.mjs',
  './src/cpa-note.mjs',
  './src/delivery-outbox.mjs',
  './src/direct-entry-cards.mjs',
  './src/direct-entry.mjs',
  './src/duplicate-merge.mjs',
  './src/entry-followup.mjs',
  './src/file-inbox-format.mjs',
  './src/file-inbox.mjs',
  './src/gestures.mjs',
  './src/google-drive.mjs',
  './src/haptic.mjs',
  './src/hot-update-backup.mjs',
  './src/i18n-dict-1.mjs',
  './src/i18n-dict-2.mjs',
  './src/i18n-dict-3.mjs',
  './src/i18n-dict-4.mjs',
  './src/i18n-dict-5.mjs',
  './src/i18n-dict-6.mjs',
  './src/i18n-dict-7.mjs',
  './src/i18n-dict-8.mjs',
  './src/i18n.mjs',
  './src/icons.js',
  './src/industry-ui.mjs',
  './src/invoice-send.mjs',
  './src/jm-auto-import.mjs',
  './src/jm-catalog-prefs.mjs',
  './src/jm-contact-detail.mjs',
  './src/jm-contracts-ui.mjs',
  './src/jm-doc-export.mjs',
  './src/jm-entry-wizard.mjs',
  './src/jm-home.mjs',
  './src/jm-invoices-ui.mjs',
  './src/jm-local-import.mjs',
  './src/jm-log-categories.mjs',
  './src/jm-log-overview.mjs',
  './src/jm-map-ui.mjs',
  './src/jm-payroll-helpers.mjs',
  './src/jm-payroll-ui.mjs',
  './src/jm-print-ca-statement.mjs',
  './src/jm-print-docs.mjs',
  './src/jm-print-i18n.mjs',
  './src/jm-tabs.css',
  './src/jm-tax-ui.mjs',
  './src/ledger-detail.mjs',
  './src/ledger-view.mjs',
  './src/login-book-guard.mjs',
  './src/manual-forms.mjs',
  './src/mcp-connection-format.mjs',
  './src/mcp-connections.mjs',
  './src/migration-import-core.mjs',
  './src/migration-import.mjs',
  './src/mobile-ui.mjs',
  './src/muse-shell.css',
  './src/muse-shell.mjs',
  './src/muse-spaces.css',
  './src/onboarding-core.mjs',
  './src/payroll-export-core.mjs',
  './src/probe-control.mjs',
  './src/proposal-edit.mjs',
  './src/proposal-notify.mjs',
  './src/quick-parse-guard.mjs',
  './src/quick-parse.mjs',
  './src/receipt-capture.mjs',
  './src/receipt-image.mjs',
  './src/receipt-merchants.mjs',
  './src/receipt-parse.mjs',
  './src/receipt-queue.mjs',
  './src/receipt-rows.mjs',
  './src/self-evolve-ui.mjs',
  './src/set-aside-notice.mjs',
  './src/settings-prefs.mjs',
  './src/site.css',
  './src/site.js',
  './src/spoken-numbers.mjs',
  './src/sync-bar.mjs',
  './src/system-notify.mjs',
  './src/table-wheel-ui.mjs',
  './src/tax-year-warning.mjs',
  './src/theme-palette.mjs',
  './src/tokens.css',
  './src/toolbox-invoicing-assets.mjs',
  './src/toolbox-modals.mjs',
  './src/toolbox-view.mjs',
  './src/toolbox.mjs',
  './src/trust-policy-ui.mjs',
  './src/trust-policy.mjs',
  './src/ui-ai-cards.mjs',
  './src/ui-ai-owner.mjs',
  './src/ui-base.css',
  './src/ui-empty.mjs',
  './src/ui-feel.mjs',
  './src/ui-redesign.css',
  './src/ui-sheet.mjs',
  './src/voice.mjs',
  './src/wb-state.mjs',
  './src/workbench-views.css',
  './src/workbench.css',
  './src/workbench.mjs',
  './kernel/obb-kernel.mjs',
  './kernel/obb_core.wasm',
  './kernel/capsules.json',
  './manifest.webmanifest',
  './favicon.ico',
  './assets/brand/obb-app-icon.svg',
  './assets/brand/obb-favicon.svg',
  './assets/brand/obb-symbol-color.svg',
  './assets/brand/obb-symbol-dark.svg',
  './assets/brand/obb-lockup-horizontal-light.svg',
  './assets/brand/obb-lockup-horizontal-dark.svg',
  './assets/brand/obb-apple-touch-icon.png',
  './assets/brand/obb-icon-192.png',
  './assets/brand/obb-icon-512.png',
  './assets/brand/obb-maskable-512.png',
  './assets/muse/bibi-idle.webp',
  './assets/muse/bibi-working.webp',
  './assets/muse/bibi-waving.webp',
  './assets/muse/muse-avatar.png',
  './assets/muse/muse-working.png',
  './assets/muse/bibi-waving.png',
  './assets/muse/muse-icon-192.png',
  './assets/muse/muse-icon-512.png',
  './assets/muse/skin-a-idle.webp',
  './assets/muse/skin-a-thumb.png',
  './assets/muse/skin-a-waving.webp',
  './assets/muse/skin-a-working.webp',
  './assets/muse/skin-b-idle.webp',
  './assets/muse/skin-b-thumb.png',
  './assets/muse/skin-b-waving.webp',
  './assets/muse/skin-b-working.webp',
  './assets/muse/skin-d-idle.webp',
  './assets/muse/skin-d-thumb.png',
  './assets/muse/skin-d-waving.webp',
  './assets/muse/skin-d-working.webp',
  './assets/muse/skin-g-idle.webp',
  './assets/muse/skin-g-thumb.png',
  './assets/muse/skin-g-waving.webp',
  './assets/muse/skin-g-working.webp',
  './assets/muse/skin-i-thumb.png',
  './assets/muse/skin-j-idle.webp',
  './assets/muse/skin-j-thumb.png',
  './assets/muse/skin-j-waving.webp',
  './assets/muse/skin-j-working.webp'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE.map((u) => new Request(u, { cache: 'reload' })));
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) return;
  if (reqUrl.pathname.endsWith('/pack-manifest.json') || reqUrl.pathname.endsWith('/sw.js')) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (!response || response.status !== 200 || response.type !== 'basic') {
          return response;
        }
        const toCache = response.clone();
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(event.request, toCache);
        });
        return response;
      }).catch(() => {
        return caches.match('./app.html');
      });
    })
  );
});

// P0-4 Web Push：外部 AI 提卡 → 系统通知，点开深链直达确认卡（浏览器/PWA；原生壳不走这里）。
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  const title = data.title || 'OpenBizBooks 待确认';
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || '有卡在等你确认，点开查看。',
    tag: 'obb-confirm',
    data: { url: data.url || './app.html' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || './app.html';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('navigate' in client) { await client.navigate(url); }
      if ('focus' in client) return client.focus();
    }
    return self.clients.openWindow(url);
  })());
});
