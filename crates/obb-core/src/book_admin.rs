//! 用途：账本资料（报税周期/财年/币种锁）与客户供应商名录（contacts）确定性读写。
//! Owner-facing book settings and contacts (manual-form paths, D-22). Deterministic validation;
//! every change is recorded in the OpLog so it syncs like any other entity.

use crate::errors::CoreError;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde_json::{json, Map, Value};

fn bad(msg: impl Into<String>, hint: &str) -> CoreError {
    CoreError::with_recovery("INVALID_INPUT", msg, hint, None)
}

pub fn get_book(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let mut rows = conn.query_json_rows(
        r#"SELECT id, name, legal_name, country, region, currency, legal_form, tax_registered,
                  tax_registration_number, tax_method, tax_reporting_period, fiscal_year_end_month,
                  active_taxpack_id, metadata_json, created_at, updated_at
           FROM books WHERE id = ?"#,
        &[book_id.into()],
    )?;
    let r = rows.pop().ok_or_else(|| CoreError::not_found("BOOK_NOT_FOUND", format!("book '{book_id}' not found")))?;
    let s = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let txs = conn.query_i64("SELECT COUNT(*) FROM transactions WHERE book_id = ?", &[book_id.into()])?.unwrap_or(0);
    let raw_meta = s("metadata_json");
    let meta: Value = serde_json::from_str(&raw_meta).unwrap_or_else(|_| json!({}));
    let locale = meta.get("locale").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let (is_official_taxpack, _) = crate::taxpack::is_official_taxpack_for_book(conn, book_id)?;
    Ok(json!({
        "id": s("id"), "name": s("name"), "legalName": s("legal_name"), "country": s("country"),
        "region": s("region"), "currency": s("currency"), "legalForm": s("legal_form"),
        "taxRegistered": r.get("tax_registered").and_then(|v| v.as_i64()).unwrap_or(0) != 0,
        "taxRegistrationNumber": s("tax_registration_number"), "taxMethod": s("tax_method"),
        "taxReportingPeriod": s("tax_reporting_period"),
        "fiscalYearEndMonth": r.get("fiscal_year_end_month").and_then(|v| v.as_i64()).unwrap_or(12),
        "activeTaxpack": s("active_taxpack_id"), "isOfficialTaxpack": is_official_taxpack, "transactionCount": txs,
        "currencyLocked": txs > 0, "createdAt": s("created_at"), "updatedAt": s("updated_at"),
        "locale": locale,
        "profile": profile_of(&raw_meta),
        "workspace": workspace_of(&raw_meta),
    }))
}

/// Owner profile for the AI colleague (who to greet, what trade, the colleague's own name, onboarding done).
/// Lives in `books.metadata_json.profile`, so it syncs with the book row; no money in here.
pub const INDUSTRIES: &[&str] = &[
    "contractor", "food", "beauty", "rideshare", "services", "ecommerce", "retail", "landlord", "other",
];
pub const MONEY_CHANNELS: &[&str] = &["bank", "credit_card", "cash"];

fn profile_of(metadata_json: &str) -> Value {
    let meta: Value = serde_json::from_str(metadata_json).unwrap_or_else(|_| json!({}));
    let p = meta.get("profile").cloned().unwrap_or_else(|| json!({}));
    let s = |k: &str| p.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let verb = s("verbosity");
    json!({
        "ownerName": s("ownerName"),
        "colleagueName": s("colleagueName"),
        "address": s("address"),
        "phone": s("phone"),
        "email": s("email"),
        "industry": s("industry"),
        "tradeLabel": s("tradeLabel"),
        "timezone": s("timezone"),
        "verbosity": if verb.is_empty() { "auto".to_string() } else { verb },
        "dismissedIndustrySuggest": p.get("dismissedIndustrySuggest").and_then(|v| v.as_bool()).unwrap_or(false),
        "moneyChannels": p.get("moneyChannels").cloned().unwrap_or_else(|| json!([])),
        "onboardedAt": s("onboardedAt"),
    })
}

fn workspace_of(metadata_json: &str) -> Value {
    let meta: Value = serde_json::from_str(metadata_json).unwrap_or_else(|_| json!({}));
    let w = meta.get("workspace").cloned().unwrap_or_else(|| json!({}));
    json!({
        "pinnedCharts": w.get("pinnedCharts").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
        "savedCommands": w.get("savedCommands").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
        "learnedQueries": w.get("learnedQueries").filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({})),
        "goals": w.get("goals").filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
    })
}

