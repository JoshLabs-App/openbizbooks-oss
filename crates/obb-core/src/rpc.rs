//! 用途：微内核统一 JSON RPC 调度入口（invoke_json）、SQLite 连接池托管与无状态算税/算薪/键盘路由。

use crate::errors::CoreError;
use crate::fx_and_assets::{
    calculate_cca_schedule, calculate_us_section_179, mul_bps_cents, preview_fx_settlement,
    rate_to_micros,
};
use crate::ledger_db::bootstrap_database;
use crate::money::{
    evaluate_keypad_expression, tax_from_excluded_cents, tax_from_included_cents, Cents,
};
use crate::payroll_engine::{calculate_payroll, map_breakdown_to_payslip, PayrollRequest};
use crate::sqlite::DbConn;
use crate::tax_engine::{calc_mileage_deduction_with_schedule, calculate_sales_tax, get_mileage_schedule_on};
use crate::taxpack::{active_taxpack, hot_swap_taxpack, TaxPackSignature};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Deserialize)]
struct RpcRequest {
    method: String,
    #[serde(default)]
    params: Value,
}

struct CachedConn {
    file_id: Option<(u64, u64)>,
    conn: DbConn,
}

static DB_POOL: OnceLock<Mutex<HashMap<String, CachedConn>>> = OnceLock::new();

#[cfg(unix)]
fn current_file_id(path: &str) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
}

#[cfg(not(unix))]
fn current_file_id(_path: &str) -> Option<(u64, u64)> {
    None
}

fn resolve_error_locale(db_path: Option<&str>, raw_request: &str) -> Option<String> {
    let req_val: Value = serde_json::from_str(raw_request).ok()?;
    let p = req_val.get("params")?;
    if let Some(loc) = p
        .get("locale")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(loc.to_string());
    }
    let book_id = p
        .get("bookId")
        .or_else(|| p.get("entry").and_then(|e| e.get("bookId")))
        .or_else(|| p.get("doc").and_then(|d| d.get("bookId")))
        .or_else(|| p.get("proposal").and_then(|pr| pr.get("bookId")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let path = db_path.map(str::trim).filter(|s| !s.is_empty())?;
    if path == ":memory:" || path.starts_with("file::memory:") {
        return None;
    }
    let pool = DB_POOL.get()?;
    let guard = pool.lock().ok()?;
    let cached = guard.get(path)?;
    let raw_meta = cached
        .conn
        .query_string(
            "SELECT metadata_json FROM books WHERE id = ?",
            &[book_id.into()],
        )
        .ok()??;
    let meta: Value = serde_json::from_str(&raw_meta).ok()?;
    meta.get("locale")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn format_rpc_error(err: &CoreError, locale: Option<&str>) -> (String, Value) {
    let Some(loc) = locale else {
        return (
            err.message.clone(),
            serde_json::to_value(err).unwrap_or(Value::Null),
        );
    };
    let (loc_msg, loc_hint) = err.localized_message(loc);
    let mut obj = serde_json::Map::new();
    obj.insert("code".into(), json!(err.code));
    obj.insert("message".into(), json!(loc_msg));
    if let Some(h) = loc_hint {
        obj.insert("recoveryHint".into(), json!(h));
    }
    if let Some(t) = &err.suggested_tool {
        obj.insert("suggestedTool".into(), json!(t));
    }
    if let Some(f) = &err.failed_step {
        obj.insert("failedStep".into(), f.clone());
    }
    obj.insert("locale".into(), json!(loc));
    if loc_msg != err.message {
        obj.insert("rawMessage".into(), json!(err.message));
    }
    (loc_msg, Value::Object(obj))
}

pub fn invoke_json(db_path: Option<&str>, raw_request: &str) -> String {
    match handle_request(db_path, raw_request) {
        Ok(data) => serde_json::to_string(&json!({ "ok": true, "data": data }))
            .unwrap_or_else(|e| format!("{{\"ok\":false,\"error\":\"serialize failed: {e}\"}}")),
        Err(err) => {
            let locale = resolve_error_locale(db_path, raw_request);
            let (msg, detail) = format_rpc_error(&err, locale.as_deref());
            serde_json::to_string(&json!({
                "ok": false,
                "error": msg,
                "errorDetail": detail
            }))
            .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"internal error\"}".to_string())
        }
    }
}

/// Exports the pooled database at `path` as SQLite file bytes.
pub fn export_db(path: &str) -> Result<Vec<u8>, CoreError> {
    with_bootstrapped(Some(path), |conn| conn.serialize())
}

/// Replaces the pooled database at `path` with `bytes` (then re-applies the kernel schema,
/// which is idempotent, so older snapshots gain new tables/triggers).
pub fn import_db(path: &str, bytes: &[u8]) -> Result<(), CoreError> {
    with_bootstrapped(Some(path), |conn| {
        conn.deserialize(bytes)?;
        bootstrap_database(conn)
    })
}

pub(crate) fn with_bootstrapped<T, F: FnOnce(&DbConn) -> Result<T, CoreError>>(
    db_path: Option<&str>,
    f: F,
) -> Result<T, CoreError> {
    let path = db_path
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| CoreError::invalid_input("db_path required for stateful operation"))?;

    if path == ":memory:" || path.starts_with("file::memory:") {
        let conn = DbConn::open(path)?;
        bootstrap_database(&conn)?;
        return f(&conn);
    }

    let pool = DB_POOL.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = pool
        .lock()
        .map_err(|_| CoreError::new("INTERNAL_ERROR", "db pool poisoned"))?;
    let cur_id = current_file_id(path);
    // WASM has no other process touching the database (memory VFS), so a cached connection is
    // always current; reopening would rebuild the schema on every call.
    let needs_reopen = match guard.get(path) {
        Some(_) if cfg!(target_arch = "wasm32") => false,
        Some(cached) => cached.file_id != cur_id || cur_id.is_none(),
        None => true,
    };
    if needs_reopen {
        guard.remove(path);
        let conn = DbConn::open(path)?;
        bootstrap_database(&conn)?;
        let fid = current_file_id(path);
        guard.insert(path.to_string(), CachedConn { file_id: fid, conn });
    }
    let cached = guard
        .get(path)
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "failed to access cached db"))?;
    f(&cached.conn)
}

