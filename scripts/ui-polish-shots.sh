#!/bin/zsh
# 用途：界面精修用的全页面截图（浅/深 × 宽度 × 有数据/空账本）。
# 用法：PAGE=<orca 浏览器页 id> scripts/ui-polish-shots.sh <输出目录> [宽度=390] [主题=light|dark] [数据=demo|empty]
# 前提：python3 scripts/dev-serve.py 8793 已运行；demo 用 127.0.0.1（带 ?demo=1 种子），empty 用 localhost（独立空库）。
set -uo pipefail
OUT="${1:?输出目录}"; W="${2:-390}"; THEME="${3:-light}"; DATA="${4:-demo}"
PORT="${PORT:-8793}"; PG="${PAGE:?需要 PAGE=<browserPageId>}"
[ "$DATA" = demo ] && URL="http://127.0.0.1:$PORT/app.html?demo=1" || URL="http://localhost:$PORT/app.html"
mkdir -p "$OUT"
ev() { orca eval --page "$PG" --expression "$1" >/dev/null 2>&1; }
shot() { sleep 1.0
  local p; p=$(orca screenshot --page "$PG" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result.path))')
  cp "$p" "$OUT/$1.png"; echo "$1"; }
clickText() { ev "(()=>{const t=$(printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(s)))');const b=[...document.querySelectorAll('button,[role=button],a,label,summary')].find(e=>e.offsetParent&&e.textContent.trim().startsWith(t));b&&b.click();return !!b})()"; }
tab() { ev "window.OBB.app.switchTab('$1')"; sleep 0.6; }
closeAll() { ev "document.querySelectorAll('.modal-overlay.active').forEach(e=>window.OBB.app.closeModal(e.id));window.OBB.app.closeMuseDrawer&&window.OBB.app.closeMuseDrawer();window.OBB.app.closeMuseProfile&&window.OBB.app.closeMuseProfile()"; sleep 0.5; }
orca viewport --page "$PG" --width "$W" --height 844 --scale 2 --mobile --json >/dev/null
ev "navigator.serviceWorker.getRegistrations().then(r=>r.forEach(x=>x.unregister()));caches.keys().then(k=>k.forEach(c=>caches.delete(c)))"
orca goto --page "$PG" --url "$URL" --json >/dev/null; sleep 3
# 每组截图从干净库开始（清本地库与偏好后重载），避免上一轮的测试数据混进对比
ev "indexedDB.databases().then(ds=>ds.forEach(d=>indexedDB.deleteDatabase(d.name)));localStorage.clear();sessionStorage.clear()"; sleep 1.5
orca goto --page "$PG" --url "$URL" --json >/dev/null; sleep 4
ev "localStorage.setItem('obb-theme','$THEME');document.documentElement.setAttribute('data-theme','$THEME')"
clickText "稍后再填"; sleep 0.5
ev "document.documentElement.setAttribute('data-theme','$THEME')"
shot home
ev "window.scrollTo(0,0);document.querySelector('.workbench-main,main')?.scrollBy(0,700)"; shot home-scrolled
ev "document.querySelector('.workbench-main,main')?.scrollTo(0,0)"
tab ledger; clickText "总览"; shot ledger-overview; clickText "明细"; shot ledger-detail; clickText "11月"; shot ledger-detail-nov; clickText "分类"; shot ledger-category-nov; 
tab invoices; clickText "发票"; shot invoices; clickText "工资"; shot payroll
tab tax; shot tax
ev "document.querySelector('.workbench-main,main')?.scrollBy(0,600)"; shot tax-scrolled
ev "document.querySelector('.workbench-main,main')?.scrollTo(0,0)"
tab toolbox; shot toolbox
ev "window.OBB.app.setLibrarySegment('files')"; sleep 0.6; shot receipts
tab home; ev "window.OBB.app.openAssist()"; sleep 0.6; shot assist-sheet; closeAll
tab ledger; ev "window.OBB.manual.open('expense')"; sleep 0.6; shot entry-wizard; ev "window.OBB.app.closeModal('obb-manual')"; sleep 0.4
tab home; ev "window.OBB.app.openMuseDrawer()"; sleep 0.6; shot drawer; closeAll
ev "window.OBB.app.openSettings()"; sleep 0.8; shot settings; closeAll
tab home; ev "window.OBB.app.openCloudLogin()"; sleep 0.8; shot login; closeAll
