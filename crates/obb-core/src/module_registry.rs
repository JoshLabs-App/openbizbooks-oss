//! 用途：账本级五合一胶囊注册表（安装、启停、依赖检查与停用保历史分录）。
//! JoshBox-inspired 5-in-1 Feature Capsule Registry (`module_registry`).
//!
//! Guarantees:
//! 1. SHA-256 verification before activating any downloaded capsule.
//! 2. Dependency enforcement on enable/disable/uninstall.
//! 3. Disabling or uninstalling any module NEVER touches posted `transactions` or `accounts.balance_cents`.

use crate::errors::CoreError;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use crate::taxpack::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleCapsuleSpec {
    pub id: String,
    pub name: String,
    #[serde(default = "default_kind")]
    pub kind: String,
    pub version: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub content_sha256: String,
    #[serde(default)]
    pub package_sha256: String,
    #[serde(default)]
    pub dependencies: Vec<String>,
    #[serde(default = "default_obj")]
    pub manifest: Value,
    #[serde(default = "default_obj")]
    pub posting_rules: Value,
    #[serde(default = "default_arr")]
    pub tools: Value,
    #[serde(default = "default_arr")]
    pub probes: Value,
    #[serde(default = "default_obj")]
    pub views: Value,
}

fn default_kind() -> String {
    "feature".to_string()
}

fn default_true() -> bool {
    true
}

fn default_obj() -> Value {
    json!({})
}

