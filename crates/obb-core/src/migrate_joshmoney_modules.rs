//! 用途：按已启用的模块胶囊（发票项目、发薪、固定收支、固定资产、客户地图）无损补齐 JoshMoney 历史数据。

use super::{cents, i, opt_s, rows, s, Row, LEGACY_SQL};
use crate::clients_map::address_fingerprint;
use crate::errors::CoreError;
use crate::fx_and_assets::{calculate_cca_schedule, calculate_us_section_179};
use crate::module_registry::is_module_enabled;
use crate::money::Cents;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyModulesUpgradeReport {
    pub dry_run: bool,
    pub book_id: String,
    pub contacts_enriched: usize,
    pub service_items_imported: usize,
    pub employees_imported: usize,
    pub pay_runs_imported: usize,
    pub recurring_imported: usize,
    pub bills_imported: usize,
    pub reminders_imported: usize,
    pub fixed_assets_imported: usize,
    pub contracts_imported: usize,
    pub total_imported: usize,
    pub skipped_existing: usize,
}

pub(super) fn infer_contact_roles(tables: &Value) -> HashMap<String, &'static str> {
    let mut customers = HashSet::new();
    let mut vendors = HashSet::new();
    for inv in rows(tables, "invoices") {
        if let Some(cid) = opt_s(&inv, "contact_id") {
            customers.insert(cid);
        }
    }
    for est in rows(tables, "estimates") {
        if let Some(cid) = opt_s(&est, "contact_id") {
            customers.insert(cid);
        }
    }
    for bill in rows(tables, "bills") {
        if let Some(cid) = opt_s(&bill, "vendor_contact_id") {
            vendors.insert(cid);
        }
    }
    for rec in rows(tables, "recurring_entries") {
        if let Some(cid) = opt_s(&rec, "vendor_contact_id") {
            if s(&rec, "type") == "income" {
                customers.insert(cid);
            } else {
                vendors.insert(cid);
            }
        }
    }
    let tx_types: HashMap<String, String> = rows(tables, "transactions")
        .into_iter()
        .map(|t| (s(&t, "id"), s(&t, "type")))
        .collect();
    for l in rows(tables, "transaction_lines") {
        if let Some(cid) = opt_s(&l, "vendor_contact_id") {
            if tx_types.get(&s(&l, "transaction_id")).map(String::as_str) == Some("income") {
                customers.insert(cid);
            } else {
                vendors.insert(cid);
            }
        }
    }
    let mut out = HashMap::new();
    for c in rows(tables, "contacts") {
        let cid = s(&c, "id");
        let role = if i(&c, "is_contractor") != 0 {
            "contractor"
        } else if customers.contains(&cid) {
            "customer"
        } else if vendors.contains(&cid) {
            "vendor"
        } else {
            "contact"
        };
        out.insert(cid, role);
    }
    out
}

pub(super) fn extract_geocode_map(tables: &Value, now_iso: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for g in rows(tables, "contact_geocode_cache") {
        let cid = opt_s(&g, "contact_id").unwrap_or_else(|| s(&g, "id"));
        if cid.is_empty() {
            continue;
        }
        let status = opt_s(&g, "status").unwrap_or_else(|| "miss".to_string());
        let lat = g.get("lat").and_then(|v| v.as_f64());
        let lng = g.get("lng").and_then(|v| v.as_f64());
        if status == "ok" && lat.is_some() && lng.is_some() {
            let fp = opt_s(&g, "address_fp").unwrap_or_default();
            out.insert(
                cid,
                json!({
                    "addressFp": fp,
                    "status": "ok",
                    "lat": lat,
                    "lng": lng,
                    "updatedAt": opt_s(&g, "updated_at").unwrap_or_else(|| now_iso.to_string())
                })
                .to_string(),
            );
        }
    }
    out
}

