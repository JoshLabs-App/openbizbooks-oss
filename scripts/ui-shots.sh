#!/bin/zsh
# 用途：用 Orca 浏览器按 390x844 逐页截图到指定目录。用法：scripts/ui-shots.sh <输出目录> [页面名...]
# 环境变量：W/H 视口宽高（默认 390x844），THEME=dark 深色。
# 前提：npm run web:serve 已在 8791 端口运行，Orca 里已有一个浏览器标签。
set -euo pipefail
OUT="${1:?输出目录}"; shift || true
BASE="${OBB_BASE:-http://127.0.0.1:8791}"
mkdir -p "$OUT"
orca viewport --width ${W:-390} --height ${H:-844} --scale 2 --mobile >/dev/null
shot() { # 名称
  sleep 1.2
  local p; p=$(orca screenshot --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result.path))')
  cp "$p" "$OUT/$1.png"; echo "$1"
}
tab() { orca eval --expression "window.OBB.app.switchTab('$1')" >/dev/null; shot "$2"; }
scripts/ui-fresh.sh >/dev/null 2>&1; orca goto --url "$BASE/app.html" >/dev/null; sleep 3; orca eval --expression "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='稍后再填')?.click();1" >/dev/null; sleep 1
[ -n "${THEME:-}" ] && orca eval --expression "document.documentElement.setAttribute('data-theme','$THEME')" >/dev/null
shot home
for t in ledger invoices payroll tax toolbox; do tab $t $t; done
orca eval --expression "window.OBB.app.switchTab('home');window.OBB.app.openAssist()" >/dev/null; shot assist-sheet
orca eval --expression "document.querySelector('[data-sheet-close]')?.click();window.OBB.manual.open('expense')" >/dev/null; shot entry-wizard
orca eval --expression "window.OBB.app.closeModal('obb-manual');window.OBB.app.openSettings()" >/dev/null; shot settings
