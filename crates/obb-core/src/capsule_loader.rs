//! 用途：加载五合一业务胶囊（manifest/schema/tools/probes/views）并按字节顺序校验 SHA-256。
//! Five-in-one Feature Capsule loader (`manifest.json` + `schema.json` + `tools.json` +
//! `probes.json` + `views.json`).
//!
//! Content hash contract (shared with `scripts/package-modules.sh`):
//! `contentSha256 = sha256(concat(raw bytes of manifest.parts, in declared order))`.
//! The loader returns those exact bytes so `install_or_update_module` re-verifies them.

use crate::errors::CoreError;
use crate::module_registry::ModuleCapsuleSpec;
use crate::taxpack::sha256_hex;
use serde_json::{json, Value};
use std::path::Path;

pub const DEFAULT_PARTS: [&str; 4] = ["schema.json", "tools.json", "probes.json", "views.json"];

/// A capsule available for installation (from the local `modules/` folder or a downloaded catalog).
#[derive(Debug, Clone)]
pub struct CatalogCapsule {
    pub spec: ModuleCapsuleSpec,
    /// Raw concatenated part bytes; `sha256(raw_content) == spec.content_sha256`.
    pub raw_content: String,
    pub summary: String,
}

fn parse_part(name: &str, raw: &str) -> Result<Value, CoreError> {
    serde_json::from_str(raw)
        .map_err(|e| CoreError::invalid_input(format!("capsule part '{name}' is not valid JSON: {e}")))
}

/// Builds a capsule from already-read part contents (usable from WASM / Web hosts).
/// `parts` is a list of `(file_name, raw_text)` in manifest order.
pub fn capsule_from_parts(manifest_raw: &str, parts: &[(String, String)]) -> Result<CatalogCapsule, CoreError> {
    let manifest = parse_part("manifest.json", manifest_raw)?;
    let field = |k: &str| manifest.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let id = field("id");
    let name = field("name");
    let version = field("version");
    if id.is_empty() || name.is_empty() || version.is_empty() {
        return Err(CoreError::invalid_input("capsule manifest requires id, name and version"));
    }

    let mut raw_content = String::new();
    let mut schema = json!({});
    let mut tools = json!([]);
    let mut probes = json!([]);
    let mut views = json!({});
    for (part_name, raw) in parts {
        raw_content.push_str(raw);
        let parsed = parse_part(part_name, raw)?;
        match part_name.as_str() {
            "schema.json" => schema = parsed,
            "tools.json" => tools = parsed,
            "probes.json" => probes = parsed,
            "views.json" => views = parsed,
            _ => {}
        }
    }
    if !tools.is_array() || !probes.is_array() {
        return Err(CoreError::invalid_input(format!(
            "capsule '{id}': tools.json and probes.json must be JSON arrays"
        )));
    }

    let dependencies = manifest
        .get("dependencies")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|d| d.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let posting_rules = schema.get("posting").cloned().unwrap_or_else(|| json!({}));
    let mut manifest_full = manifest.clone();
    if let Some(obj) = manifest_full.as_object_mut() {
        obj.insert("docSchema".into(), schema.get("docTypes").cloned().unwrap_or_else(|| json!({})));
    }

    // Regional tax packs: validate the declarative pack and embed it in the manifest so the
    // kernel can read the rates once the module is enabled.
    if manifest.get("kind").and_then(|v| v.as_str()) == Some("taxpack") {
        if let Some((_, raw)) = parts.iter().find(|(n, _)| n == "taxpack.json") {
            if raw.contains(crate::regional_pack::SCHEMA) {
                let v = crate::regional_pack::validate_regional_pack(raw)?;
                if let Some(obj) = manifest_full.as_object_mut() {
                    obj.insert("regionalPack".into(), serde_json::to_value(&v.pack).unwrap_or_default());
                    obj.insert("warnings".into(), json!(v.warnings));
                }
            }
        }
    }

    let content_sha256 = sha256_hex(raw_content.as_bytes());
    let spec = ModuleCapsuleSpec {
        id,
        name,
        kind: manifest.get("kind").and_then(|v| v.as_str()).unwrap_or("feature").to_string(),
        version,
        enabled: true,
        content_sha256: content_sha256.clone(),
        package_sha256: String::new(),
        dependencies,
        manifest: manifest_full,
        posting_rules,
        tools,
        probes,
        views,
    };
    Ok(CatalogCapsule {
        summary: field("summary"),
        spec,
        raw_content,
    })
}

/// Wraps a validated regional pack as an installable capsule `{ manifest, parts }` (host format).
pub fn regional_pack_capsule(raw: &str) -> Result<(serde_json::Value, crate::regional_pack::ValidatedPack), CoreError> {
    let v = crate::regional_pack::validate_regional_pack(raw)?;
    let label = match &v.pack.region {
        Some(r) if !r.is_empty() => format!("{}-{}", v.pack.country, r),
        _ => v.pack.country.clone(),
    };
    let manifest = json!({
        "id": v.module_id,
        "name": format!("{label} {} 税包（{}）", v.pack.effective_year, if v.pack.status == "verified" { "已核对" } else { "AI 草案" }),
        "summary": format!("销售税 / VAT 标准税率 {:.2}%，来源 {} 个", v.standard_rate_bps as f64 / 100.0, v.pack.sources.len()),
        "kind": "taxpack",
        "version": format!("{}.0.0", v.pack.effective_year),
        "countries": [v.pack.country],
        "dependencies": [],
        "parts": ["taxpack.json"]
    });
    let capsule = json!({ "manifest": manifest.to_string(), "parts": [{ "name": "taxpack.json", "raw": raw }] });
    Ok((capsule, v))
}

/// Loads one capsule directory from disk.
pub fn load_capsule_dir(dir: &Path) -> Result<CatalogCapsule, CoreError> {
    let read = |name: &str| {
        std::fs::read_to_string(dir.join(name)).map_err(|e| {
            CoreError::invalid_input(format!("cannot read {}/{name}: {e}", dir.display()))
        })
    };
    let manifest_raw = read("manifest.json")?;
    let manifest: Value = parse_part("manifest.json", &manifest_raw)?;
    let part_names: Vec<String> = manifest
        .get("parts")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|p| p.as_str().map(String::from)).collect())
        .unwrap_or_else(|| DEFAULT_PARTS.iter().map(|s| s.to_string()).collect());
    let mut parts = Vec::with_capacity(part_names.len());
    for p in part_names {
        let raw = read(&p)?;
        parts.push((p, raw));
    }
    capsule_from_parts(&manifest_raw, &parts)
}

/// Loads every feature capsule (directories with a `manifest.json` declaring `parts`)
/// directly under `modules_dir`. Tax packs and other packages are skipped.
pub fn load_capsule_catalog(modules_dir: &Path) -> Result<Vec<CatalogCapsule>, CoreError> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(modules_dir) {
        Ok(e) => e,
        Err(_) => return Ok(out),
    };
    let mut dirs: Vec<_> = entries.filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    for dir in dirs {
        let manifest_path = dir.join("manifest.json");
        let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(meta) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if meta.get("parts").is_none() {
            continue;
        }
        out.push(load_capsule_dir(&dir)?);
    }
    Ok(out)
}