fn default_arr() -> Value {
    json!([])
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleRecordView {
    pub book_id: String,
    pub module_id: String,
    pub name: String,
    pub kind: String,
    pub version: String,
    pub enabled: bool,
    pub content_sha256: String,
    pub package_sha256: String,
    pub dependencies: Vec<String>,
    pub manifest: Value,
    pub tools: Value,
    pub probes: Value,
    pub views: Value,
    pub installed_at: String,
    pub updated_at: String,
}

pub fn module_oplog_entity_id(book_id: &str, module_id: &str) -> String {
    format!("{book_id}::{module_id}")
}

pub fn is_module_enabled(
    conn: &DbConn,
    book_id: &str,
    module_id: &str,
) -> Result<bool, CoreError> {
    let flag = conn.query_i64(
        "SELECT enabled FROM module_registry WHERE book_id = ? AND module_id = ?",
        &[book_id.into(), module_id.into()],
    )?;
    Ok(flag == Some(1))
}

fn is_dependency_satisfied(conn: &DbConn, book_id: &str, dep: &str) -> Result<bool, CoreError> {
    if is_module_enabled(conn, book_id, dep)? {
        return Ok(true);
    }
    // Built-in kernel taxpack (e.g. `taxpack-2026`) is embedded in `obb-core` and
    // active on books without a separate `module_registry` row unless explicitly disabled.
    let active_pack = crate::taxpack::active_taxpack();
    if dep == active_pack.pack_id && get_module_record(conn, book_id, dep)?.is_none() {
        let book_pack = conn.query_string(
            "SELECT active_taxpack_id FROM books WHERE id = ?",
            &[book_id.into()],
        )?;
        if book_pack.as_deref() == Some(dep) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn check_dependencies_enabled(
    conn: &DbConn,
    book_id: &str,
    module_id: &str,
    deps: &[String],
) -> Result<(), CoreError> {
    for dep in deps {
        if dep == module_id {
            continue;
        }
        if !is_dependency_satisfied(conn, book_id, dep)? {
            return Err(CoreError::with_recovery(
                "MODULE_DEPENDENCY_ERROR",
                format!(
                    "module '{module_id}' requires dependency '{dep}' to be installed and enabled"
                ),
                format!("Install and enable '{dep}' before enabling '{module_id}'."),
                Some("propose_module_toggle"),
            ));
        }
    }
    Ok(())
}

fn ensure_no_enabled_dependents(
    conn: &DbConn,
    book_id: &str,
    target_module_id: &str,
) -> Result<(), CoreError> {
    let rows = conn.query_json_rows(
        "SELECT module_id, dependencies_json FROM module_registry WHERE book_id = ? AND enabled = 1 AND module_id != ?",
        &[book_id.into(), target_module_id.into()],
    )?;
    for r in rows {
        let other_id = r
            .get("module_id")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let deps_raw = r
            .get("dependencies_json")
            .and_then(|v| v.as_str())
            .unwrap_or("[]");
        let deps: Vec<String> = serde_json::from_str(deps_raw).unwrap_or_default();
        if deps.iter().any(|d| d == target_module_id) {
            return Err(CoreError::with_recovery(
                "MODULE_DEPENDENCY_ERROR",
                format!(
                    "cannot disable or uninstall '{target_module_id}' while enabled module '{other_id}' depends on it"
                ),
                format!("Disable '{other_id}' before disabling '{target_module_id}'."),
                Some("propose_module_toggle"),
            ));
        }
    }
    Ok(())
}

pub fn install_or_update_module(
    conn: &DbConn,
    book_id: &str,
    capsule: &ModuleCapsuleSpec,
    verify_raw_content: Option<&[u8]>,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<ModuleRecordView, CoreError> {
    if capsule.id.trim().is_empty() || capsule.name.trim().is_empty() {
        return Err(CoreError::invalid_input("module id and name are required"));
    }
    if !matches!(
        capsule.kind.as_str(),
        "core" | "feature" | "taxpack" | "industry" | "skill"
    ) {
        return Err(CoreError::invalid_input(format!(
            "unsupported module kind '{}'",
            capsule.kind
        )));
    }
    if let Some(raw) = verify_raw_content {
        let actual = sha256_hex(raw);
        let expected = capsule.content_sha256.trim().to_ascii_lowercase();
        if expected.is_empty() || actual != expected {
            return Err(CoreError::new(
                "HASH_MISMATCH",
                format!(
                    "module '{}' SHA-256 verification failed: expected '{}', got '{}'",
                    capsule.id, expected, actual
                ),
            ));
        }
    }
    if capsule.enabled {
        check_dependencies_enabled(conn, book_id, &capsule.id, &capsule.dependencies)?;
    }

    let deps_json = serde_json::to_string(&capsule.dependencies).unwrap_or_else(|_| "[]".into());
    let manifest_json = serde_json::to_string(&capsule.manifest).unwrap_or_else(|_| "{}".into());
    let posting_json =
        serde_json::to_string(&capsule.posting_rules).unwrap_or_else(|_| "{}".into());
    let tools_json = serde_json::to_string(&capsule.tools).unwrap_or_else(|_| "[]".into());
    let probes_json = serde_json::to_string(&capsule.probes).unwrap_or_else(|_| "[]".into());
    let views_json = serde_json::to_string(&capsule.views).unwrap_or_else(|_| "{}".into());

    conn.execute(
        r#"INSERT INTO module_registry
           (book_id, module_id, name, kind, version, enabled, content_sha256, package_sha256,
            dependencies_json, manifest_json, posting_rules_json, tools_json, probes_json, views_json,
            installed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(book_id, module_id) DO UPDATE SET
             name = excluded.name,
             kind = excluded.kind,
             version = excluded.version,
             enabled = excluded.enabled,
             content_sha256 = excluded.content_sha256,
             package_sha256 = excluded.package_sha256,
             dependencies_json = excluded.dependencies_json,
             manifest_json = excluded.manifest_json,
             posting_rules_json = excluded.posting_rules_json,
             tools_json = excluded.tools_json,
             probes_json = excluded.probes_json,
             views_json = excluded.views_json,
             updated_at = excluded.updated_at"#,
        &[
            book_id.into(),
            capsule.id.as_str().into(),
            capsule.name.as_str().into(),
            capsule.kind.as_str().into(),
            capsule.version.as_str().into(),
            capsule.enabled.into(),
            capsule.content_sha256.as_str().into(),
            capsule.package_sha256.as_str().into(),
            deps_json.into(),
            manifest_json.into(),
            posting_json.into(),
            tools_json.into(),
            probes_json.into(),
            views_json.into(),
            now_iso.into(),
            now_iso.into(),
        ],
    )?;

    if record_oplog {
        let eid = module_oplog_entity_id(book_id, &capsule.id);
        record_entity_mutation(
            conn,
            book_id,
            "module_registry",
            &eid,
            "upsert",
            device_id,
            now_iso,
        )?;
    }

    get_module_record(conn, book_id, &capsule.id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "failed to load installed module"))
}

pub fn set_module_enabled(
    conn: &DbConn,
    book_id: &str,
    module_id: &str,
    enabled: bool,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<ModuleRecordView, CoreError> {
    let Some(existing) = get_module_record(conn, book_id, module_id)? else {
        return Err(CoreError::not_found(
            "MODULE_NOT_INSTALLED",
            format!("module '{module_id}' is not installed in book '{book_id}'"),
        ));
    };
    if enabled {
        check_dependencies_enabled(conn, book_id, module_id, &existing.dependencies)?;
    } else {
        if existing.kind == "core" {
            return Err(CoreError::invalid_input(
                "built-in core module cannot be disabled",
            ));
        }
        ensure_no_enabled_dependents(conn, book_id, module_id)?;
    }

    conn.execute(
        "UPDATE module_registry SET enabled = ?, updated_at = ? WHERE book_id = ? AND module_id = ?",
        &[enabled.into(), now_iso.into(), book_id.into(), module_id.into()],
    )?;

    if record_oplog {
        let eid = module_oplog_entity_id(book_id, module_id);
        record_entity_mutation(
            conn,
            book_id,
            "module_registry",
            &eid,
            "upsert",
            device_id,
            now_iso,
        )?;
    }

    get_module_record(conn, book_id, module_id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "module disappeared"))
}

/// Removes a capsule from `module_registry`. Never deletes posted ledger `transactions`,
/// `transaction_lines`, or historical `jm_module_docs` so financial statements stay intact.
pub fn uninstall_module(
    conn: &DbConn,
    book_id: &str,
    module_id: &str,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<(), CoreError> {
    let Some(existing) = get_module_record(conn, book_id, module_id)? else {
        return Err(CoreError::not_found(
            "MODULE_NOT_INSTALLED",
            format!("module '{module_id}' is not installed in book '{book_id}'"),
        ));
    };
    if existing.kind == "core" {
        return Err(CoreError::invalid_input(
            "built-in core module cannot be uninstalled",
        ));
    }
    ensure_no_enabled_dependents(conn, book_id, module_id)?;

    conn.execute(
        "DELETE FROM module_registry WHERE book_id = ? AND module_id = ?",
        &[book_id.into(), module_id.into()],
    )?;

    if record_oplog {
        let eid = module_oplog_entity_id(book_id, module_id);
        record_entity_mutation(
            conn,
            book_id,
            "module_registry",
            &eid,
            "delete",
            device_id,
            now_iso,
        )?;
    }
    Ok(())
}

pub fn get_module_record(
    conn: &DbConn,
    book_id: &str,
    module_id: &str,
) -> Result<Option<ModuleRecordView>, CoreError> {
    let mut rows = conn.query_json_rows(
        "SELECT * FROM module_registry WHERE book_id = ? AND module_id = ?",
        &[book_id.into(), module_id.into()],
    )?;
    Ok(rows.pop().map(row_to_module_view))
}

pub fn list_modules(
    conn: &DbConn,
    book_id: &str,
    enabled_only: bool,
) -> Result<Vec<ModuleRecordView>, CoreError> {
    let sql = if enabled_only {
        "SELECT * FROM module_registry WHERE book_id = ? AND enabled = 1 ORDER BY kind ASC, module_id ASC"
    } else {
        "SELECT * FROM module_registry WHERE book_id = ? ORDER BY enabled DESC, kind ASC, module_id ASC"
    };
    let rows = conn.query_json_rows(sql, &[book_id.into()])?;
    Ok(rows.into_iter().map(row_to_module_view).collect())
}

pub fn enabled_module_tools(conn: &DbConn, book_id: &str) -> Result<Vec<Value>, CoreError> {
    let mods = list_modules(conn, book_id, true)?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for m in mods {
        if let Some(arr) = m.tools.as_array() {
            for t in arr {
                let name = t
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                if name.is_empty() || seen.insert(name) {
                    out.push(t.clone());
                }
            }
        }
    }
    Ok(out)
}

pub fn enabled_module_probes(conn: &DbConn, book_id: &str) -> Result<Vec<Value>, CoreError> {
    let mods = list_modules(conn, book_id, true)?;
    let mut out = Vec::new();
    for m in mods {
        if let Some(arr) = m.probes.as_array() {
            out.extend(arr.iter().cloned());
        }
    }
    Ok(out)
}

fn row_to_module_view(r: serde_json::Map<String, Value>) -> ModuleRecordView {
    let deps_raw = r
        .get("dependencies_json")
        .and_then(|v| v.as_str())
        .unwrap_or("[]");
    let manifest_raw = r
        .get("manifest_json")
        .and_then(|v| v.as_str())
        .unwrap_or("{}");
    let tools_raw = r
        .get("tools_json")
        .and_then(|v| v.as_str())
        .unwrap_or("[]");
    let probes_raw = r
        .get("probes_json")
        .and_then(|v| v.as_str())
        .unwrap_or("[]");
    let views_raw = r
        .get("views_json")
        .and_then(|v| v.as_str())
        .unwrap_or("{}");
    ModuleRecordView {
        book_id: r.get("book_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        module_id: r.get("module_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        name: r.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        kind: r.get("kind").and_then(|v| v.as_str()).unwrap_or("feature").to_string(),
        version: r.get("version").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        enabled: r.get("enabled").and_then(|v| v.as_i64()).unwrap_or(0) != 0,
        content_sha256: r.get("content_sha256").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        package_sha256: r.get("package_sha256").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        dependencies: serde_json::from_str(deps_raw).unwrap_or_default(),
        manifest: serde_json::from_str(manifest_raw).unwrap_or_else(|_| json!({})),
        tools: serde_json::from_str(tools_raw).unwrap_or_else(|_| json!([])),
        probes: serde_json::from_str(probes_raw).unwrap_or_else(|_| json!([])),
        views: serde_json::from_str(views_raw).unwrap_or_else(|_| json!({})),
        installed_at: r.get("installed_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        updated_at: r.get("updated_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
    }
}
