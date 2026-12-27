#!/bin/zsh
# 用途：切分打包 modules/* 五合一胶囊并输出带 SHA-256 签名的 dist/modules/catalog.json。
# JoshBox-inspired independent module packager for OpenBizBooks.
# Scans `modules/*` and `modules/taxpacks/*` for `manifest.json` (fallback `tool.json`),
# packages each capsule into `dist/modules/packages/<id>-<version>.zip`,
# and emits `dist/modules/catalog.json` with SHA-256 digests and exact byte sizes.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MODULES_DIR="$ROOT_DIR/modules"
DIST_DIR="$ROOT_DIR/dist/modules"
PKG_DIR="$DIST_DIR/packages"
BASE_URL="${1:-https://openbizbooks.com/modules}"

rm -rf "$PKG_DIR"
mkdir -p "$PKG_DIR"

/usr/bin/python3 - "$MODULES_DIR" "$DIST_DIR" "$PKG_DIR" "$BASE_URL" <<'PY'
import datetime
import hashlib
import json
import os
import subprocess
import sys
import zipfile

modules_dir, dist_dir, pkg_dir, base_url = sys.argv[1:5]

candidate_dirs = []
if os.path.isdir(modules_dir):
    for entry in sorted(os.listdir(modules_dir)):
        full = os.path.join(modules_dir, entry)
        if not os.path.isdir(full):
            continue
        if entry == "taxpacks":
            for sub in sorted(os.listdir(full)):
                sub_full = os.path.join(full, sub)
                if os.path.isdir(sub_full):
                    candidate_dirs.append(sub_full)
        else:
            candidate_dirs.append(full)

modules = []
for mod_path in candidate_dirs:
    manifest_path = os.path.join(mod_path, "manifest.json")
    if not os.path.isfile(manifest_path):
        manifest_path = os.path.join(mod_path, "tool.json")
    if not os.path.isfile(manifest_path):
        continue

    with open(manifest_path, "r", encoding="utf-8") as f:
        meta = json.load(f)

    mod_id = meta["id"]
    version = meta["version"]
    kind = meta.get("kind", "feature")
    entry_file = meta.get("entry", "index.html")
    zip_name = f"{mod_id}-{version}.zip"
    zip_path = os.path.join(pkg_dir, zip_name)

    if os.path.exists("/usr/bin/ditto"):
        subprocess.run(
            ["/usr/bin/ditto", "-c", "-k", "--sequesterRsrc", mod_path, zip_path],
            check=True,
        )
    else:
        # Linux 构建机没有 ditto：同样的相对路径，固定时间戳保证可复现
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as out:
            for base, dirs, names in os.walk(mod_path):
                dirs.sort()
                for name in sorted(names):
                    if name == ".DS_Store":
                        continue
                    full = os.path.join(base, name)
                    info = zipfile.ZipInfo(os.path.relpath(full, mod_path), (2026, 1, 1, 0, 0, 0))
                    info.compress_type = zipfile.ZIP_DEFLATED
                    info.external_attr = 0o644 << 16
                    with open(full, "rb") as src:
                        out.writestr(info, src.read())

    with open(zip_path, "rb") as zf:
        raw = zf.read()
    size_bytes = len(raw)
    sha256 = hashlib.sha256(raw).hexdigest()

    entry_abs = os.path.join(mod_path, entry_file)
    content_sha256 = meta.get("contentSha256")
    parts = meta.get("parts")
    if parts:
        # 五合一胶囊：内容哈希 = 按 manifest.parts 顺序拼接各部件原始字节的 SHA-256
        # （与 crates/obb-core/src/capsule_loader.rs 的 capsule_content_bytes 完全一致）
        h = hashlib.sha256()
        for part in parts:
            with open(os.path.join(mod_path, part), "rb") as pf:
                h.update(pf.read())
        content_sha256 = h.hexdigest()
    if not content_sha256 and os.path.isfile(entry_abs):
        with open(entry_abs, "rb") as ef:
            content_sha256 = hashlib.sha256(ef.read()).hexdigest()

    download_url = f"{base_url.rstrip('/')}/packages/{zip_name}" if base_url else f"packages/{zip_name}"

    modules.append({
        "id": mod_id,
        "name": meta["name"],
        "summary": meta.get("summary", ""),
        "kind": kind,
        "countries": meta.get("countries", []),
        "dependencies": meta.get("dependencies", []),
        "entry": entry_file,
        "version": version,
        "sizeBytes": size_bytes,
        "downloadURL": download_url,
        "sha256": sha256,
        "contentSha256": content_sha256,
        # P0-6：官方税包签名随目录透传，hotSwap 调用方从目录/manifest 取签名信封
        "signature": meta.get("signature"),
        "parts": parts or [],
    })
    print(f"  [module] {mod_id} v{version} ({kind}) -> {zip_name} ({size_bytes / 1024:.1f} KB, sha256={sha256[:12]}…)")

catalog = {
    "schemaVersion": 1,
    "name": "OpenBizBooks Hot-Updatable Modules",
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "modules": modules,
}

catalog_path = os.path.join(dist_dir, "catalog.json")
with open(catalog_path, "w", encoding="utf-8") as f:
    json.dump(catalog, f, ensure_ascii=False, indent=2)
print(f"==> Wrote {catalog_path} ({len(modules)} modules)")
PY
