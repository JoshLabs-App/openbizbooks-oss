//! `ledger.accountBalances` returns kernel-truth account types so manual forms never guess
//! an account's kind from its code (JoshMoney-imported categories live at 4101+ / 6001+).

use obb_core::rpc::invoke_json;
use serde_json::{json, Value};

fn call(db: &str, method: &str, params: Value) -> Value {
    let out: Value = serde_json::from_str(&invoke_json(Some(db), &json!({ "method": method, "params": params }).to_string())).unwrap();
    assert_eq!(out["ok"], true, "{method}: {out}");
    out["data"].clone()
}

#[test]
fn account_balances_include_kind_and_archived() {
    let dir = std::env::temp_dir().join(format!("obb-acct-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("t.sqlite").to_string_lossy().into_owned();
    call(&db, "book.create", json!({ "bookId": "b1", "name": "T", "country": "CA", "region": "ON", "taxRegistered": true, "openingBankCents": 1000 }));
    // A JoshMoney-style imported category account outside the default code ranges.
    let src = json!({ "tables": {
        "businesses": [{ "id": "x", "name": "JM", "province": "ON", "country": "CA", "currency": "CAD", "gst_registered": 1 }],
        "accounts": [{ "id": "a", "name": "Old card", "type": "credit_card", "balance": 0, "opening_balance": 0, "archived": 1 }],
        "categories": [{ "id": "c", "name": "Consulting income", "t2125_line": "8000" }],
        "transactions": [{ "id": "t", "account_id": "a", "type": "income", "date": "2026-01-02", "review_status": "confirmed" }],
        "transaction_lines": [{ "id": "l", "transaction_id": "t", "category_id": "c", "amount": 10.0, "tax_amount": 0, "itc_amount": 0 }]
    }});
    call(&db, "migrate.joshmoney", json!({ "bookId": "jm", "source": src, "dryRun": false }));

    let accts = call(&db, "ledger.accountBalances", json!({ "bookId": "b1" }))["accounts"].as_array().unwrap().clone();
    let by = |code: &str| accts.iter().find(|a| a["code"] == code).unwrap().clone();
    assert_eq!(by("1000")["kind"], "asset");
    assert_eq!(by("1000")["balanceCents"], 1000);
    assert_eq!(by("2200")["kind"], "liability");
    assert_eq!(by("4000")["kind"], "revenue");
    assert_eq!(by("8810")["kind"], "expense");
    assert_eq!(by("3000")["kind"], "equity");
    assert_eq!(by("8810")["archived"], false);

    let jm = call(&db, "ledger.accountBalances", json!({ "bookId": "jm" }))["accounts"].as_array().unwrap().clone();
    let income = jm.iter().find(|a| a["name"] == "Consulting income").unwrap();
    assert_eq!(income["kind"], "revenue", "imported 4101 category is revenue by kernel truth");
    assert_eq!(income["reportLine"], "8000");
    let card = jm.iter().find(|a| a["name"] == "Old card").unwrap();
    assert_eq!(card["kind"], "liability");
    assert_eq!(card["archived"], true);
    let codes: Vec<&str> = jm.iter().map(|a| a["code"].as_str().unwrap()).collect();
    let mut sorted = codes.clone();
    sorted.sort();
    assert_eq!(codes, sorted, "sorted by code");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn book_settings_and_contacts_for_manual_forms() {
    let dir = std::env::temp_dir().join(format!("obb-admin-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("t.sqlite").to_string_lossy().into_owned();
    let raw = |method: &str, params: Value| -> Value {
        serde_json::from_str(&invoke_json(Some(&db), &json!({ "method": method, "params": params }).to_string())).unwrap()
    };
    call(&db, "book.create", json!({ "bookId": "b1", "name": "Old", "country": "CA", "region": "ON", "taxRegistered": false }));

    let b = call(&db, "book.update", json!({ "bookId": "b1", "changes": { "name": "Josh Reno", "region": "bc", "taxRegistered": true,
        "taxRegistrationNumber": "123456789RT0001", "taxReportingPeriod": "quarterly", "fiscalYearEndMonth": 6 } }));
    assert_eq!(b["name"], "Josh Reno");
    assert_eq!(b["region"], "BC");
    assert_eq!(b["taxRegistered"], true);
    assert_eq!(b["fiscalYearEndMonth"], 6);
    // Region drives the kernel tax rate (BC: GST 5% + PST 7%).
    let m = call(&db, "tools.call", json!({ "bookId": "b1", "name": "get_system_manifest", "arguments": {}, "callerOrigin": { "type": "in_app_owner", "actor_id": "o" } }));
    assert_eq!(m["book"]["region"], "BC");

    // AI colleague profile (first-meet answers) lives in metadata and merges field by field.
    assert_eq!(b["profile"]["onboardedAt"], "");
    let b = call(&db, "book.update", json!({ "bookId": "b1", "now": "2026-11-21T09:00:00Z", "changes": { "profile": {
        "ownerName": " JOSHUA ", "industry": "contractor", "moneyChannels": ["bank", "cash"], "onboarded": true } } }));
    assert_eq!(b["profile"]["ownerName"], "JOSHUA");
    assert_eq!(b["profile"]["industry"], "contractor");
    assert_eq!(b["profile"]["onboardedAt"], "2026-11-21T09:00:00Z");
    let b = call(&db, "book.update", json!({ "bookId": "b1", "now": "2026-11-22T09:00:00Z", "changes": { "profile": { "colleagueName": "小算", "onboarded": true } } }));
    assert_eq!(b["profile"]["colleagueName"], "小算");
    assert_eq!(b["profile"]["ownerName"], "JOSHUA", "other profile fields are kept");
    assert_eq!(b["profile"]["onboardedAt"], "2026-11-21T09:00:00Z", "first onboarding time is kept");
    assert_eq!(b["name"], "Josh Reno");
    for profile in [json!({ "industry": "pirate" }), json!({ "moneyChannels": ["gold"] }), json!("x")] {
        let r = raw("book.update", json!({ "bookId": "b1", "changes": { "profile": profile } }));
        assert_eq!(r["errorDetail"]["code"], "INVALID_INPUT", "{r}");
    }

    for (changes, code) in [
        (json!({ "fiscalYearEndMonth": 13 }), "INVALID_INPUT"),
        (json!({ "taxMethod": "magic" }), "INVALID_INPUT"),
        (json!({ "name": "" }), "INVALID_INPUT"),
    ] {
        let r = raw("book.update", json!({ "bookId": "b1", "changes": changes }));
        assert_eq!(r["errorDetail"]["code"], code, "{r}");
    }
    // Currency is free while empty, locked once entries exist.
    assert_eq!(call(&db, "book.update", json!({ "bookId": "b1", "changes": { "currency": "usd" } }))["currency"], "USD");
    call(&db, "book.update", json!({ "bookId": "b1", "changes": { "currency": "CAD" } }));
    let e = call(&db, "tools.call", json!({ "bookId": "b1", "name": "propose_expense", "arguments": { "idempotency_key": "k", "amount": "10" }, "callerOrigin": { "type": "in_app_owner", "actor_id": "o" } }));
    call(&db, "tools.call", json!({ "bookId": "b1", "name": "resolve_proposal", "arguments": { "proposal_id": e["proposalId"], "decision": "approve" }, "callerOrigin": { "type": "in_app_owner", "actor_id": "o" } }));
    assert_eq!(raw("book.update", json!({ "bookId": "b1", "changes": { "currency": "EUR" } }))["errorDetail"]["code"], "CURRENCY_LOCKED");

    let c = call(&db, "contact.upsert", json!({ "bookId": "b1", "contact": { "name": "Acme Corp", "role": "customer", "email": "ap@acme.example" } }));
    assert_eq!(c["role"], "customer");
    let c2 = call(&db, "contact.upsert", json!({ "bookId": "b1", "contact": { "id": c["id"], "name": "Acme Corporation", "role": "customer", "phone": "416-555-0100" } }));
    assert_eq!(c2["id"], c["id"]);
    assert_eq!(c2["name"], "Acme Corporation");
    call(&db, "contact.upsert", json!({ "bookId": "b1", "contact": { "name": "Bob Plumbing", "role": "contractor" } }));
    assert_eq!(call(&db, "contact.list", json!({ "bookId": "b1" }))["contacts"].as_array().unwrap().len(), 2);
    let found = call(&db, "contact.list", json!({ "bookId": "b1", "text": "acme" }))["contacts"].clone();
    assert_eq!(found.as_array().unwrap().len(), 1);
    let contractors = call(&db, "contact.list", json!({ "bookId": "b1", "role": "contractor" }))["contacts"].clone();
    assert_eq!(contractors[0]["isContractor"], true);
    assert_eq!(raw("contact.upsert", json!({ "bookId": "b1", "contact": { "name": "X", "email": "nope" } }))["errorDetail"]["code"], "INVALID_INPUT");
    assert_eq!(raw("contact.upsert", json!({ "bookId": "b1", "contact": { "id": "missing", "name": "X" } }))["errorDetail"]["code"], "CONTACT_NOT_FOUND");

    // Changes are queued for sync.
    let push = call(&db, "sync.preparePush", json!({ "bookId": "b1", "limit": 100 }));
    let kinds: Vec<&str> = push["ops"].as_array().unwrap().iter().filter_map(|o| o["entityType"].as_str().or(o["entity_type"].as_str())).collect();
    assert!(kinds.contains(&"book") && kinds.contains(&"contact"), "{kinds:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// 「记住了」can be undone: the owner's correction becomes a verified rule, and undo forgets it (synced as a delete).
#[test]
fn merchant_rule_learn_and_undo() {
    let dir = std::env::temp_dir().join(format!("obb-mr-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("t.sqlite").to_string_lossy().into_owned();
    call(&db, "book.create", json!({ "bookId": "b1", "name": "T", "country": "CA", "region": "ON", "taxRegistered": true }));
    let owner = json!({ "type": "in_app_owner", "actor_id": "o" });
    call(&db, "tools.call", json!({ "bookId": "b1", "name": "manage_merchant_rule", "arguments": { "merchant": "Costco", "expense_account": "8810" }, "callerOrigin": owner }));
    let r = call(&db, "merchant.matchRule", json!({ "bookId": "b1", "merchant": "Costco" }));
    assert!(r["rule"].is_object(), "{r}");
    assert_eq!(call(&db, "merchant.deleteRule", json!({ "bookId": "b1", "merchantPattern": " COSTCO " }))["deleted"], true);
    assert!(call(&db, "merchant.matchRule", json!({ "bookId": "b1", "merchant": "Costco" }))["rule"].is_null());
    assert_eq!(call(&db, "merchant.deleteRule", json!({ "bookId": "b1", "merchantPattern": "Costco" }))["deleted"], false);
    let push = call(&db, "sync.preparePush", json!({ "bookId": "b1", "limit": 100 }));
    assert!(push["ops"].as_array().unwrap().iter().any(|o| (o["entityType"] == "merchant_rule" || o["entity_type"] == "merchant_rule") && o["operation"] == "delete"), "{push}");
    let _ = std::fs::remove_dir_all(&dir);
}
