//! End-to-end acceptance tests for the `mod-clients-map` five-in-one capsule:
//! uninstalled tool/probe gating -> capsule install -> initial `miss` & CFO probe ->
//! `save_client_geocode` (dry_run, single, batch, fail) -> address fingerprint invalidation ->
//! multi-device OpLog sync to Device B 0ms hit -> disable/uninstall preserves contacts & GL.

use obb_core::ai_proposals::CallerOrigin;
use obb_core::book_admin::upsert_contact;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::cfo_probes::evaluate_cfo_probes;
use obb_core::clients_map::{address_fingerprint, load_client_map_pins};
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, snapshot_account_balances,
    verify_and_repair_book_invariants,
};
use obb_core::oplog_sync::{
    apply_pulled_sync_batch, export_book_snapshot, mark_ops_pushed, pending_push_ops,
};
use obb_core::rpc::invoke_json;
use obb_core::sqlite::DbConn;
use obb_core::tools::{available_tools, call_tool, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;

const NOW: &str = "2026-11-21T12:00:00.000Z";

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn catalog() -> Vec<CatalogCapsule> {
    load_capsule_catalog(&repo().join("modules")).unwrap()
}

fn mcp(device: &str) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::ExternalMcp {
            client_id: "claude".into(),
        },
        now_iso: NOW.into(),
        device_id: device.into(),
        catalog: catalog(),
    }
}

fn owner(device: &str) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner {
            actor_id: "josh".into(),
        },
        now_iso: NOW.into(),
        device_id: device.into(),
        catalog: catalog(),
    }
}

fn call(conn: &DbConn, book_id: &str, ctx: &ToolContext, name: &str, args: Value) -> Value {
    call_tool(conn, book_id, name, &args, ctx)
        .unwrap_or_else(|e| panic!("{name} failed: {e:?}"))
}

fn call_err(
    conn: &DbConn,
    book_id: &str,
    ctx: &ToolContext,
    name: &str,
    args: Value,
) -> obb_core::errors::CoreError {
    match call_tool(conn, book_id, name, &args, ctx) {
        Ok(v) => panic!("{name} unexpectedly succeeded: {v}"),
        Err(e) => e,
    }
}

fn approve(conn: &DbConn, book_id: &str, staged: &Value) -> Value {
    let id = staged["proposalId"].as_str().expect("proposalId");
    call(
        conn,
        book_id,
        &owner("phone"),
        "resolve_proposal",
        json!({ "proposal_id": id, "decision": "approve" }),
    )
}

fn tool_names(conn: &DbConn, book_id: &str, ctx: &ToolContext) -> Vec<String> {
    available_tools(conn, book_id, &ctx.caller)
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect()
}

fn bal(conn: &DbConn, book_id: &str, code: &str) -> i64 {
    snapshot_account_balances(conn, book_id).unwrap()[&format!("{book_id}:{code}")].2
}

fn install_clients_map(conn: &DbConn, book_id: &str, key: &str) {
    let s = call(
        conn,
        book_id,
        &mcp("dev_a"),
        "propose_module_toggle",
        json!({ "idempotency_key": key, "module_id": "mod-clients-map", "operation": "install" }),
    );
    assert_eq!(approve(conn, book_id, &s)["proposal"]["status"], "approved");
}