fn merge_profile(meta: &mut Value, changes: &Value, now: &str) -> Result<(), CoreError> {
    let Some(obj) = changes.as_object() else {
        return Err(bad("profile must be an object", "Send { ownerName, colleagueName, industry, tradeLabel, moneyChannels, onboarded }."));
    };
    let mut profile = meta.get("profile").cloned().filter(|v| v.is_object()).unwrap_or_else(|| json!({}));
    for key in ["ownerName", "colleagueName"] {
        if let Some(v) = obj.get(key) {
            let v = v.as_str().unwrap_or("").trim().to_string();
            if v.chars().count() > 40 {
                return Err(bad(format!("{key} must be at most 40 characters"), "Use a short name."));
            }
            profile[key] = v.into();
        }
    }
    for (key, max_len) in [("address", 240usize), ("phone", 60usize), ("email", 120usize)] {
        if let Some(v) = obj.get(key) {
            let v = v.as_str().unwrap_or("").trim().to_string();
            if v.chars().count() > max_len {
                return Err(bad(format!("{key} must be at most {max_len} characters"), "Use a shorter contact value."));
            }
            profile[key] = v.into();
        }
    }
    if let Some(v) = obj.get("tradeLabel") {
        let v = v.as_str().unwrap_or("").trim().to_string();
        if v.chars().count() > 60 {
            return Err(bad("tradeLabel must be at most 60 characters", "Describe your trade in one short phrase."));
        }
        profile["tradeLabel"] = v.into();
    }
    if let Some(v) = obj.get("industry") {
        let v = v.as_str().unwrap_or("").to_string();
        if !v.is_empty() && !INDUSTRIES.contains(&v.as_str()) {
            return Err(bad(format!("industry must be one of {}", INDUSTRIES.join(", ")), "Pick the closest trade, or other."));
        }
        profile["industry"] = v.into();
    }
    if let Some(v) = obj.get("moneyChannels") {
        let list: Vec<String> = v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
        if let Some(bad_one) = list.iter().find(|c| !MONEY_CHANNELS.contains(&c.as_str())) {
            return Err(bad(format!("unknown money channel '{bad_one}'"), "Use bank, credit_card or cash."));
        }
        profile["moneyChannels"] = json!(list);
    }
    if let Some(v) = obj.get("timezone") {
        let v = v.as_str().unwrap_or("").trim().to_string();
        let ok = v.is_empty() || (v.len() <= 64 && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '+' | '-')) && !v.starts_with('/') && !v.contains(".."));
        if !ok {
            return Err(bad("timezone must be an IANA name like America/Toronto", "Use an IANA time zone such as America/Toronto, or an empty string to clear."));
        }
        profile["timezone"] = v.into();
    }
    if let Some(v) = obj.get("verbosity") {
        let v = v.as_str().unwrap_or("").trim().to_string();
        if !matches!(v.as_str(), "auto" | "guided" | "concise") {
            return Err(bad("verbosity must be auto, guided, or concise", "Use auto, guided, or concise."));
        }
        profile["verbosity"] = v.into();
    }
    if let Some(v) = obj.get("dismissedIndustrySuggest").and_then(|v| v.as_bool()) {
        profile["dismissedIndustrySuggest"] = v.into();
    }
    if obj.get("onboarded").and_then(|v| v.as_bool()) == Some(true) && profile.get("onboardedAt").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
        profile["onboardedAt"] = now.into();
    }
    meta["profile"] = profile;
    Ok(())
}