pub(crate) fn req_str<'a>(p: &'a Value, key: &str) -> Result<&'a str, CoreError> {
    p.get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| CoreError::invalid_input(format!("missing params.{key}")))
}

pub(crate) fn req_i64(p: &Value, key: &str) -> Result<i64, CoreError> {
    p.get(key)
        .and_then(|v| v.as_i64())
        .ok_or_else(|| CoreError::invalid_input(format!("missing integer params.{key}")))
}

fn handle_request(db_path: Option<&str>, raw_request: &str) -> Result<Value, CoreError> {
    let req: RpcRequest = serde_json::from_str(raw_request)
        .map_err(|e| CoreError::invalid_input(format!("invalid RPC JSON: {e}")))?;
    let p = &req.params;
    // P0-6 直写 RPC 白名单：外部身份只进只读/提议面，直写面仅老板本机宿主。
    crate::rpc_gate::gate_rpc(&req.method, p)?;

    match req.method.as_str() {
        // -------------------------------------------------------------------
        // Stateless Math / Tax / Payroll / Keypad Calls (0 DB I/O)
        // -------------------------------------------------------------------
        "core.info" => {
            let pack = active_taxpack();
            Ok(json!({
                "product": "OpenBizBooks",
                "mcpNamespace": "openbizbooks",
                "coreVersion": env!("CARGO_PKG_VERSION"),
                "taxpackId": pack.pack_id,
                "taxpackVersion": pack.version,
                "taxpackOfficial": pack.is_official,
                "singleUserMode": true
            }))
        }

        // P0-6：owner-only（门禁）+ 官方 Ed25519 签名必填，自制包自称官方被拒。
        "taxpack.hotSwap" => {
            let raw_pack = req_str(p, "json")?;
            let sha = p.get("sha256").and_then(|v| v.as_str());
            let signature: Option<TaxPackSignature> = match p.get("signature") {
                Some(v) if !v.is_null() => Some(
                    serde_json::from_value(v.clone()).map_err(|e| {
                        CoreError::invalid_input(format!("invalid params.signature: {e}"))
                    })?,
                ),
                _ => None,
            };
            let activated = hot_swap_taxpack(raw_pack, sha, signature.as_ref())?;
            Ok(json!({ "activated": activated, "official": true }))
        }

        "keypad.evaluate" => {
            let expr = p.get("expression").and_then(|v| v.as_str()).unwrap_or("");
            let cents = evaluate_keypad_expression(expr);
            Ok(json!({
                "valid": cents.is_some(),
                "cents": cents.map(|c| c.0),
                "dollars": cents.map(|c| c.to_dollars()),
                "display": cents.map(|c| c.to_fixed2())
            }))
        }

        "entry.computeTax" => {
            let amount =
                Cents::from_dollars(p.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0));
            let rate = p.get("rate").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let gross = p
                .get("amountIsGross")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let entry_type = p.get("type").and_then(|v| v.as_str()).unwrap_or("expense");
            let gst_reg = p
                .get("gstRegistered")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let itc_elig = p
                .get("itcEligible")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let explicit_tax = p
                .get("explicitTaxCents")
                .and_then(|v| v.as_i64())
                .or_else(|| {
                    p.get("taxAmount")
                        .and_then(|v| v.as_f64())
                        .filter(|x| x.is_finite() && *x >= 0.0)
                        .map(|x| Cents::from_dollars(x).0)
                });

            let raw_tax = if let Some(tc) = explicit_tax {
                Cents(tc.max(0))
            } else if gross {
                tax_from_included_cents(amount, rate)
            } else {
                tax_from_excluded_cents(amount, rate)
            };
            let net_amount = if gross {
                Cents((amount.0 - raw_tax.0).max(0))
            } else {
                amount
            };
            let gross_amount = Cents(net_amount.0 + raw_tax.0);
            // Split by component when the caller names a CA province, so the
            // preview matches posting: ITC only GST/HST, QST ITR, PST in cost,
            // meals at mealsPercent. Without a province the legacy single-tax
            // behaviour applies (meals still honoured when supplied).
            let meals_percent = p.get("mealsPercent").and_then(|v| v.as_i64()).unwrap_or(100);
            let country = p.get("country").and_then(|v| v.as_str()).unwrap_or("");
            let region = p
                .get("region")
                .or_else(|| p.get("province"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let components = if country.eq_ignore_ascii_case("CA") && !region.trim().is_empty() {
                crate::sales_tax::ca_province_components(region)?
            } else if !region.trim().is_empty() && country.is_empty() {
                crate::sales_tax::ca_province_components(region)?
            } else {
                vec![crate::sales_tax::TaxComponentSpec2 {
                    tax_type: "SALES_TAX".to_string(),
                    rate,
                }]
            };
            let effective_rate = if explicit_tax.is_some() && net_amount.0 > 0 {
                raw_tax.0 as f64 / net_amount.0 as f64
            } else {
                rate
            };
            let allocated = crate::sales_tax::allocate_tax_cents_for_rate(
                raw_tax.0,
                &components,
                effective_rate,
            );
            let (mut itc_cents, mut itr_cents, mut cost_tax_cents) = (0i64, 0i64, 0i64);
            let mut component_rows = Vec::new();
            for (spec, cents) in components.iter().zip(allocated.iter()) {
                let recoverable = if entry_type == "expense" {
                    let (_, code, rec) = crate::sales_tax::recoverable_part(
                        &spec.tax_type,
                        *cents,
                        gst_reg,
                        itc_elig,
                        meals_percent,
                    );
                    if code == "ITR" {
                        itr_cents += rec;
                    } else {
                        itc_cents += rec;
                    }
                    rec
                } else {
                    0
                };
                cost_tax_cents += cents - recoverable;
                component_rows.push(json!({
                    "type": spec.tax_type,
                    "rate": spec.rate,
                    "cents": cents,
                    "recoverableCents": recoverable,
                    "costCents": cents - recoverable,
                }));
            }
            // Legacy fields: storedTax = tax staying in cost (expense) or the
            // full collected tax (income); storedItc = GST/HST ITC only.
            let tax_cents = if entry_type == "expense" {
                Cents(cost_tax_cents)
            } else {
                raw_tax
            };
            Ok(json!({
                "netCents": net_amount.0,
                "netDollars": net_amount.to_dollars(),
                "grossCents": gross_amount.0,
                "grossDollars": gross_amount.to_dollars(),
                "lineTaxCents": raw_tax.0,
                "lineTaxDollars": raw_tax.to_dollars(),
                "storedTaxCents": tax_cents.0,
                "storedItcCents": itc_cents,
                "storedItrCents": itr_cents,
                "storedCostTaxCents": cost_tax_cents,
                "storedTaxDollars": tax_cents.to_dollars(),
                "storedItcDollars": Cents(itc_cents).to_dollars(),
                "components": component_rows
            }))
        }

        "migrate.joshmoney" => with_bootstrapped(db_path, |conn| {
            let book_id = req_str(p, "bookId")?;
            let source = p.get("source").cloned().unwrap_or(Value::Null);
            let dry_run = p.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(true);
            let device_id = p.get("deviceId").and_then(|v| v.as_str()).unwrap_or("local");
            let now = p.get("now").and_then(|v| v.as_str()).unwrap_or("2026-11-21T00:00:00Z");
            let report = crate::migrate_joshmoney::migrate_joshmoney_book(conn, book_id, &source, device_id, now, dry_run)?;
            Ok(serde_json::to_value(report).unwrap_or_default())
        }),

        "taxpack.validateRegional" => {
            let raw = req_str(p, "raw")?;
            let (capsule, v) = crate::capsule_loader::regional_pack_capsule(raw)?;
            Ok(json!({ "validated": v, "capsule": capsule }))
        }

        "golden.eval" => {
            let file = p.get("file").and_then(|v| v.as_str()).unwrap_or("");
            let func = p.get("fn").and_then(|v| v.as_str()).unwrap_or("");
            let input = p.get("input").cloned().unwrap_or(Value::Null);
            crate::golden_eval::eval_golden_case(file, func, &input)
        }

        "tax.salesTax" => {
            let subtotal = p.get("subtotal").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let province = p.get("province").and_then(|v| v.as_str()).unwrap_or("ON");
            let pack = active_taxpack();
            Ok(serde_json::to_value(calculate_sales_tax(subtotal, province, &pack)?).unwrap())
        }

        "mileage.calculate" => {
            let country = p.get("country").and_then(|v| v.as_str()).unwrap_or("CA");
            let year = p.get("year").and_then(|v| v.as_i64()).unwrap_or(2026) as i32;
            let province = p.get("province").and_then(|v| v.as_str());
            let distance = p.get("distance").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let prior_ytd = p.get("priorYtd").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let pack = active_taxpack();
            // 可选 `date`（行程日期）：美国年内改过费率时按日期分段取（2026-07-01 起 0.76）；不传则用全年费率。
            let trip_date = p.get("date").and_then(|v| v.as_str());
            // 体检 H3：税表年份护栏（只提示不拦截）。`today` 可由调用方注入，缺省读内核时钟。
            let subject_date = trip_date.map(String::from).unwrap_or_else(|| format!("{year:04}-01-01"));
            let warning = crate::tax_year_guard::year_warning(
                "mileage",
                crate::tax_year_guard::mileage_table_year(&pack.mileage),
                Some(&subject_date),
                p.get("today").and_then(|v| v.as_str()),
            );
            let mut out = if p.get("scheduleOnly").and_then(|v| v.as_bool()) == Some(true) {
                serde_json::to_value(get_mileage_schedule_on(country, year, province, trip_date, &pack)).unwrap()
            } else {
                serde_json::to_value(calc_mileage_deduction_with_schedule(
                    distance,
                    prior_ytd,
                    get_mileage_schedule_on(country, year, province, trip_date, &pack),
                ))
                .unwrap()
            };
            if let (Some(w), Some(obj)) = (warning, out.as_object_mut()) {
                obj.insert("yearWarning".to_string(), w);
            }
            Ok(out)
        }

        "payroll.calculate" => {
            let other_ded = p
                .get("otherDeduction")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let req_val = p.get("req").cloned().unwrap_or_else(|| p.clone());
            let payroll_req: PayrollRequest = serde_json::from_value(req_val)
                .map_err(|e| CoreError::invalid_input(format!("invalid PayrollRequest: {e}")))?;
            let breakdown = calculate_payroll(&payroll_req);
            let payslip = map_breakdown_to_payslip(&breakdown, other_ded);
            // 体检 H3：税表年份护栏（只提示不拦截）。`today` 可由调用方注入，缺省读内核时钟。
            let region = payroll_req
                .state
                .as_deref()
                .or(payroll_req.province.as_deref())
                .unwrap_or(if payroll_req.country.eq_ignore_ascii_case("US") { "CA" } else { "ON" });
            let warning = crate::tax_year_guard::payroll_year_warning(
                &active_taxpack().payroll,
                &payroll_req.country,
                region,
                Some(&payroll_req.pay_date),
                p.get("today").and_then(|v| v.as_str()),
            );
            let mut out = json!({
                "breakdown": breakdown,
                "payslip": payslip
            });
            if let Some(w) = warning {
                out["yearWarning"] = w;
            }
            Ok(out)
        }
        "fx.settlementPreview" => {
            let foreign_cents = if let Some(c) = p.get("foreignCents").and_then(|v| v.as_i64()) {
                c
            } else if let Some(amt) = p.get("foreignAmount").and_then(|v| v.as_f64()) {
                Cents::from_dollars(amt).0
            } else {
                return Err(CoreError::invalid_input(
                    "missing integer params.foreignCents (or params.foreignAmount)",
                ));
            };
            let invoice_rate_micros = if let Some(m) = p.get("invoiceRateMicros").and_then(|v| v.as_i64()) {
                m
            } else if let Some(r) = p.get("invoiceRate").and_then(|v| v.as_f64()) {
                rate_to_micros(r)?
            } else {
                return Err(CoreError::invalid_input(
                    "missing params.invoiceRateMicros (or params.invoiceRate)",
                ));
            };
            let settlement_rate_micros = if let Some(m) = p.get("settlementRateMicros").and_then(|v| v.as_i64()) {
                m
            } else if let Some(r) = p.get("settlementRate").and_then(|v| v.as_f64()) {
                rate_to_micros(r)?
            } else {
                return Err(CoreError::invalid_input(
                    "missing params.settlementRateMicros (or params.settlementRate)",
                ));
            };
            let foreign_currency = p
                .get("foreignCurrency")
                .and_then(|v| v.as_str())
                .unwrap_or("USD");
            let home_currency = p
                .get("homeCurrency")
                .and_then(|v| v.as_str())
                .unwrap_or("CAD");
            let preview = preview_fx_settlement(
                foreign_cents,
                invoice_rate_micros,
                settlement_rate_micros,
                foreign_currency,
                home_currency,
            )?;
            Ok(serde_json::to_value(preview).unwrap_or_default())
        }

        "assets.depreciationSchedule" => {
            let cost_cents = if let Some(c) = p.get("costCents").and_then(|v| v.as_i64()) {
                c
            } else if let Some(amt) = p.get("cost").and_then(|v| v.as_f64()) {
                Cents::from_dollars(amt).0
            } else {
                return Err(CoreError::invalid_input(
                    "missing integer params.costCents (or params.cost)",
                ));
            };
            let country = p.get("country").and_then(|v| v.as_str()).unwrap_or("CA");
            let method = p
                .get("method")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| {
                    if p.get("ccaClass").is_some() {
                        "cca"
                    } else if country.eq_ignore_ascii_case("US") {
                        "section179"
                    } else {
                        "cca"
                    }
                });
            let marginal_tax_rate_bps = p
                .get("marginalTaxRateBps")
                .and_then(|v| v.as_i64())
                .unwrap_or(2_500)
                .clamp(0, 10_000);

            if method.eq_ignore_ascii_case("section179") || method == "179" {
                let business_use_bps = if let Some(bps) = p.get("businessUseBps").and_then(|v| v.as_i64()) {
                    bps
                } else if let Some(pct) = p.get("businessUsePercent").and_then(|v| v.as_f64()) {
                    (pct * 100.0).round() as i64
                } else {
                    10_000
                };
                let taxable_income_cap_cents = if let Some(c) = p.get("taxableIncomeCapCents").and_then(|v| v.as_i64()) {
                    c
                } else if let Some(amt) = p.get("taxableIncomeCap").and_then(|v| v.as_f64()) {
                    Cents::from_dollars(amt).0
                } else {
                    cost_cents
                };
                let res = calculate_us_section_179(cost_cents, business_use_bps, taxable_income_cap_cents)?;
                let year1_tax_shield_cents = mul_bps_cents(res.deductible_year1_cents, marginal_tax_rate_bps)?;
                Ok(json!({
                    "method": "section179",
                    "marginalTaxRateBps": marginal_tax_rate_bps,
                    "year1TaxShieldCents": year1_tax_shield_cents,
                    "section179": res
                }))
            } else {
                let cca_class = p.get("ccaClass").and_then(|v| v.as_str()).unwrap_or("8");
                let purchase_year = p.get("purchaseYear").and_then(|v| v.as_i64()).unwrap_or(2026) as i32;
                let years = p
                    .get("yearsToProject")
                    .or_else(|| p.get("years"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(5) as usize;
                let half_year_rule = p.get("halfYearRule").and_then(|v| v.as_bool()).unwrap_or(true);
                let sched = calculate_cca_schedule(
                    cost_cents,
                    cca_class,
                    purchase_year,
                    years,
                    half_year_rule,
                )?;
                let y1_ded = sched.schedule.first().map(|r| r.cca_deduction_cents).unwrap_or(0);
                let year1_tax_shield_cents = mul_bps_cents(y1_ded, marginal_tax_rate_bps)?;
                let total_tax_shield_cents = mul_bps_cents(sched.total_deducted_cents, marginal_tax_rate_bps)?;
                Ok(json!({
                    "method": "cca",
                    "marginalTaxRateBps": marginal_tax_rate_bps,
                    "year1TaxShieldCents": year1_tax_shield_cents,
                    "totalTaxShieldCents": total_tax_shield_cents,
                    "schedule": sched
                }))
            }
        }

        method => crate::rpc_handlers::handle_stateful_rpc(method, db_path, p),
    }
}