#[test]
fn clients_map_capsule_lifecycle_fingerprint_probe_oplog_sync_and_uninstall() {
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, "b1", "Map Co", "CA", "ON", "CAD", true, 500_000, NOW)
        .unwrap();

    // Create contacts before installing mod-clients-map (2 with address, 1 without).
    let c1 = upsert_contact(
        &conn,
        "b1",
        &json!({
            "name": "Acme Builders",
            "role": "customer",
            "address": "  123 King   St W, Toronto, ON  "
        }),
        "dev_a",
        NOW,
    )
    .unwrap();
    let c2 = upsert_contact(
        &conn,
        "b1",
        &json!({
            "name": "Northstar Supply",
            "role": "vendor",
            "address": "456 Burrard St, Vancouver, BC"
        }),
        "dev_a",
        NOW,
    )
    .unwrap();
    let c3_no_addr = upsert_contact(
        &conn,
        "b1",
        &json!({
            "name": "Remote Online Co",
            "role": "customer",
            "address": ""
        }),
        "dev_a",
        NOW,
    )
    .unwrap();
    let c1_id = c1["id"].as_str().unwrap().to_string();
    let c2_id = c2["id"].as_str().unwrap().to_string();
    let c3_id = c3_no_addr["id"].as_str().unwrap().to_string();

    // Post an expense so we also verify GL balances remain untouched across install/uninstall.
    let exp = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_expense",
        json!({ "idempotency_key": "exp-1", "amount": "113.00", "merchant": "Northstar Supply" }),
    );
    approve(&conn, "b1", &exp);
    assert_eq!(bal(&conn, "b1", "1000"), 500_000 - 11_300);

    // 1. Before install: map tools are hidden, calling them returns TOOL_NOT_AVAILABLE + toggle hint,
    //    and ungeocoded_client_addresses probe is silent.
    let before_names = tool_names(&conn, "b1", &mcp("dev_a"));
    assert!(!before_names.contains(&"list_client_map_pins".to_string()));
    assert!(!before_names.contains(&"save_client_geocode".to_string()));

    for tool_name in ["list_client_map_pins", "save_client_geocode"] {
        let err = call_err(&conn, "b1", &mcp("dev_a"), tool_name, json!({}));
        assert_eq!(err.code, "TOOL_NOT_AVAILABLE");
        assert_eq!(err.suggested_tool.as_deref(), Some("propose_module_toggle"));
        assert!(err.recovery_hint.unwrap().contains("mod-clients-map"));
    }
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21")
        .unwrap()
        .iter()
        .all(|a| a.probe_id != "ungeocoded_client_addresses"));

    // 2. Install mod-clients-map -> both tools appear with accurate Tier / readOnlyHint metadata.
    install_clients_map(&conn, "b1", "inst-map");
    let tools = available_tools(&conn, "b1", &CallerOrigin::ExternalMcp { client_id: "claude".into() }).unwrap();
    let list_tool = tools.iter().find(|t| t["name"] == "list_client_map_pins").expect("list tool");
    assert_eq!(list_tool["tier"], 0);
    assert_eq!(list_tool["origin"], "mod-clients-map");
    assert_eq!(list_tool["annotations"]["readOnlyHint"], true);
    let save_tool = tools.iter().find(|t| t["name"] == "save_client_geocode").expect("save tool");
    assert_eq!(save_tool["tier"], 1);
    assert_eq!(save_tool["origin"], "mod-clients-map");
    assert_eq!(save_tool["annotations"]["readOnlyHint"], false);

    // 3. Initial state: contacts with addresses are `miss`, contact without address excluded, probe fires.
    let listed = call(&conn, "b1", &mcp("dev_a"), "list_client_map_pins", json!({}));
    assert_eq!(listed["totalWithAddress"], 2);
    assert_eq!(listed["pendingGeocodeCount"], 2);
    assert_eq!(listed["counts"], json!({ "ok": 0, "miss": 2, "fail": 0 }));
    let pins = listed["pins"].as_array().unwrap();
    assert_eq!(pins.len(), 2);
    assert!(pins.iter().all(|p| p["status"] == "miss" && p["lat"].is_null() && p["lng"].is_null()));
    assert!(!pins.iter().any(|p| p["id"] == c3_id));

    let probes = evaluate_cfo_probes(&conn, "b1", "2026-11-21").unwrap();
    let map_probe = probes
        .iter()
        .find(|a| a.probe_id == "ungeocoded_client_addresses")
        .expect("ungeocoded_client_addresses probe should trigger");
    assert_eq!(map_probe.module_id, "mod-clients-map");
    assert_eq!(map_probe.severity, "info");
    assert_eq!(map_probe.suggested_tool.as_deref(), Some("list_client_map_pins"));
    assert_eq!(map_probe.details["missCount"], 2);

    // 4. dry_run validation writes nothing to contacts.geocode_json or jm_oplog.
    let oplog_before_dry = pending_push_ops(&conn, Some("b1"), 200).unwrap().len();
    let dry = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "save_client_geocode",
        json!({
            "contact_id": c1_id,
            "lat": 43.6487,
            "lng": -79.3854,
            "dry_run": true
        }),
    );
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["savedCount"], 1);
    assert_eq!(dry["pins"][0]["status"], "ok");
    assert_eq!(pending_push_ops(&conn, Some("b1"), 200).unwrap().len(), oplog_before_dry);
    assert_eq!(
        call(&conn, "b1", &mcp("dev_a"), "list_client_map_pins", json!({}))["counts"]["miss"],
        2
    );

    // 5. Save c1 as `ok` (single mode) -> status becomes `ok`, OpLog gets `contact` mutation, probe count drops to 1.
    assert_eq!(
        address_fingerprint("  123   King\tSt W, Toronto, ON  "),
        "123 king st w, toronto, on"
    );
    let saved_1 = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "save_client_geocode",
        json!({
            "contact_id": c1_id,
            "lat": 43.6487,
            "lng": -79.3854
        }),
    );
    assert_eq!(saved_1["dryRun"], false);
    assert_eq!(saved_1["savedCount"], 1);
    assert_eq!(saved_1["pins"][0]["status"], "ok");
    assert_eq!(pending_push_ops(&conn, Some("b1"), 200).unwrap().len(), oplog_before_dry + 1);

    let after_1 = call(&conn, "b1", &mcp("dev_a"), "list_client_map_pins", json!({}));
    assert_eq!(after_1["pendingGeocodeCount"], 1);
    assert_eq!(after_1["counts"], json!({ "ok": 1, "miss": 1, "fail": 0 }));

    // 6. Save c2 as `fail` (no lat/lng) first, verify probe quiets down (`miss` == 0), then save real coords via batch.
    let fail_2 = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "save_client_geocode",
        json!({ "contact_id": c2_id }),
    );
    assert_eq!(fail_2["pins"][0]["status"], "fail");
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21")
        .unwrap()
        .iter()
        .all(|a| a.probe_id != "ungeocoded_client_addresses"));

    let batch = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "save_client_geocode",
        json!({
            "pins": [{
                "contact_id": c2_id,
                "address": "456 Burrard St, Vancouver, BC",
                "lat": 49.2861,
                "lng": -123.1193
            }]
        }),
    );
    assert_eq!(batch["savedCount"], 1);
    assert_eq!(batch["pins"][0]["status"], "ok");

    // 7. Address fingerprint robustness: whitespace/case edit keeps `ok`, real address edit resets to `miss` and re-triggers probe!
    upsert_contact(
        &conn,
        "b1",
        &json!({
            "id": c1_id,
            "name": "Acme Builders",
            "role": "customer",
            "address": "123 KING ST W, TORONTO, ON"
        }),
        "dev_a",
        "2026-11-21T12:05:00.000Z",
    )
    .unwrap();
    let same_fp = load_client_map_pins(&conn, "b1").unwrap();
    assert_eq!(same_fp.iter().find(|p| p.id == c1_id).unwrap().status, "ok");

    upsert_contact(
        &conn,
        "b1",
        &json!({
            "id": c1_id,
            "name": "Acme Builders",
            "role": "customer",
            "address": "789 Queen St W, Toronto, ON"
        }),
        "dev_a",
        "2026-11-21T12:06:00.000Z",
    )
    .unwrap();
    let invalidated = load_client_map_pins(&conn, "b1").unwrap();
    let c1_pin = invalidated.iter().find(|p| p.id == c1_id).unwrap();
    assert_eq!(c1_pin.status, "miss");
    assert!(c1_pin.lat.is_none());
    assert!(c1_pin.lng.is_none());
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21")
        .unwrap()
        .iter()
        .any(|a| a.probe_id == "ungeocoded_client_addresses" && a.details["missCount"] == 1));

    // Re-geocode c1 at its new address via `save_client_geocode` -> back to `ok`.
    call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "save_client_geocode",
        json!({
            "contact_id": c1_id,
            "lat": 43.6475,
            "lng": -79.4060
        }),
    );
    assert_eq!(
        call(&conn, "b1", &mcp("dev_a"), "list_client_map_pins", json!({ "status": "ok" }))["count"],
        2
    );

    // 8. OpLog sync to Device B -> 0ms cache hit with exact (lat, lng) on Device B!
    let mut ops_to_sync = pending_push_ops(&conn, Some("b1"), 200).unwrap();
    let acks: Vec<(String, i64)> = ops_to_sync
        .iter()
        .enumerate()
        .map(|(i, op)| (op.op_id.clone(), (i + 1) as i64))
        .collect();
    mark_ops_pushed(&conn, &acks).unwrap();
    for (i, op) in ops_to_sync.iter_mut().enumerate() {
        op.server_seq = Some((i + 1) as i64);
    }

    let dev_b = DbConn::open_in_memory().unwrap();
    bootstrap_database(&dev_b).unwrap();
    // Apply initial book snapshot first (before the latest contact geocode), then apply incremental ops!
    let snap = export_book_snapshot(&conn, "b1", 0).unwrap();
    apply_pulled_sync_batch(&dev_b, "b1", Some(&snap), &ops_to_sync, acks.len() as i64, NOW)
        .unwrap();

    let b_pins = load_client_map_pins(&dev_b, "b1").unwrap();
    assert_eq!(b_pins.len(), 2);
    let b_c1 = b_pins.iter().find(|p| p.id == c1_id).unwrap();
    assert_eq!(b_c1.status, "ok");
    assert!((b_c1.lat.unwrap() - 43.6475).abs() < 1e-6);
    assert!((b_c1.lng.unwrap() + 79.4060).abs() < 1e-6);
    let b_c2 = b_pins.iter().find(|p| p.id == c2_id).unwrap();
    assert_eq!(b_c2.status, "ok");
    assert!((b_c2.lat.unwrap() - 49.2861).abs() < 1e-6);
    assert!((b_c2.lng.unwrap() + 123.1193).abs() < 1e-6);

    // 9. Disable & uninstall mod-clients-map -> tools hidden, probe silent, contacts & GL 100% preserved!
    // First edit c1 address so it would trigger probe if enabled.
    upsert_contact(
        &conn,
        "b1",
        &json!({
            "id": c1_id,
            "name": "Acme Builders",
            "role": "customer",
            "address": "999 Spadina Ave, Toronto, ON"
        }),
        "dev_a",
        "2026-11-21T12:10:00.000Z",
    )
    .unwrap();
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21")
        .unwrap()
        .iter()
        .any(|a| a.probe_id == "ungeocoded_client_addresses"));

    let dis = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_module_toggle",
        json!({ "idempotency_key": "dis-map", "module_id": "mod-clients-map", "operation": "disable" }),
    );
    approve(&conn, "b1", &dis);

    assert!(!tool_names(&conn, "b1", &mcp("dev_a")).contains(&"list_client_map_pins".to_string()));
    assert!(evaluate_cfo_probes(&conn, "b1", "2026-11-21")
        .unwrap()
        .iter()
        .all(|a| a.probe_id != "ungeocoded_client_addresses"));

    let uninst = call(
        &conn,
        "b1",
        &mcp("dev_a"),
        "propose_module_toggle",
        json!({ "idempotency_key": "un-map", "module_id": "mod-clients-map", "operation": "uninstall" }),
    );
    approve(&conn, "b1", &uninst);

    // Contacts and GL balances remain 100% intact after uninstall!
    assert_eq!(bal(&conn, "b1", "1000"), 500_000 - 11_300);
    assert_eq!(bal(&conn, "b1", "9270"), 10_000);
    assert_eq!(bal(&conn, "b1", "1200"), 1_300);
    assert!(verify_and_repair_book_invariants(&conn, "b1", false)
        .unwrap()
        .ok);
    let surviving_pins = load_client_map_pins(&conn, "b1").unwrap();
    assert_eq!(surviving_pins.len(), 2);
    assert_eq!(surviving_pins.iter().find(|p| p.id == c2_id).unwrap().status, "ok");
}