fn infer_cca_class(name: &str, report_line: &str, cost_cents: i64) -> &'static str {
    let lower = name.to_lowercase();
    if report_line == "9281"
        || lower.contains('车')
        || lower.contains("benz")
        || lower.contains("mercedes")
        || lower.contains("toyota")
        || lower.contains("ford")
        || lower.contains("honda")
        || lower.contains("truck")
        || lower.contains("van")
        || lower.contains("vehicle")
    {
        "10"
    } else if report_line == "9150"
        || lower.contains("macbook")
        || lower.contains("laptop")
        || lower.contains("computer")
        || lower.contains("电脑")
        || lower.contains("服务器")
    {
        "50"
    } else if cost_cents > 0 && cost_cents < 50_000 && (report_line == "9131" || lower.contains("tool") || lower.contains("工具")) {
        "12"
    } else {
        "8"
    }
}

/// Upgrades all currently enabled OpenBizBooks modules for `book_id` from `jm_legacy_records`
/// (optionally seeding from `source` `{ tables }` exported from `/v1/joshmoney/export`).
/// Idempotent and zero-GL-impact: historical documents are locked without double-posting.
pub fn upgrade_legacy_joshmoney_modules(
    conn: &DbConn,
    book_id: &str,
    source_opt: Option<&Value>,
    device_id: &str,
    now_iso: &str,
    dry_run: bool,
) -> Result<LegacyModulesUpgradeReport, CoreError> {
    conn.exec_batch(LEGACY_SQL)?;
    let exists = conn
        .query_i64("SELECT COUNT(*) FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or(0)
        > 0;
    if !exists {
        return Err(CoreError::not_found(
            "BOOK_NOT_FOUND",
            format!("book '{book_id}' not found"),
        ));
    }

    let mut out: Option<LegacyModulesUpgradeReport> = None;
    let work = |db: &DbConn| -> Result<LegacyModulesUpgradeReport, CoreError> {
        run_upgrade_all(db, book_id, source_opt, device_id, now_iso, dry_run)
    };
    if dry_run {
        conn.in_savepoint("obb_upgrade_all_jm_preview", false, |db| {
            out = Some(work(db)?);
            Ok(())
        })?;
    } else {
        conn.in_transaction(|db| {
            out = Some(work(db)?);
            Ok(())
        })?;
    }
    out.ok_or_else(|| CoreError::new("INTERNAL_ERROR", "upgrade produced no report"))
}

fn backfill_from_source(
    db: &DbConn,
    book_id: &str,
    source: &Value,
    device_id: &str,
    now_iso: &str,
    dry_run: bool,
) -> Result<usize, CoreError> {
    let tables = source.get("tables").unwrap_or(source);
    let legacy_tables = [
        "invoice_service_items",
        "employees",
        "pay_runs",
        "payslips",
        "recurring_entries",
        "bills",
        "book_reminders",
        "fixed_assets",
        "mileage_entries",
        "estimates",
        "estimate_lines",
    ];
    for tbl in legacy_tables {
        for (idx, r) in rows(tables, tbl).into_iter().enumerate() {
            let sid = opt_s(&r, "id").unwrap_or_else(|| format!("{idx}"));
            let sanitized = super::sanitize_legacy_row(&r);
            db.execute(
                "INSERT OR IGNORE INTO jm_legacy_records (book_id, source_table, source_id, payload_json, imported_at) VALUES (?, ?, ?, ?, ?)",
                &[
                    book_id.into(),
                    tbl.into(),
                    sid.into(),
                    Value::Object(sanitized).to_string().into(),
                    now_iso.into(),
                ],
            )?;
        }
    }

    // Backfill asset-kind transactions (`transaction_lines.book_kind == "asset"`)
    let mut lines_by_tx: HashMap<String, Vec<Row>> = HashMap::new();
    for l in rows(tables, "transaction_lines") {
        lines_by_tx.entry(s(&l, "transaction_id")).or_default().push(l);
    }
    for t in rows(tables, "transactions") {
        if !matches!(s(&t, "review_status").as_str(), "" | "confirmed") || s(&t, "type") != "expense" {
            continue;
        }
        let tid = s(&t, "id");
        let tlines = lines_by_tx.get(&tid).cloned().unwrap_or_default();
        let asset_lines: Vec<&Row> = tlines.iter().filter(|l| s(l, "book_kind") == "asset").collect();
        if asset_lines.is_empty() {
            continue;
        }
        let cost_cents: i64 = asset_lines
            .iter()
            .map(|l| cents(l, "amount") + cents(l, "tax_amount"))
            .sum();
        if cost_cents <= 0 {
            continue;
        }
        let rep_line = asset_lines
            .first()
            .map(|l| s(l, "report_line_at_entry"))
            .unwrap_or_default();
        let desc = opt_s(&t, "memo")
            .or_else(|| asset_lines.first().and_then(|l| opt_s(l, "description")))
            .unwrap_or_else(|| "Fixed Asset".to_string());
        let rec = json!({
            "id": tid,
            "name": desc,
            "cost_cents": cost_cents,
            "purchase_date": s(&t, "date").chars().take(10).collect::<String>(),
            "report_line": rep_line,
            "source_transaction_id": tid,
            "created_at": opt_s(&t, "created_at").unwrap_or_else(|| now_iso.to_string())
        });
        db.execute(
            "INSERT OR IGNORE INTO jm_legacy_records (book_id, source_table, source_id, payload_json, imported_at) VALUES (?, 'asset_transactions', ?, ?, ?)",
            &[book_id.into(), tid.into(), rec.to_string().into(), now_iso.into()],
        )?;
    }

    // Enrich contact roles & cached geocodes when contacts still have generic `'contact'` role or empty geocode
    let role_map = infer_contact_roles(tables);
    let geo_map = extract_geocode_map(tables, now_iso);
    let mut enriched = 0usize;
    let existing_contacts = db.query_json_rows(
        "SELECT id, role, address, geocode_json FROM contacts WHERE book_id = ?",
        &[book_id.into()],
    )?;
    let prefix = format!("{book_id}:c:");
    for c in existing_contacts {
        let cid = c.get("id").and_then(|v| v.as_str()).unwrap_or_default();
        let Some(jm_cid) = cid.strip_prefix(&prefix) else {
            continue;
        };
        let cur_role = c.get("role").and_then(|v| v.as_str()).unwrap_or("contact");
        let cur_addr = c.get("address").and_then(|v| v.as_str()).unwrap_or_default();
        let cur_geo = c.get("geocode_json").and_then(|v| v.as_str()).unwrap_or("{}");
        let next_role = if cur_role == "contact" {
            role_map.get(jm_cid).copied().unwrap_or("contact")
        } else {
            cur_role
        };
        let next_geo = if (cur_geo.trim().is_empty() || cur_geo.trim() == "{}") && !cur_addr.trim().is_empty() {
            if let Some(g_str) = geo_map.get(jm_cid) {
                let mut gv: Value = serde_json::from_str(g_str).unwrap_or_else(|_| json!({}));
                if let Some(o) = gv.as_object_mut() {
                    if o.get("addressFp").and_then(|v| v.as_str()).unwrap_or_default().is_empty() {
                        o.insert("addressFp".into(), json!(address_fingerprint(cur_addr)));
                    }
                }
                Some(gv.to_string())
            } else {
                None
            }
        } else {
            None
        };

        if next_role != cur_role || next_geo.is_some() {
            let final_geo = next_geo.as_deref().unwrap_or(cur_geo);
            db.execute(
                "UPDATE contacts SET role = ?, geocode_json = ?, updated_at = ? WHERE id = ? AND book_id = ?",
                &[
                    next_role.into(),
                    final_geo.into(),
                    now_iso.into(),
                    cid.into(),
                    book_id.into(),
                ],
            )?;
            if !dry_run {
                record_entity_mutation(db, book_id, "contact", cid, "upsert", device_id, now_iso)?;
            }
            enriched += 1;
        }
    }
    Ok(enriched)
}

pub(super) fn load_legacy_table(db: &DbConn, book_id: &str, table: &str) -> Result<Vec<(String, Row)>, CoreError> {
    let rows = db.query_json_rows(
        "SELECT source_id, payload_json FROM jm_legacy_records WHERE book_id = ? AND source_table = ? ORDER BY source_id ASC",
        &[book_id.into(), table.into()],
    )?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let sid = s(&r, "source_id");
            let obj = serde_json::from_str::<Value>(&s(&r, "payload_json"))
                .ok()
                .and_then(|v| v.as_object().cloned())
                .unwrap_or_default();
            (sid, obj)
        })
        .collect())
}

