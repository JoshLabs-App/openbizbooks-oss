#!/bin/zsh
# 用途：编译 wasm32 release 微内核、打包五合一胶囊，并按全量前端与内核字节哈希自动更新 sw.js 与 pack-manifest.json 热更清单。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/apps/web/kernel"
cargo build --manifest-path "$ROOT/crates/obb-core/Cargo.toml" --lib --target wasm32-unknown-unknown --release
mkdir -p "$OUT"
cp "$ROOT/crates/obb-core/target/wasm32-unknown-unknown/release/obb_core.wasm" "$OUT/obb_core.wasm"
cp "$ROOT/crates/obb-core/js/obb-kernel.mjs" "$OUT/obb-kernel.mjs"
for f in "$OUT"/*.mjs "$ROOT"/apps/web/src/*.mjs "$ROOT"/apps/web/src/*.js; do node --check "$f"; done
/usr/bin/python3 - "$ROOT/modules" "$OUT/capsules.json" "$ROOT/apps/web" <<'PY'
import glob, hashlib, json, os, re, subprocess, sys, time

mods, out, web = sys.argv[1:4]
repo_root = os.path.dirname(mods)
caps = []
for d in sorted(os.listdir(mods)):
    mp = os.path.join(mods, d, "manifest.json")
    if not os.path.isfile(mp):
        continue
    raw = open(mp, encoding="utf-8").read()
    meta = json.loads(raw)
    if not meta.get("parts"):
        continue
    caps.append({"manifest": raw, "parts": [{"name": p, "raw": open(os.path.join(mods, d, p), encoding="utf-8").read()} for p in meta["parts"]]})
json.dump(caps, open(out, "w", encoding="utf-8"), ensure_ascii=False)

# 1) Auto-discover web precache assets & stamp content-addressed CACHE_NAME into sw.js (zero manual conflict)
assets = ["./", "./index.html", "./app.html"]
for f in sorted(os.listdir(os.path.join(web, "src"))):
    if f.endswith((".css", ".js", ".mjs")):
        assets.append(f"./src/{f}")
assets.extend([
    "./kernel/obb-kernel.mjs",
    "./kernel/obb_core.wasm",
    "./kernel/capsules.json",
    "./manifest.webmanifest",
    "./favicon.ico",
    "./assets/brand/obb-app-icon.svg",
    "./assets/brand/obb-favicon.svg",
    "./assets/brand/obb-symbol-color.svg",
    "./assets/brand/obb-symbol-dark.svg",
    "./assets/brand/obb-lockup-horizontal-light.svg",
    "./assets/brand/obb-lockup-horizontal-dark.svg",
    "./assets/brand/obb-apple-touch-icon.png",
    "./assets/brand/obb-icon-192.png",
    "./assets/brand/obb-icon-512.png",
    "./assets/brand/obb-maskable-512.png",
    "./assets/muse/bibi-idle.webp",
    "./assets/muse/bibi-working.webp",
    "./assets/muse/bibi-waving.webp",
    "./assets/muse/muse-avatar.png",
    "./assets/muse/muse-working.png",
    "./assets/muse/bibi-waving.png",
    "./assets/muse/muse-icon-192.png",
    "./assets/muse/muse-icon-512.png",
])
for sp in sorted(glob.glob(os.path.join(web, "assets/muse/skin-*"))):
    if os.path.isfile(sp) and sp.endswith((".png", ".webp")):
        assets.append("./assets/muse/" + os.path.basename(sp))
h = hashlib.sha256()
for a in assets:
    rel = "index.html" if a == "./" else a[2:]
    fp = os.path.join(web, rel)
    if os.path.isfile(fp):
        h.update(a.encode("utf-8") + b"\0" + open(fp, "rb").read() + b"\0")
sw_path = os.path.join(web, "sw.js")
sw = open(sw_path, encoding="utf-8").read()
h.update(re.sub(r"const CACHE_NAME = '[^']+';", "", sw).encode("utf-8"))
digest = h.hexdigest()[:8]
sw = re.sub(r"const CACHE_NAME = '[^']+';", f"const CACHE_NAME = 'obb-core-ui-{digest}';", sw)
assets_block = "const ASSETS_TO_CACHE = [\n" + ",\n".join(f"  '{a}'" for a in assets) + "\n];"
sw = re.sub(r"const ASSETS_TO_CACHE = \[[\s\S]*?\];", assets_block, sw)
open(sw_path, "w", encoding="utf-8").write(sw)

# 2) Emit apps/web/pack-manifest.json for iOS/Android PackStore & Web silent hot-update
pack_rels = ["app.html", "manifest.webmanifest", "favicon.ico", "kernel/obb-kernel.mjs", "kernel/obb_core.wasm", "kernel/capsules.json"]
for f in sorted(os.listdir(os.path.join(web, "src"))):
    if f.endswith((".css", ".js", ".mjs")) and not f.startswith("site."):
        pack_rels.append(f"src/{f}")
for bp in sorted(glob.glob(os.path.join(web, "assets/brand/obb-*")) + glob.glob(os.path.join(web, "assets/muse/*"))):
    if os.path.isfile(bp) and bp.endswith((".svg", ".png", ".webp")) and not bp.endswith("-1024.png"):
        pack_rels.append(os.path.relpath(bp, web).replace(os.sep, "/"))

pack_rels = sorted(set(pack_rels))
pack_files = []
bundle_hasher = hashlib.sha256()
for rel in pack_rels:
    fp = os.path.join(web, rel)
    if not os.path.isfile(fp):
        continue
    data = open(fp, "rb").read()
    fsha = hashlib.sha256(data).hexdigest()
    pack_files.append({"path": rel, "sha256": fsha, "size": len(data)})
    bundle_hasher.update(f"{rel}:{fsha}:{len(data)}\n".encode("utf-8"))

bundle_id = bundle_hasher.hexdigest()[:16]
try:
    commit_count = subprocess.check_output(["git", "rev-list", "--count", "HEAD"], cwd=repo_root, stderr=subprocess.DEVNULL).decode().strip()
except Exception:
    commit_count = "134"
version_str = f"0.1.{commit_count}"
pm_path = os.path.join(web, "pack-manifest.json")
built_at = int(time.time() * 1000)
if os.path.isfile(pm_path):
    try:
        prev = json.load(open(pm_path, encoding="utf-8"))
        if prev.get("bundleId") == bundle_id and isinstance(prev.get("builtAt"), int):
            built_at = prev["builtAt"]
    except Exception:
        pass

pack_manifest = {
    "schemaVersion": 1,
    "hostProtocol": 1,
    "version": version_str,
    "bundleId": bundle_id,
    "builtAt": built_at,
    "files": pack_files,
}
json.dump(pack_manifest, open(pm_path, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print(f"==> {out} ({len(caps)} capsules), sw.js cache=obb-core-ui-{digest}, version={version_str}, pack={bundle_id} ({len(pack_files)} files)")
PY