#[test]
fn rpc_map_contact_pins_save_geocode_and_incremental_sync() {
    let dir = std::env::temp_dir().join(format!("obb-map-rpc-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db_a = dir.join("dev_a.sqlite");
    let db_b = dir.join("dev_b.sqlite");
    let db_a_str = db_a.to_string_lossy().to_string();
    let db_b_str = db_b.to_string_lossy().to_string();

    let rpc = |db: &str, method: &str, params: Value| -> Value {
        let req = json!({ "method": method, "params": params }).to_string();
        let raw = invoke_json(Some(db), &req);
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["ok"], true, "{method} failed: {parsed}");
        parsed["data"].clone()
    };

    rpc(
        &db_a_str,
        "book.create",
        json!({ "bookId": "b_rpc", "name": "RPC Co", "country": "US", "region": "NY", "currency": "USD", "now": NOW }),
    );
    let c = rpc(
        &db_a_str,
        "contact.upsert",
        json!({
            "bookId": "b_rpc",
            "contact": { "name": "Empire Client", "role": "customer", "address": "350 5th Ave, New York, NY" },
            "deviceId": "dev_a",
            "now": NOW
        }),
    );
    let cid = c["id"].as_str().unwrap().to_string();

    // Sync baseline book + contact to Device B BEFORE geocoding on Device A.
    let snap = rpc(&db_a_str, "sync.exportSnapshot", json!({ "bookId": "b_rpc" }));
    rpc(
        &db_b_str,
        "sync.applyPull",
        json!({ "bookId": "b_rpc", "snapshot": snap, "ops": [], "headSeq": 0, "now": NOW }),
    );
    let b_before = rpc(&db_b_str, "map.contactPins", json!({ "bookId": "b_rpc" }));
    assert_eq!(b_before["pendingGeocodeCount"], 1);
    assert_eq!(b_before["pins"][0]["status"], "miss");

    // Save geocode via RPC on Device A.
    let saved = rpc(
        &db_a_str,
        "map.saveGeocode",
        json!({
            "bookId": "b_rpc",
            "contactId": cid,
            "lat": 40.7484,
            "lng": -73.9857,
            "deviceId": "dev_a",
            "now": "2026-11-21T12:15:00.000Z"
        }),
    );
    assert_eq!(saved["savedCount"], 1);
    assert_eq!(saved["pin"]["status"], "ok");

    // Incremental OpLog push -> pull to Device B gives 0ms cached hit on Device B.
    let push = rpc(&db_a_str, "sync.preparePush", json!({ "bookId": "b_rpc" }));
    let mut ops = push["ops"].as_array().unwrap().clone();
    assert!(!ops.is_empty());
    for (i, op) in ops.iter_mut().enumerate() {
        op["serverSeq"] = json!((i + 1) as i64);
    }
    rpc(
        &db_b_str,
        "sync.applyPull",
        json!({ "bookId": "b_rpc", "ops": ops, "headSeq": ops.len() as i64, "now": "2026-11-21T12:16:00.000Z" }),
    );

    let b_after = rpc(&db_b_str, "map.contactPins", json!({ "bookId": "b_rpc" }));
    assert_eq!(b_after["pendingGeocodeCount"], 0);
    assert_eq!(b_after["counts"], json!({ "ok": 1, "miss": 0, "fail": 0 }));
    assert_eq!(b_after["pins"][0]["status"], "ok");
    assert!((b_after["pins"][0]["lat"].as_f64().unwrap() - 40.7484).abs() < 1e-6);
    assert!((b_after["pins"][0]["lng"].as_f64().unwrap() + 73.9857).abs() < 1e-6);

    let _ = std::fs::remove_dir_all(&dir);
}