pub(super) fn doc_exists(db: &DbConn, book_id: &str, doc_id: &str) -> Result<bool, CoreError> {
    Ok(db
        .query_i64(
            "SELECT COUNT(*) FROM jm_module_docs WHERE id = ? AND book_id = ?",
            &[doc_id.into(), book_id.into()],
        )?
        .unwrap_or(0)
        > 0)
}

fn run_upgrade_all(
    db: &DbConn,
    book_id: &str,
    source_opt: Option<&Value>,
    device_id: &str,
    now_iso: &str,
    dry_run: bool,
) -> Result<LegacyModulesUpgradeReport, CoreError> {
    let mut rep = LegacyModulesUpgradeReport {
        dry_run,
        book_id: book_id.to_string(),
        ..Default::default()
    };

    if let Some(src) = source_opt {
        rep.contacts_enriched = backfill_from_source(db, book_id, src, device_id, now_iso, dry_run)?;
    }

    let book_meta = db
        .query_json_rows(
            "SELECT country, region, currency FROM books WHERE id = ?",
            &[book_id.into()],
        )?
        .into_iter()
        .next()
        .unwrap_or_default();
    let country = opt_s(&book_meta, "country").unwrap_or_else(|| "CA".to_string()).to_uppercase();
    let region = opt_s(&book_meta, "region").unwrap_or_else(|| "ON".to_string()).to_uppercase();
    let currency = opt_s(&book_meta, "currency").unwrap_or_else(|| "CAD".to_string());
    let today = now_iso.chars().take(10).collect::<String>();

    // 1. mod-invoicing -> invoice_service_items
    if is_module_enabled(db, book_id, "mod-invoicing")? {
        let mut items = load_legacy_table(db, book_id, "invoice_service_items")?;
        items.sort_by(|a, b| i(&b.1, "pick_count").cmp(&i(&a.1, "pick_count")).then_with(|| a.0.cmp(&b.0)));
        for (seq, (sid, rec)) in items.into_iter().enumerate() {
            let doc_id = format!("jm-svc:{sid}");
            if doc_exists(db, book_id, &doc_id)? {
                rep.skipped_existing += 1;
                continue;
            }
            let name = opt_s(&rec, "name").unwrap_or_else(|| "Service Item".to_string());
            let unit_cents = cents(&rec, "unit_price").max(0);
            let doc_num = format!("SVC-JM-{:04}", seq + 1);
            let created_at = opt_s(&rec, "created_at").unwrap_or_else(|| now_iso.to_string());
            let doc_date = created_at.chars().take(10).collect::<String>();
            let doc_date = if doc_date.len() == 10 { doc_date } else { today.clone() };
            let payload = json!({
                "name": name,
                "unitPriceCents": unit_cents,
                "defaultNote": opt_s(&rec, "default_note").unwrap_or_default(),
                "pickCount": i(&rec, "pick_count").max(0),
                "importedFrom": "joshmoney",
                "sourceTable": "invoice_service_items",
                "sourceId": sid,
                "legacyRecord": Value::Object(rec)
            });
            db.execute(
                r#"INSERT INTO jm_module_docs
                   (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                    doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
                    currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
                   VALUES (?, ?, 'mod-invoicing', 'service_item', ?, 'issued', 0, 0, ?, NULL, NULL, ?, 0, ?, 0, ?, ?, NULL, NULL, ?, ?, ?)"#,
                &[
                    doc_id.as_str().into(),
                    book_id.into(),
                    doc_num.as_str().into(),
                    doc_date.into(),
                    unit_cents.into(),
                    unit_cents.into(),
                    currency.as_str().into(),
                    format!("Service {doc_num} · {name}").into(),
                    payload.to_string().into(),
                    created_at.into(),
                    now_iso.into(),
                ],
            )?;
            if !dry_run {
                record_entity_mutation(db, book_id, "module_doc", &doc_id, "upsert", device_id, now_iso)?;
            }
            rep.service_items_imported += 1;
        }
    }

    // 2. mod-recurring -> recurring_entries, bills, book_reminders
    if is_module_enabled(db, book_id, "mod-recurring")? {
        let r = super::recurring::run_upgrade_recurring(db, book_id, device_id, now_iso, dry_run)?;
        rep.recurring_imported = r.recurring_imported;
        rep.bills_imported = r.bills_imported;
        rep.reminders_imported = r.reminders_imported;
        rep.skipped_existing += r.skipped_existing;
    }

    // 3. mod-payroll -> employees + pay_runs (with payslips)
    if is_module_enabled(db, book_id, "mod-payroll")? {
        let (emps, runs, skipped) = super::payroll::run_upgrade_payroll(
            db, book_id, &country, &region, &currency, &today, device_id, now_iso, dry_run,
        )?;
        rep.employees_imported = emps;
        rep.pay_runs_imported = runs;
        rep.skipped_existing += skipped;
    }

    // 4. mod-assets -> fixed_assets + asset-kind ledger entries
    if is_module_enabled(db, book_id, "mod-assets")? {
        let reg_assets = load_legacy_table(db, book_id, "fixed_assets")?;
        let mut materialized_txs = HashSet::new();
        let mut candidates: Vec<(String, String, i64, String, Option<String>, Option<i64>, Option<String>, String, Value)> = Vec::new();

        for (sid, rec) in reg_assets {
            let src_tx = opt_s(&rec, "source_transaction_id");
            if let Some(ref tid) = src_tx {
                materialized_txs.insert(tid.clone());
            }
            let cost_cents = cents(&rec, "cost");
            if cost_cents <= 0 {
                continue;
            }
            let name = opt_s(&rec, "name").unwrap_or_else(|| "Fixed Asset".to_string());
            let pdate = opt_s(&rec, "purchase_date")
                .map(|d| d.chars().take(10).collect::<String>())
                .filter(|d| d.len() == 10)
                .unwrap_or_else(|| today.clone());
            let disp_date = opt_s(&rec, "disposed_at").map(|d| d.chars().take(10).collect::<String>());
            let disp_cents = rec.get("disposal_amount").filter(|v| !v.is_null()).map(|_| cents(&rec, "disposal_amount"));
            let created_at = opt_s(&rec, "created_at").unwrap_or_else(|| now_iso.to_string());
            candidates.push((
                format!("jm-ast:{sid}"),
                name,
                cost_cents,
                pdate,
                disp_date,
                disp_cents,
                src_tx.map(|t| format!("jm:{t}")),
                String::new(),
                json!({ "sourceTable": "fixed_assets", "sourceId": sid, "createdAt": created_at, "raw": rec }),
            ));
        }

        // Asset-kind transactions archived in jm_legacy_records (`asset_transactions`)
        for (sid, rec) in load_legacy_table(db, book_id, "asset_transactions")? {
            if materialized_txs.contains(&sid) {
                continue;
            }
            materialized_txs.insert(sid.clone());
            let cost_cents = rec.get("cost_cents").and_then(|v| v.as_i64()).unwrap_or_else(|| cents(&rec, "cost"));
            if cost_cents <= 0 {
                continue;
            }
            let name = opt_s(&rec, "name").unwrap_or_else(|| "Fixed Asset".to_string());
            let pdate = opt_s(&rec, "purchase_date")
                .filter(|d| d.len() == 10)
                .unwrap_or_else(|| today.clone());
            let rep_line = s(&rec, "report_line");
            candidates.push((
                format!("jm-ast:tx:{sid}"),
                name,
                cost_cents,
                pdate,
                None,
                None,
                Some(format!("jm:{sid}")),
                rep_line,
                json!({ "sourceTable": "transactions", "sourceId": sid, "raw": rec }),
            ));
        }

        // Also scan posted transactions in SQLite carrying `"bookKind":"asset"` in provenance_json
        let prov_txs = db.query_json_rows(
            "SELECT id, date, memo, total_cents, created_at, provenance_json FROM transactions WHERE book_id = ? AND status = 'posted' AND provenance_json LIKE '%\"bookKind\":\"asset\"%'",
            &[book_id.into()],
        )?;
        for tx in prov_txs {
            let full_tid = s(&tx, "id");
            let raw_tid = full_tid.strip_prefix("jm:").unwrap_or(&full_tid).to_string();
            if materialized_txs.contains(&raw_tid) {
                continue;
            }
            materialized_txs.insert(raw_tid.clone());
            let cost_cents = tx.get("total_cents").and_then(|v| v.as_i64()).unwrap_or(0);
            if cost_cents <= 0 {
                continue;
            }
            let name = opt_s(&tx, "memo").unwrap_or_else(|| "Fixed Asset".to_string());
            let pdate = s(&tx, "date").chars().take(10).collect::<String>();
            candidates.push((
                format!("jm-ast:tx:{raw_tid}"),
                name,
                cost_cents,
                pdate,
                None,
                None,
                Some(full_tid),
                String::new(),
                json!({ "sourceTable": "transactions", "sourceId": raw_tid }),
            ));
        }

        let valid_txs: HashSet<String> = db
            .query_json_rows("SELECT id FROM transactions WHERE book_id = ?", &[book_id.into()])?
            .into_iter()
            .filter_map(|r| r.get("id").and_then(|v| v.as_str()).map(String::from))
            .collect();

        for (seq, (doc_id, name, cost_cents, pdate, disp_date, disp_cents, linked_tx, rep_line, meta)) in
            candidates.into_iter().enumerate()
        {
            if doc_exists(db, book_id, &doc_id)? {
                rep.skipped_existing += 1;
                continue;
            }
            let doc_num = format!("AST-JM-{:04}", seq + 1);
            let pyear: i32 = pdate.get(0..4).and_then(|y| y.parse().ok()).unwrap_or(2026);
            let method = if country == "US" { "section179" } else { "cca" };
            let (cca_class, schedule_val, sec179_val, y1_ded) = if method == "cca" {
                let cls = infer_cca_class(&name, &rep_line, cost_cents);
                let sched = calculate_cca_schedule(cost_cents, cls, pyear, 5, true)?;
                let y1 = sched.schedule.first().map(|r| r.cca_deduction_cents).unwrap_or(0);
                (Some(cls.to_string()), serde_json::to_value(&sched).unwrap_or_default(), Value::Null, y1)
            } else {
                let s179 = calculate_us_section_179(cost_cents, 10_000, cost_cents)?;
                let y1 = s179.deductible_year1_cents;
                (None, Value::Null, serde_json::to_value(&s179).unwrap_or_default(), y1)
            };
            let status = if disp_date.is_some() { "archived" } else { "issued" };
            let posted_tx = linked_tx.filter(|t| valid_txs.contains(t));
            let payload = json!({
                "name": name,
                "purchaseDate": pdate,
                "costCents": cost_cents,
                "depreciationMethod": method,
                "ccaClass": cca_class,
                "halfYearRule": method == "cca",
                "businessUseBps": 10_000,
                "salvageValueCents": 0,
                "disposalDate": disp_date,
                "disposalAmountCents": disp_cents,
                "postAcquisition": false,
                "assetAccount": "1500",
                "paymentAccount": "1000",
                "schedule": schedule_val,
                "section179": sec179_val,
                "year1DeductionCents": y1_ded,
                "importedFrom": "joshmoney",
                "historical": true,
                "legacyMeta": meta
            });
            db.execute(
                r#"INSERT INTO jm_module_docs
                   (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                    doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
                    currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
                   VALUES (?, ?, 'mod-assets', 'fixed_asset', ?, ?, 1, 0, ?, NULL, NULL, ?, 0, ?, ?, ?, ?, NULL, ?, ?, ?, ?)"#,
                &[
                    doc_id.as_str().into(),
                    book_id.into(),
                    doc_num.as_str().into(),
                    status.into(),
                    pdate.as_str().into(),
                    cost_cents.into(),
                    cost_cents.into(),
                    cost_cents.into(),
                    currency.as_str().into(),
                    format!("Fixed Asset {doc_num} · {name} · ${}", Cents(cost_cents).to_fixed2()).into(),
                    posted_tx.as_deref().into(),
                    payload.to_string().into(),
                    now_iso.into(),
                    now_iso.into(),
                ],
            )?;
            if !dry_run {
                record_entity_mutation(db, book_id, "module_doc", &doc_id, "upsert", device_id, now_iso)?;
            }
            rep.fixed_assets_imported += 1;
        }
    }

    // 5. mod-contracts -> estimates + estimate_lines
    if is_module_enabled(db, book_id, "mod-contracts")? {
        let mut est_lines: HashMap<String, Vec<Row>> = HashMap::new();
        for (_, l) in load_legacy_table(db, book_id, "estimate_lines")? {
            est_lines.entry(s(&l, "estimate_id")).or_default().push(l);
        }
        for (sid, est) in load_legacy_table(db, book_id, "estimates")? {
            let doc_id = format!("jm-ctr:{sid}");
            if doc_exists(db, book_id, &doc_id)? {
                rep.skipped_existing += 1;
                continue;
            }
            let cid = opt_s(&est, "contact_id").map(|c| format!("{book_id}:c:{c}"));
            let cname = cid
                .as_deref()
                .and_then(|id| db.query_string("SELECT name FROM contacts WHERE id = ?", &[id.into()]).ok().flatten())
                .unwrap_or_else(|| "客户".into());
            let sub_c = cents(&est, "subtotal");
            let tax_c = cents(&est, "tax_total");
            let tot_c = cents(&est, "total");
            let status = if s(&est, "status") == "draft" { "draft" } else { "issued" };
            let lines: Vec<Value> = est_lines
                .get(&sid)
                .cloned()
                .unwrap_or_default()
                .iter()
                .map(|l| json!({
                    "description": s(l, "description"),
                    "quantity": super::f(l, "quantity"),
                    "unitPriceCents": cents(l, "unit_price"),
                    "amountCents": cents(l, "line_total"),
                    "taxRateBps": 0
                }))
                .collect();
            let doc_num = opt_s(&est, "estimate_number").unwrap_or_else(|| format!("CTR-JM-{}", sid.chars().take(4).collect::<String>()));
            let ddate = opt_s(&est, "issue_date").map(|d| d.chars().take(10).collect::<String>()).filter(|d| d.len() == 10).unwrap_or_else(|| today.clone());
            let due = opt_s(&est, "valid_until").map(|d| d.chars().take(10).collect::<String>()).filter(|d| d.len() == 10);
            let payload = json!({
                "customerName": cname,
                "title": format!("{cname} 合同/报价"),
                "lines": lines,
                "terms": opt_s(&est, "notes").unwrap_or_default(),
                "convertedInvoiceId": opt_s(&est, "converted_invoice_id"),
                "importedFrom": "joshmoney",
                "sourceTable": "estimates",
                "sourceId": sid
            });
            db.execute(
                r#"INSERT INTO jm_module_docs
                   (id, book_id, module_id, doc_type, doc_number, status, is_locked, issued_version,
                    doc_date, due_date, contact_id, subtotal_cents, tax_cents, total_cents, paid_cents,
                    currency, summary, drive_file_id, posted_transaction_id, payload_json, created_at, updated_at)
                   VALUES (?, ?, 'mod-contracts', 'contract', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?, ?)"#,
                &[
                    doc_id.as_str().into(),
                    book_id.into(),
                    doc_num.as_str().into(),
                    status.into(),
                    (status != "draft").into(),
                    ddate.as_str().into(),
                    due.as_deref().into(),
                    cid.as_deref().into(),
                    sub_c.into(),
                    tax_c.into(),
                    tot_c.into(),
                    currency.as_str().into(),
                    format!("Contract {doc_num} · {cname}").into(),
                    payload.to_string().into(),
                    now_iso.into(),
                    now_iso.into(),
                ],
            )?;
            if !dry_run {
                record_entity_mutation(db, book_id, "module_doc", &doc_id, "upsert", device_id, now_iso)?;
            }
            rep.contracts_imported += 1;
        }
    }

    rep.total_imported = rep.service_items_imported
        + rep.employees_imported
        + rep.pay_runs_imported
        + rep.recurring_imported
        + rep.bills_imported
        + rep.reminders_imported
        + rep.fixed_assets_imported
        + rep.contracts_imported;
    Ok(rep)
}
