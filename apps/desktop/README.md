# OpenBizBooks Desktop (Mac / Windows)

Thin Electron shell over the same web pack as openbizbooks.com:

- Loads `https://openbizbooks.com/app.html` in a persistent session — same login
  (email number-matching), same cloud sync, same Service Worker hot updates.
- Offline: after the first successful load, the cached pack + local ledger work
  without a network connection.
- Native system notifications via the `window.OBBDesktop.notify` bridge
  (web layer: `apps/web/src/system-notify.mjs`).
- Fully automatic updates (electron-updater, generic feed at
  `https://downloads.openbizbooks.com/desktop/updates/`): checks on launch and
  every 6 hours, downloads in the background, asks once to restart.

## Build (on the Mac)

```sh
cd apps/desktop
npm install
npm run dist:mac   # dmg + zip, arm64 + x64
npm run dist:win   # nsis + zip, x64 (unsigned)
```

Artifacts land in `apps/desktop/release/`. Upload installers and the update
metadata (`latest-mac.yml`, `latest.yml`, blockmaps) to the R2 bucket behind
`downloads.openbizbooks.com/desktop/updates/`.

## Signing status (honest)

- Windows: unsigned (owner decision, same as CabinetX). SmartScreen will show
  "Windows protected your PC" on first run — the download page explains
  More info → Run anyway. Only download from openbizbooks.com.
- Mac: unsigned / not notarized unless a Developer ID certificate is available
  on the build Mac. Gatekeeper may require right-click → Open on first launch.
  The download page says so plainly.
