#!/bin/zsh
# 用途：开发时清掉 Service Worker 与缓存后重新打开 App，避免看到旧文件。用法：scripts/ui-fresh.sh [路径，默认 app.html]
orca eval --expression "navigator.serviceWorker.getRegistrations().then(r=>Promise.all(r.map(x=>x.unregister()))).then(()=>caches.keys()).then(k=>Promise.all(k.map(c=>caches.delete(c)))).then(()=>'cleared')" >/dev/null
orca goto --url "http://127.0.0.1:8791/${1:-app.html}" >/dev/null; sleep 3