fn merge_workspace(meta: &mut Value, changes: &Value) -> Result<(), CoreError> {
    let Some(obj) = changes.as_object() else {
        return Err(bad("workspace must be an object", "Send { pinnedCharts, savedCommands, learnedQueries, goals }."));
    };
    let mut ws = meta.get("workspace").cloned().filter(|v| v.is_object()).unwrap_or_else(|| json!({}));
    if let Some(v) = obj.get("goals") {
        let Some(arr) = v.as_array() else {
            return Err(bad("workspace.goals must be an array", "Send up to 12 owner goals."));
        };
        ws["goals"] = json!(arr.iter().take(12).cloned().collect::<Vec<_>>());
    }
    if let Some(v) = obj.get("pinnedCharts") {
        let Some(arr) = v.as_array() else {
            return Err(bad("workspace.pinnedCharts must be an array", "Send up to 24 chart specs."));
        };
        ws["pinnedCharts"] = json!(arr.iter().take(24).cloned().collect::<Vec<_>>());
    }
    if let Some(v) = obj.get("savedCommands") {
        let Some(arr) = v.as_array() else {
            return Err(bad("workspace.savedCommands must be an array", "Send up to 24 slash commands."));
        };
        ws["savedCommands"] = json!(arr.iter().take(24).cloned().collect::<Vec<_>>());
    }
    if let Some(v) = obj.get("learnedQueries") {
        let Some(map) = v.as_object() else {
            return Err(bad("workspace.learnedQueries must be an object", "Send a query-to-spec map."));
        };
        let mut bounded = Map::new();
        for (k, val) in map.iter().take(100) {
            bounded.insert(k.clone(), val.clone());
        }
        ws["learnedQueries"] = Value::Object(bounded);
    }
    if let Some(v) = obj.get("reconciliation") {
        let Some(rec) = v.as_object() else {
            return Err(bad("workspace.reconciliation must be an object", "Send { clearedIds, reconciledThrough, lastImportAt }."));
        };
        let cleared: Vec<String> = rec.get("clearedIds").and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(|t| t.chars().take(80).collect::<String>())).take(5000).collect())
            .unwrap_or_default();
        let through = rec.get("reconciledThrough").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        if !through.is_empty() && !(through.len() == 10 && through.chars().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() })) {
            return Err(bad("reconciledThrough must be YYYY-MM-DD", "Use the statement end date."));
        }
        let last = rec.get("lastImportAt").and_then(|x| x.as_str()).unwrap_or("").trim().chars().take(40).collect::<String>();
        ws["reconciliation"] = json!({ "clearedIds": cleared, "reconciledThrough": through, "lastImportAt": last });
    }
    meta["workspace"] = ws;
    Ok(())
}

/// Partial update; only the provided fields change.
pub fn update_book(conn: &DbConn, book_id: &str, p: &Value, device_id: &str, now: &str) -> Result<Value, CoreError> {
    let current = get_book(conn, book_id)?;
    let text = |k: &str| p.get(k).and_then(|v| v.as_str()).map(|s| s.trim().to_string());
    let mut sets: Vec<(&str, crate::sqlite::SqlParam)> = Vec::new();

    if let Some(v) = text("name") {
        if v.is_empty() || v.chars().count() > 120 {
            return Err(bad("name must be 1–120 characters", "Give the business a short display name."));
        }
        sets.push(("name", v.into()));
    }
    if let Some(v) = text("legalName") {
        sets.push(("legal_name", v.into()));
    }
    if let Some(v) = text("country") {
        let v = v.to_uppercase();
        if v.len() != 2 || !v.chars().all(|c| c.is_ascii_uppercase()) {
            return Err(bad("country must be a 2-letter ISO code like CA or US", "Use a 2-letter country code."));
        }
        let default_pack = if matches!(v.as_str(), "CA" | "US") {
            "taxpack-2026".to_string()
        } else {
            format!("regional-{}-2026", v.to_ascii_lowercase())
        };
        sets.push(("country", v.into()));
        if text("activeTaxpack").is_none() {
            sets.push(("active_taxpack_id", default_pack.into()));
        }
    }
    if let Some(v) = text("activeTaxpack") {
        if v.is_empty() || v.len() > 64 {
            return Err(bad("activeTaxpack must be 1–64 chars", "Pass a taxpack id such as ca-us-2026."));
        }
        sets.push(("active_taxpack_id", v.into()));
    }
    if let Some(v) = text("region") {
        let v = v.to_uppercase();
        if v.len() > 8 || !v.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err(bad("region must be a short code like ON or BE", "Use the province / state code."));
        }
        sets.push(("region", v.into()));
    }
    if let Some(v) = p.get("taxRegistered").and_then(|v| v.as_bool()) {
        sets.push(("tax_registered", (v as i64).into()));
    }
    if let Some(v) = text("taxRegistrationNumber") {
        sets.push(("tax_registration_number", v.into()));
    }
    if let Some(v) = text("taxMethod") {
        if !matches!(v.as_str(), "regular" | "quick") {
            return Err(bad("taxMethod must be regular or quick", "Quick method is the CRA simplified GST/HST method."));
        }
        sets.push(("tax_method", v.into()));
    }
    if let Some(v) = text("taxReportingPeriod") {
        if !matches!(v.as_str(), "auto" | "monthly" | "quarterly" | "annual") {
            return Err(bad("taxReportingPeriod must be auto, monthly, quarterly or annual", "Use what the tax authority assigned."));
        }
        sets.push(("tax_reporting_period", v.into()));
    }
    if let Some(v) = p.get("fiscalYearEndMonth") {
        let m = v.as_i64().unwrap_or(0);
        if !(1..=12).contains(&m) {
            return Err(bad("fiscalYearEndMonth must be 1–12", "Most sole proprietors use 12 (December)."));
        }
        sets.push(("fiscal_year_end_month", m.into()));
    }
    if let Some(v) = text("currency") {
        let v = v.to_uppercase();
        if v.len() != 3 || !v.chars().all(|c| c.is_ascii_uppercase()) {
            return Err(bad("currency must be an ISO 4217 code like CAD", "Three letters."));
        }
        if v != current["currency"].as_str().unwrap_or("") && current["currencyLocked"] == true {
            return Err(CoreError::with_recovery(
                "CURRENCY_LOCKED",
                "currency cannot change after entries exist",
                "Existing amounts were recorded in the current currency; start a new book for another currency.",
                None,
            ));
        }
        sets.push(("currency", v.into()));
    }
    if p.get("profile").is_some() || p.get("workspace").is_some() || p.get("locale").is_some() {
        let raw = conn
            .query_json_rows("SELECT metadata_json FROM books WHERE id = ?", &[book_id.into()])?
            .pop()
            .and_then(|r| r.get("metadata_json").and_then(|v| v.as_str()).map(str::to_string))
            .unwrap_or_else(|| "{}".into());
        let mut meta: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
        if !meta.is_object() {
            meta = json!({});
        }
        if let Some(profile) = p.get("profile") {
            merge_profile(&mut meta, profile, now)?;
        }
        if let Some(ws) = p.get("workspace") {
            merge_workspace(&mut meta, ws)?;
        }
        if let Some(loc) = text("locale") {
            if loc.len() > 20 || !loc.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                return Err(bad("locale must be a short BCP-47 tag like en or zh-CN", "Use en, zh, or zh-CN."));
            }
            meta["locale"] = loc.into();
        }
        sets.push(("metadata_json", meta.to_string().into()));
    }
    if sets.is_empty() {
        return Ok(current);
    }
    let mut sql = String::from("UPDATE books SET ");
    let mut params: Vec<crate::sqlite::SqlParam> = Vec::new();
    for (i, (col, val)) in sets.into_iter().enumerate() {
        if i > 0 {
            sql.push_str(", ");
        }
        sql.push_str(col);
        sql.push_str(" = ?");
        params.push(val);
    }
    sql.push_str(", updated_at = ? WHERE id = ?");
    params.push(now.into());
    params.push(book_id.into());
    conn.execute(&sql, &params)?;
    record_entity_mutation(conn, book_id, "book", book_id, "upsert", device_id, now)?;
    get_book(conn, book_id)
}

