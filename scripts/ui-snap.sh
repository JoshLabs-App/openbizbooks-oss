#!/bin/zsh
# 用途：单张截图到指定文件。用法：scripts/ui-snap.sh <文件名.png>
p=$(orca screenshot --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result.path))'); cp "$p" "$1"; echo "$1"
