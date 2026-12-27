//! 用途：客户地图坐标缓存（contacts.geocode_json）与批量定位更新。

//! Clients Map (`mod-clients-map`) address fingerprint & synced geocode pin cache.
//!
//! Stores `(addressFp, status, lat, lng, updatedAt)` directly in `contacts.geocode_json`
//! (zero new SQLite tables) so cached coordinates automatically travel with `contacts`
//! through the append-only `jm_oplog` and `BookSnapshot` multi-device sync protocol.

use crate::errors::CoreError;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientMapPin {
    pub id: String,
    pub name: String,
    pub role: String,
    pub address: String,
    /// `"ok"` | `"fail"` | `"miss"`
    pub status: String,
    pub lat: Option<f64>,
    pub lng: Option<f64>,
}

/// Normalizes an address into a whitespace-collapsed lowercase fingerprint so
/// formatting/casing differences reuse the cache while actual address edits
/// automatically invalidate stale coordinates (`status` falls back to `"miss"`).
pub fn address_fingerprint(address: &str) -> String {
    address
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn valid_lat(v: f64) -> bool {
    v.is_finite() && (-90.0..=90.0).contains(&v)
}

fn valid_lng(v: f64) -> bool {
    v.is_finite() && (-180.0..=180.0).contains(&v)
}

fn parse_cached_geocode(address: &str, geocode_raw: &str) -> (String, Option<f64>, Option<f64>) {
    let fp = address_fingerprint(address);
    let g: Value = serde_json::from_str(geocode_raw).unwrap_or_else(|_| json!({}));
    let cached_fp = g
        .get("addressFp")
        .or_else(|| g.get("address_fp"))
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let raw_status = g
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or_default();

    if cached_fp != fp {
        return ("miss".to_string(), None, None);
    }

    match raw_status {
        "ok" => {
            let lat = g.get("lat").and_then(|v| v.as_f64()).filter(|&v| valid_lat(v));
            let lng = g.get("lng").and_then(|v| v.as_f64()).filter(|&v| valid_lng(v));
            if let (Some(la), Some(ln)) = (lat, lng) {
                ("ok".to_string(), Some(la), Some(ln))
            } else {
                ("miss".to_string(), None, None)
            }
        }
        "fail" => ("fail".to_string(), None, None),
        _ => ("miss".to_string(), None, None),
    }
}

/// Loads all contacts in `book_id` that have a non-empty street address together
/// with their deterministic geocode cache status (`"ok"`, `"fail"`, or `"miss"`).
pub fn load_client_map_pins(conn: &DbConn, book_id: &str) -> Result<Vec<ClientMapPin>, CoreError> {
    let rows = conn.query_json_rows(
        r#"SELECT id, name, role, COALESCE(address, '') AS address,
                  COALESCE(geocode_json, '{}') AS geocode_json
           FROM contacts
           WHERE book_id = ? AND TRIM(COALESCE(address, '')) <> ''
           ORDER BY name COLLATE NOCASE ASC, id ASC"#,
        &[book_id.into()],
    )?;

    let mut pins = Vec::with_capacity(rows.len());
    for r in rows {
        let s = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or_default();
        let address = s("address");
        let (status, lat, lng) = parse_cached_geocode(address, s("geocode_json"));
        pins.push(ClientMapPin {
            id: s("id").to_string(),
            name: s("name").to_string(),
            role: s("role").to_string(),
            address: address.to_string(),
            status,
            lat,
            lng,
        });
    }
    Ok(pins)
}

/// Returns `(ok_count, miss_count, fail_count)`.
pub fn count_client_map_pin_statuses(pins: &[ClientMapPin]) -> (usize, usize, usize) {
    let mut ok = 0usize;
    let mut miss = 0usize;
    let mut fail = 0usize;
    for p in pins {
        match p.status.as_str() {
            "ok" => ok += 1,
            "fail" => fail += 1,
            _ => miss += 1,
        }
    }
    (ok, miss, fail)
}

/// Saves a geocoded `(lat, lng)` coordinate pair (or `"fail"` marker when both
/// are `None`) into `contacts.geocode_json`, optionally appending a `"contact"`
/// `OpEnvelope` to `jm_oplog` for multi-device sync.
#[allow(clippy::too_many_arguments)]
pub fn save_client_geocode_pin(
    conn: &DbConn,
    book_id: &str,
    contact_id: &str,
    address: &str,
    lat: Option<f64>,
    lng: Option<f64>,
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
) -> Result<ClientMapPin, CoreError> {
    let contact_id = contact_id.trim();
    if contact_id.is_empty() {
        return Err(CoreError::invalid_input("contact_id is required"));
    }

    let mut rows = conn.query_json_rows(
        "SELECT id, name, role, COALESCE(address, '') AS address FROM contacts WHERE id = ? AND book_id = ?",
        &[contact_id.into(), book_id.into()],
    )?;
    let Some(row) = rows.pop() else {
        return Err(CoreError::not_found(
            "CONTACT_NOT_FOUND",
            format!("contact '{contact_id}' not found in book '{book_id}'"),
        ));
    };

    let name = row.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let role = row.get("role").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let db_address = row.get("address").and_then(|v| v.as_str()).unwrap_or_default().to_string();

    let effective_address = if address.trim().is_empty() {
        db_address.as_str()
    } else {
        address.trim()
    };
    if effective_address.trim().is_empty() {
        return Err(CoreError::invalid_input(
            "contact address is empty; cannot cache geocode pin",
        ));
    }

    let status = match (lat, lng) {
        (Some(la), Some(ln)) => {
            if !valid_lat(la) || !valid_lng(ln) {
                return Err(CoreError::invalid_input(
                    "lat must be within [-90, 90] and lng within [-180, 180]",
                ));
            }
            "ok"
        }
        (None, None) => "fail",
        _ => {
            return Err(CoreError::invalid_input(
                "lat and lng must both be provided, or both omitted to record a geocode failure",
            ));
        }
    };

    let fp = address_fingerprint(effective_address);
    let geocode_json = json!({
        "addressFp": fp,
        "status": status,
        "lat": lat,
        "lng": lng,
        "updatedAt": now_iso,
    })
    .to_string();

    conn.execute(
        "UPDATE contacts SET geocode_json = ?, updated_at = ? WHERE id = ? AND book_id = ?",
        &[geocode_json.as_str().into(), now_iso.into(), contact_id.into(), book_id.into()],
    )?;

    if record_oplog {
        record_entity_mutation(
            conn,
            book_id,
            "contact",
            contact_id,
            "upsert",
            device_id,
            now_iso,
        )?;
    }

    let (ret_status, ret_lat, ret_lng) = if db_address.trim().is_empty() {
        ("miss".to_string(), None, None)
    } else {
        parse_cached_geocode(&db_address, &geocode_json)
    };

    Ok(ClientMapPin {
        id: contact_id.to_string(),
        name,
        role,
        address: db_address,
        status: ret_status,
        lat: ret_lat,
        lng: ret_lng,
    })
}

#[derive(Debug, Clone)]
pub struct GeocodePinInput {
    pub contact_id: String,
    pub address: String,
    pub lat: Option<f64>,
    pub lng: Option<f64>,
}

fn parse_one_pin_input(v: &Value) -> Result<GeocodePinInput, CoreError> {
    let contact_id = v
        .get("contact_id")
        .or_else(|| v.get("contactId"))
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CoreError::with_recovery(
                "INVALID_INPUT",
                "missing 'contact_id' for geocode pin",
                "Pass contact_id (or contactId) from list_client_map_pins.",
                Some("list_client_map_pins"),
            )
        })?
        .to_string();
    let address = v
        .get("address")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let lat = match v.get("lat") {
        None | Some(Value::Null) => None,
        Some(x) => Some(x.as_f64().ok_or_else(|| {
            CoreError::invalid_input("lat must be a finite number")
        })?),
    };
    let lng = match v.get("lng") {
        None | Some(Value::Null) => None,
        Some(x) => Some(x.as_f64().ok_or_else(|| {
            CoreError::invalid_input("lng must be a finite number")
        })?),
    };
    Ok(GeocodePinInput {
        contact_id,
        address,
        lat,
        lng,
    })
}

