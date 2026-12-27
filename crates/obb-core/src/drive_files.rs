//! 用途：收据原图在老板自有 Google Drive / iCloud Drive 的精确文件 ID 索引表（jm_drive_files）与交易凭证原子回填。
//! Google Drive (`drive_file_id`) & iCloud attachment registry (zero directory scanning).

use crate::errors::{CoreError, CODE_TRANSACTION_NOT_FOUND};
use crate::oplog_sync::record_entity_mutation;
use crate::rpc::req_str;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Returns `true` when `drive_file_id` is a local-only placeholder (`local:<receiptId>`)
/// stored in on-device IndexedDB prior to Google Drive upload.
pub fn is_local_receipt_id(drive_file_id: &str) -> bool {
    drive_file_id.trim().starts_with("local:")
}

/// Returns `true` when `drive_file_id` is a real cloud Drive file ID (non-empty and not `local:`).
pub fn is_cloud_drive_id(drive_file_id: &str) -> bool {
    let trimmed = drive_file_id.trim();
    !trimmed.is_empty() && !trimmed.starts_with("local:")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveSyncAction {
    /// `"noop"` | `"upload_new"` | `"patch_rename_or_move"`
    pub action: String,
    pub local_name: String,
    pub root_kind: String,
    pub drive_file_id: Option<String>,
    pub desired_folder_path: String,
    pub desired_file_name: String,
}

/// Plans whether a receipt/contact/invoice attachment needs a fresh upload to Google Drive,
/// an instant `PATCH /drive/v3/files/{fileId}` rename/move, or is already up-to-date.
pub fn plan_google_drive_sync(
    conn: &DbConn,
    local_name: &str,
    root_kind: &str,
    sha256: &str,
    desired_folders: &[String],
    desired_file_name: &str,
) -> Result<DriveSyncAction, CoreError> {
    let desired_folder_path = desired_folders.join("/");
    let mut rows = conn.query_json_rows(
        "SELECT sha256, drive_file_id, drive_folder_path, drive_file_name FROM jm_drive_files WHERE local_name = ?",
        &[local_name.into()],
    )?;

    if let Some(existing) = rows.pop() {
        let old_id = existing
            .get("drive_file_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let old_sha = existing
            .get("sha256")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let old_folder = existing
            .get("drive_folder_path")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let old_name = existing
            .get("drive_file_name")
            .and_then(|v| v.as_str())
            .unwrap_or_default();

        if let Some(fid) = old_id {
            if old_sha == sha256
                && old_folder == desired_folder_path
                && old_name == desired_file_name
            {
                return Ok(DriveSyncAction {
                    action: "noop".to_string(),
                    local_name: local_name.to_string(),
                    root_kind: root_kind.to_string(),
                    drive_file_id: Some(fid),
                    desired_folder_path,
                    desired_file_name: desired_file_name.to_string(),
                });
            }
            if old_sha == sha256 {
                return Ok(DriveSyncAction {
                    action: "patch_rename_or_move".to_string(),
                    local_name: local_name.to_string(),
                    root_kind: root_kind.to_string(),
                    drive_file_id: Some(fid),
                    desired_folder_path,
                    desired_file_name: desired_file_name.to_string(),
                });
            }
        }
    }

    Ok(DriveSyncAction {
        action: "upload_new".to_string(),
        local_name: local_name.to_string(),
        root_kind: root_kind.to_string(),
        drive_file_id: None,
        desired_folder_path,
        desired_file_name: desired_file_name.to_string(),
    })
}

#[allow(clippy::too_many_arguments)]
pub fn record_google_drive_file_id(
    conn: &DbConn,
    local_name: &str,
    root_kind: &str,
    sha256: &str,
    drive_file_id: &str,
    folder_path: &str,
    file_name: &str,
    now_iso: &str,
) -> Result<(), CoreError> {
    conn.execute(
        r#"INSERT INTO jm_drive_files (local_name, root_kind, sha256, drive_file_id, drive_folder_path, drive_file_name, icloud_synced, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(local_name) DO UPDATE SET
             root_kind = excluded.root_kind,
             sha256 = excluded.sha256,
             drive_file_id = excluded.drive_file_id,
             drive_folder_path = excluded.drive_folder_path,
             drive_file_name = excluded.drive_file_name,
             updated_at = excluded.updated_at"#,
        &[
            local_name.into(),
            root_kind.into(),
            sha256.into(),
            drive_file_id.into(),
            folder_path.into(),
            file_name.into(),
            now_iso.into(),
        ],
    )?;
    Ok(())
}

pub fn lookup_google_drive_file_id(
    conn: &DbConn,
    local_name: &str,
) -> Result<Option<String>, CoreError> {
    conn.query_string(
        "SELECT drive_file_id FROM jm_drive_files WHERE local_name = ? AND COALESCE(drive_file_id, '') <> ''",
        &[local_name.into()],
    )
}

#[derive(Debug, Clone)]
pub struct AttachTransactionReceiptInput<'a> {
    pub book_id: &'a str,
    pub tx_id: &'a str,
    pub drive_file_id: &'a str,
    pub local_name: Option<&'a str>,
    pub root_kind: &'a str,
    pub sha256: Option<&'a str>,
    pub folder_path: &'a str,
    pub file_name: Option<&'a str>,
    pub device_id: &'a str,
    pub now_iso: &'a str,
}

/// Atomically attaches (or backfills) `drive_file_id` onto a transaction, appends an `upsert`
/// mutation to `jm_oplog`, and optionally records the file in `jm_drive_files`.
pub fn attach_transaction_receipt(
    conn: &DbConn,
    input: &AttachTransactionReceiptInput<'_>,
) -> Result<Value, CoreError> {
    let book_id = input.book_id.trim();
    let tx_id = input.tx_id.trim();
    let drive_file_id = input.drive_file_id.trim();
    if book_id.is_empty() || tx_id.is_empty() || drive_file_id.is_empty() {
        return Err(CoreError::invalid_input(
            "bookId, txId, and driveFileId must be non-empty",
        ));
    }

    let local_name = input.local_name.map(str::trim).filter(|s| !s.is_empty());
    let sha256 = input.sha256.map(str::trim).filter(|s| !s.is_empty());
    let root_kind = {
        let r = input.root_kind.trim();
        if r.is_empty() { "Receipts" } else { r }
    };
    let folder_path = input.folder_path.trim();
    let file_name = input.file_name.map(str::trim).filter(|s| !s.is_empty());

    conn.in_transaction(|db| {
        let mut rows = db.query_json_rows(
            "SELECT id, drive_file_id FROM transactions WHERE id = ? AND book_id = ?",
            &[tx_id.into(), book_id.into()],
        )?;
        let Some(row) = rows.pop() else {
            return Err(CoreError::not_found(
                CODE_TRANSACTION_NOT_FOUND,
                format!("transaction '{tx_id}' not found in book '{book_id}'"),
            ));
        };
        let prev_drive_file_id = row
            .get("drive_file_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(String::from);

        db.execute(
            "UPDATE transactions SET drive_file_id = ?, updated_at = ? WHERE id = ? AND book_id = ?",
            &[
                drive_file_id.into(),
                input.now_iso.into(),
                tx_id.into(),
                book_id.into(),
            ],
        )?;

        let op = record_entity_mutation(
            db,
            book_id,
            "transaction",
            tx_id,
            "upsert",
            input.device_id,
            input.now_iso,
        )?;

        let mut drive_registry_recorded = false;
        if let (Some(ln), Some(sha)) = (local_name, sha256) {
            let fname = file_name.unwrap_or(ln);
            record_google_drive_file_id(
                db,
                ln,
                root_kind,
                sha,
                drive_file_id,
                folder_path,
                fname,
                input.now_iso,
            )?;
            drive_registry_recorded = true;
        }

        Ok(json!({
            "attached": true,
            "bookId": book_id,
            "txId": tx_id,
            "driveFileId": drive_file_id,
            "previousDriveFileId": prev_drive_file_id,
            "driveRegistryRecorded": drive_registry_recorded,
            "opId": op.op_id
        }))
    })
}

pub(crate) fn attach_transaction_receipt_rpc(conn: &DbConn, p: &Value) -> Result<Value, CoreError> {
    let book_id = req_str(p, "bookId")?;
    let tx_id = req_str(p, "txId")?;
    let drive_file_id = req_str(p, "driveFileId")?;
    let local_name = p.get("localName").and_then(|v| v.as_str());
    let root_kind = p.get("rootKind").and_then(|v| v.as_str()).unwrap_or("Receipts");
    let sha256 = p.get("sha256").and_then(|v| v.as_str());
    let folder_path = p.get("folderPath").and_then(|v| v.as_str()).unwrap_or("");
    let file_name = p.get("fileName").and_then(|v| v.as_str());
    let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
    let now_iso = p
        .get("now")
        .and_then(|v| v.as_str())
        .unwrap_or("2026-11-21T00:00:00Z");
    attach_transaction_receipt(
        conn,
        &AttachTransactionReceiptInput {
            book_id,
            tx_id,
            drive_file_id,
            local_name,
            root_kind,
            sha256,
            folder_path,
            file_name,
            device_id,
            now_iso,
        },
    )
}