const ROLES: &[&str] = &["customer", "vendor", "contractor", "employee", "contact"];
const MAX_CONTACT_METADATA_BYTES: usize = 32 * 1024;

fn parse_contact_metadata(raw: &str) -> Map<String, Value> {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn merge_contact_metadata(existing_raw: &str, p: &Value) -> Result<String, CoreError> {
    let mut meta = parse_contact_metadata(existing_raw);
    let mut metadata_set_note = false;
    if let Some(incoming) = p.get("metadata") {
        if !incoming.is_null() {
            let Some(obj) = incoming.as_object() else {
                return Err(bad(
                    "contact metadata must be a JSON object",
                    "Pass metadata as an object such as { merchantNote: '...' }.",
                ));
            };
            for (k, v) in obj {
                if k == "merchantNote" || k == "merchant_note" {
                    metadata_set_note = true;
                }
                if v.is_null() {
                    meta.remove(k);
                } else {
                    meta.insert(k.clone(), v.clone());
                }
            }
        }
    }
    if !metadata_set_note {
        if let Some(note_val) = p.get("merchantNote").or_else(|| p.get("merchant_note")) {
            if note_val.is_null() {
                meta.remove("merchantNote");
            } else if let Some(note) = note_val.as_str() {
                meta.insert("merchantNote".to_string(), Value::String(note.trim().to_string()));
            }
        }
    }
    let serialized = Value::Object(meta).to_string();
    if serialized.len() > MAX_CONTACT_METADATA_BYTES {
        return Err(bad(
            "contact metadata exceeds 32 KiB limit",
            "Keep contact notes and metadata concise.",
        ));
    }
    Ok(serialized)
}

fn contact_view(r: &Map<String, Value>) -> Value {
    let s = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let meta_map = parse_contact_metadata(&s("metadata_json"));
    let merchant_note = meta_map
        .get("merchantNote")
        .or_else(|| meta_map.get("merchant_note"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    json!({
        "id": s("id"), "name": s("name"), "role": s("role"), "email": s("email"), "phone": s("phone"),
        "address": s("address"), "region": s("region"), "taxId": s("tax_id"),
        "isContractor": r.get("is_contractor").and_then(|v| v.as_i64()).unwrap_or(0) != 0,
        "metadata": Value::Object(meta_map),
        "merchantNote": merchant_note,
        "updatedAt": s("updated_at")
    })
}

pub fn list_contacts(conn: &DbConn, book_id: &str, text: Option<&str>, role: Option<&str>) -> Result<Value, CoreError> {
    let mut sql = String::from("SELECT * FROM contacts WHERE book_id = ?");
    let mut params: Vec<crate::sqlite::SqlParam> = vec![book_id.into()];
    if let Some(t) = text.map(str::trim).filter(|t| !t.is_empty()) {
        sql.push_str(" AND (lower(name) LIKE ? OR lower(email) LIKE ? OR phone LIKE ?)");
        let like = format!("%{}%", t.to_lowercase());
        params.push(like.as_str().into());
        params.push(like.as_str().into());
        params.push(like.as_str().into());
    }
    if let Some(r) = role.filter(|r| !r.is_empty()) {
        sql.push_str(" AND role = ?");
        params.push(r.into());
    }
    sql.push_str(" ORDER BY lower(name) ASC LIMIT 500");
    let rows = conn.query_json_rows(&sql, &params)?;
    Ok(json!({ "contacts": rows.iter().map(contact_view).collect::<Vec<_>>() }))
}

/// Creates (no id) or updates (id) a contact.
pub fn upsert_contact(conn: &DbConn, book_id: &str, p: &Value, device_id: &str, now: &str) -> Result<Value, CoreError> {
    let text = |k: &str| p.get(k).and_then(|v| v.as_str()).map(|s| s.trim().to_string()).unwrap_or_default();
    let name = text("name");
    if name.is_empty() || name.chars().count() > 120 {
        return Err(bad("contact name must be 1–120 characters", "Enter the customer / vendor name."));
    }
    let role = if text("role").is_empty() { "contact".to_string() } else { text("role") };
    if !ROLES.contains(&role.as_str()) {
        return Err(bad(format!("role must be one of {}", ROLES.join(", ")), "Pick customer, vendor, contractor, employee or contact."));
    }
    let email = text("email");
    if !email.is_empty() && (!email.contains('@') || email.contains(' ')) {
        return Err(bad("email looks invalid", "Use name@example.com or leave it empty."));
    }
    let is_contractor = p.get("isContractor").and_then(|v| v.as_bool()).unwrap_or(role == "contractor");
    let id = match p.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        Some(id) => {
            let existing = conn.query_json_rows(
                "SELECT metadata_json FROM contacts WHERE id = ? AND book_id = ?",
                &[id.into(), book_id.into()],
            )?;
            let Some(existing_row) = existing.first() else {
                return Err(CoreError::not_found("CONTACT_NOT_FOUND", format!("contact '{id}' not found in this book")));
            };
            let existing_meta = existing_row
                .get("metadata_json")
                .and_then(|v| v.as_str())
                .unwrap_or("{}");
            let merged_meta = merge_contact_metadata(existing_meta, p)?;
            conn.execute(
                r#"UPDATE contacts SET name = ?, role = ?, email = ?, phone = ?, address = ?, region = ?, tax_id = ?,
                     is_contractor = ?, metadata_json = ?, updated_at = ? WHERE id = ? AND book_id = ?"#,
                &[name.as_str().into(), role.as_str().into(), email.as_str().into(), text("phone").into(), text("address").into(),
                  text("region").into(), text("taxId").into(), is_contractor.into(), merged_meta.as_str().into(), now.into(),
                  id.into(), book_id.into()],
            )?;
            id.to_string()
        }
        None => {
            let initial_meta = merge_contact_metadata("{}", p)?;
            let id = format!("{book_id}:c:{}", &crate::taxpack::sha256_hex(format!("{book_id}|{name}|{now}").as_bytes())[..12]);
            conn.execute(
                r#"INSERT INTO contacts (id, book_id, name, role, email, phone, address, region, tax_id, is_contractor,
                     geocode_json, metadata_json, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)"#,
                &[id.as_str().into(), book_id.into(), name.as_str().into(), role.as_str().into(), email.as_str().into(),
                  text("phone").into(), text("address").into(), text("region").into(), text("taxId").into(), is_contractor.into(),
                  initial_meta.as_str().into(), now.into(), now.into()],
            )?;
            id
        }
    };
    record_entity_mutation(conn, book_id, "contact", &id, "upsert", device_id, now)?;
    let mut rows = conn.query_json_rows("SELECT * FROM contacts WHERE id = ?", &[id.as_str().into()])?;
    Ok(contact_view(&rows.pop().unwrap_or_default()))
}