/// Parses either a batch `pins: [...]` payload or single `{ contact_id/contactId, address?, lat?, lng? }`.
pub fn parse_geocode_inputs(args: &Value) -> Result<Vec<GeocodePinInput>, CoreError> {
    if let Some(arr) = args.get("pins").and_then(|v| v.as_array()) {
        if arr.is_empty() {
            return Err(CoreError::with_recovery(
                "INVALID_INPUT",
                "'pins' array must not be empty",
                "Pass one or more {contact_id, address?, lat?, lng?} objects.",
                Some("list_client_map_pins"),
            ));
        }
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            out.push(parse_one_pin_input(item)?);
        }
        return Ok(out);
    }
    if args.get("contact_id").is_some() || args.get("contactId").is_some() {
        return Ok(vec![parse_one_pin_input(args)?]);
    }
    Err(CoreError::with_recovery(
        "INVALID_INPUT",
        "provide either 'contact_id' or a non-empty 'pins' array",
        "Pass contact_id (plus lat/lng) or pins: [{contact_id, address?, lat?, lng?}].",
        Some("list_client_map_pins"),
    ))
}

/// Atomically persists one or more geocode cache pins (or validates them in a rolled-back savepoint when `dry_run` is true).
pub fn save_client_geocode_batch(
    conn: &DbConn,
    book_id: &str,
    items: &[GeocodePinInput],
    device_id: &str,
    now_iso: &str,
    record_oplog: bool,
    dry_run: bool,
) -> Result<Vec<ClientMapPin>, CoreError> {
    if items.is_empty() {
        return Err(CoreError::invalid_input("pins list must not be empty"));
    }
    let run = |db: &DbConn| -> Result<Vec<ClientMapPin>, CoreError> {
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            out.push(save_client_geocode_pin(
                db,
                book_id,
                &item.contact_id,
                &item.address,
                item.lat,
                item.lng,
                device_id,
                now_iso,
                record_oplog && !dry_run,
            )?);
        }
        Ok(out)
    };
    if dry_run {
        conn.in_savepoint("obb_geocode_dry_run", false, run)
    } else {
        conn.in_transaction(run)
    }
}

