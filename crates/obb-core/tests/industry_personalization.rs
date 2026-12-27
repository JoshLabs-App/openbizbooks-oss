//! 千人千面行业定制（IndustryPack）与专属工作台跨端同步集成测试。

use obb_core::capsule_loader::load_capsule_catalog;
use obb_core::rpc::invoke_json;
use serde_json::{json, Value};
use std::path::Path;

fn call(db: Option<&str>, method: &str, params: Value) -> Value {
    let out: Value = serde_json::from_str(&invoke_json(
        db,
        &json!({ "method": method, "params": params }).to_string(),
    ))
    .unwrap();
    assert_eq!(out["ok"], true, "{method} failed: {out}");
    out["data"].clone()
}

fn load_capsules_rpc_payload() -> Vec<Value> {
    let modules_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../modules");
    load_capsule_catalog(&modules_dir)
        .unwrap()
        .into_iter()
        .filter(|c| c.spec.kind != "taxpack")
        .map(|c| {
            let dir = modules_dir.join(&c.spec.id);
            let manifest = std::fs::read_to_string(dir.join("manifest.json")).unwrap();
            let parts: Vec<Value> = ["schema.json", "tools.json", "probes.json", "views.json"]
                .iter()
                .map(|name| {
                    json!({
                        "name": name,
                        "raw": std::fs::read_to_string(dir.join(name)).unwrap(),
                    })
                })
                .collect();
            json!({ "manifest": manifest, "parts": parts })
        })
        .collect()
}

#[test]
fn one_sentence_trade_preview_covers_diverse_professions() {
    let cat = call(None, "industry.catalog", json!({}));
    assert_eq!(cat["packs"].as_array().unwrap().len(), 9);

    let elec = call(None, "industry.preview", json!({ "tradeText": "我是独立持牌电工" }));
    assert_eq!(elec["industry"], "contractor");
    assert_eq!(elec["tradeLabel"], "独立持牌电工");
    let accts = elec["accounts"].as_array().unwrap();
    assert_eq!(
        accts.iter().find(|a| a["code"] == "8320").unwrap()["name"],
        "线缆开关与电工主材"
    );

    let nail = call(None, "industry.preview", json!({ "tradeText": "我开美甲美睫店" }));
    assert_eq!(nail["industry"], "beauty");
    assert_eq!(nail["tradeLabel"], "美甲美睫店");
    assert_eq!(
        nail["accounts"].as_array().unwrap().iter().find(|a| a["code"] == "8320").unwrap()["name"],
        "甲油胶与美睫耗材"
    );

    let boba = call(None, "industry.preview", json!({ "tradeText": "开了一家奶茶咖啡店" }));
    assert_eq!(boba["industry"], "food");
    assert_eq!(
        boba["accounts"].as_array().unwrap().iter().find(|a| a["code"] == "8320").unwrap()["name"],
        "茶叶奶浆与饮品原料"
    );

    let uber = call(None, "industry.preview", json!({ "tradeText": "跑 Uber 和闪送配送" }));
    assert_eq!(uber["industry"], "rideshare");

    let ecom = call(None, "industry.preview", json!({ "tradeText": "做亚马逊跨境电商" }));
    assert_eq!(ecom["industry"], "ecommerce");

    let host = call(None, "industry.preview", json!({ "tradeText": "Airbnb 民宿房东" }));
    assert_eq!(host["industry"], "landlord");
}

#[test]
fn apply_industry_pack_configures_accounts_modules_rules_and_syncs_workspace() {
    let dir = std::env::temp_dir().join(format!("obb-ind-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db_a = dir.join("dev_a.sqlite").to_string_lossy().into_owned();
    let db_b = dir.join("dev_b.sqlite").to_string_lossy().into_owned();
    let capsules = load_capsules_rpc_payload();
    let owner = json!({ "type": "in_app_owner", "actor_id": "owner-1" });

    call(
        Some(&db_a),
        "book.create",
        json!({ "bookId": "b1", "name": "Josh Electric", "country": "CA", "region": "ON", "taxRegistered": true, "openingBankCents": 500_000 }),
    );
    // Record book creation op so Device B can pull everything via OpLog or snapshot.
    call(Some(&db_a), "sync.recordMutation", json!({ "bookId": "b1", "entityType": "book", "entityId": "b1", "operation": "upsert", "deviceId": "dev-a" }));

    // Owner-verified merchant rule must NEVER be overwritten by industry presets.
    call(
        Some(&db_a),
        "tools.call",
        json!({ "bookId": "b1", "name": "manage_merchant_rule", "arguments": { "merchant": "Shell", "expense_account": "8810" }, "callerOrigin": owner }),
    );

    // Dry-run leaves DB untouched.
    let preview = call(
        Some(&db_a),
        "industry.apply",
        json!({
            "bookId": "b1",
            "tradeText": "我是独立持牌电工",
            "ownerName": "JOSHUA",
            "colleagueName": "小算",
            "moneyChannels": ["bank", "cash"],
            "capsules": capsules,
            "dryRun": true,
            "callerOrigin": owner,
        }),
    );
    assert_eq!(preview["dryRun"], true);
    assert_eq!(preview["industry"], "contractor");
    assert_eq!(call(Some(&db_a), "book.get", json!({ "bookId": "b1" }))["profile"]["industry"], "");

    // Apply for real.
    let applied = call(
        Some(&db_a),
        "industry.apply",
        json!({
            "bookId": "b1",
            "tradeText": "我是独立持牌电工",
            "ownerName": "JOSHUA",
            "colleagueName": "小算",
            "moneyChannels": ["bank", "cash"],
            "capsules": capsules,
            "deviceId": "dev-a",
            "now": "2026-11-21T15:00:00Z",
            "callerOrigin": owner,
        }),
    );
    assert_eq!(applied["industry"], "contractor");
    assert_eq!(applied["tradeLabel"], "独立持牌电工");
    assert_eq!(applied["cashAccountCreated"], true);
    let mods: Vec<&str> = applied["modulesEnabled"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(mods.contains(&"mod-invoicing") && mods.contains(&"mod-mileage") && mods.contains(&"mod-projects"), "{mods:?}");

    // Manifest reflects trade & industry for both in-app and external MCP callers.
    let manifest = call(
        Some(&db_a),
        "tools.call",
        json!({ "bookId": "b1", "name": "get_system_manifest", "arguments": {}, "callerOrigin": owner, "capsules": capsules }),
    );
    assert_eq!(manifest["book"]["industry"], "contractor");
    assert_eq!(manifest["book"]["tradeLabel"], "独立持牌电工");

    // 1. Preset merchant rule routes Home Depot -> 8320 (线缆开关与电工主材).
    let hd = call(
        Some(&db_a),
        "tools.call",
        json!({ "bookId": "b1", "name": "propose_expense", "arguments": { "idempotency_key": "hd-1", "amount": "226.00", "merchant": "Home Depot" }, "callerOrigin": owner }),
    );
    assert_eq!(hd["details"]["expenseAccount"], "8320");

    // 2. Industry jargon routes "结散工老张工钱" -> 8518 (外包与散工人工).
    let sub = call(
        Some(&db_a),
        "tools.call",
        json!({ "bookId": "b1", "name": "propose_expense", "arguments": { "idempotency_key": "sub-1", "amount": "500.00", "merchant": "结散工老张工钱", "tax_rate": 0.0 }, "callerOrigin": owner }),
    );
    assert_eq!(sub["details"]["expenseAccount"], "8518");

    // 3. Owner-confirmed rule for Shell -> 8810 was preserved over industry preset 9281!
    let sh = call(
        Some(&db_a),
        "tools.call",
        json!({ "bookId": "b1", "name": "propose_expense", "arguments": { "idempotency_key": "sh-1", "amount": "65.00", "merchant": "Shell" }, "callerOrigin": owner }),
    );
    assert_eq!(sh["details"]["expenseAccount"], "8810");

    // 4. Owner pins an additional custom chart on Device A -> syncs to Device B via OpLog!
    let book_a = call(Some(&db_a), "book.get", json!({ "bookId": "b1" }));
    let mut pins = book_a["workspace"]["pinnedCharts"].as_array().unwrap().clone();
    assert_eq!(pins.len(), 1);
    pins.push(json!({
        "id": "owner-pin-1",
        "title": "过去 6 个月电工主材走势",
        "args": { "group_by": "month", "entry_kind": "expense", "text": "主材" },
        "metric": "expense",
        "range": { "kind": "lastMonths", "n": 6 },
        "source": "owner"
    }));
    call(
        Some(&db_a),
        "book.update",
        json!({ "bookId": "b1", "deviceId": "dev-a", "changes": { "workspace": { "pinnedCharts": pins } } }),
    );

    // Sync snapshot + OpLog from Device A to fresh Device B.
    let snap = call(Some(&db_a), "sync.exportSnapshot", json!({ "bookId": "b1" }));
    let push = call(Some(&db_a), "sync.preparePush", json!({ "bookId": "b1", "limit": 200 }));
    call(
        Some(&db_b),
        "sync.applyPull",
        json!({ "bookId": "b1", "snapshot": snap, "ops": push["ops"], "newHeadSeq": 42 }),
    );

    let book_b = call(Some(&db_b), "book.get", json!({ "bookId": "b1" }));
    assert_eq!(book_b["profile"]["ownerName"], "JOSHUA");
    assert_eq!(book_b["profile"]["colleagueName"], "小算");
    assert_eq!(book_b["profile"]["industry"], "contractor");
    assert_eq!(book_b["profile"]["tradeLabel"], "独立持牌电工");
    assert_eq!(book_b["workspace"]["pinnedCharts"].as_array().unwrap().len(), 2);
    assert_eq!(book_b["workspace"]["savedCommands"].as_array().unwrap().len(), 2);

    let accts_b = call(Some(&db_b), "ledger.accountBalances", json!({ "bookId": "b1" }))["accounts"]
        .as_array()
        .unwrap()
        .clone();
    assert!(accts_b.iter().any(|a| a["code"] == "8320" && a["name"] == "线缆开关与电工主材"));
    assert!(accts_b.iter().any(|a| a["code"] == "1010" && a["name"] == "备用现金 / 零钱箱"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn adaptive_persona_fingerprinting_baseline_anomaly_unit_economics_and_goals() {
    let dir = std::env::temp_dir().join(format!("obb-adapt-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("adapt.sqlite").to_string_lossy().into_owned();
    let capsules = load_capsules_rpc_payload();
    let owner = json!({ "type": "in_app_owner", "actor_id": "owner-1" });

    // Unconfigured book: owner skips questionnaire and just logs receipts!
    call(
        Some(&db),
        "book.create",
        json!({ "bookId": "b1", "name": "Unconfigured Shop", "country": "CA", "region": "ON", "taxRegistered": true, "openingBankCents": 2_000_000 }),
    );

    // Log 3 Shell gas expenses paid on Credit Card (2000) around $60-$70.
    for (i, amt, d) in [(1, "62.00", "2026-11-01"), (2, "68.00", "2026-11-05"), (3, "65.00", "2026-11-10")] {
        let p = call(
            Some(&db),
            "tools.call",
            json!({
                "bookId": "b1",
                "name": "propose_expense",
                "arguments": { "idempotency_key": format!("sh-{i}"), "amount": amt, "date": d, "merchant": "Shell", "expense_account": "9281", "payment_account": "2000" },
                "callerOrigin": owner,
            }),
        );
        call(
            Some(&db),
            "tools.call",
            json!({ "bookId": "b1", "name": "resolve_proposal", "arguments": { "proposal_id": p["proposalId"], "decision": "approve" }, "callerOrigin": owner }),
        );
    }
    // Also log 2 Home Depot expenses so contractor/rideshare fingerprinting has clear signals; let's add 2 Home Depot + Rona to make contractor win clearly:
    for (i, m, amt, d) in [(1, "Home Depot 电线开关", "380.00", "2026-11-11"), (2, "Rona 水泥木料", "420.00", "2026-11-12"), (3, "Home Depot 主材", "510.00", "2026-11-13")] {
        let p = call(
            Some(&db),
            "tools.call",
            json!({
                "bookId": "b1",
                "name": "propose_expense",
                "arguments": { "idempotency_key": format!("hd-{i}"), "amount": amt, "date": d, "merchant": m },
                "callerOrigin": owner,
            }),
        );
        call(
            Some(&db),
            "tools.call",
            json!({ "bookId": "b1", "name": "resolve_proposal", "arguments": { "proposal_id": p["proposalId"], "decision": "approve" }, "callerOrigin": owner }),
        );
    }

    // 1. Behavioral Fingerprinting: detects "contractor" automatically & emits `industry_auto_detected` probe!
    let insights = call(Some(&db), "persona.insights", json!({ "bookId": "b1", "asOfDate": "2026-11-21" }));
    assert_eq!(insights["inferredIndustry"]["industry"], "contractor");
    assert_eq!(insights["maturity"]["stage"], "starter");
    let probes = call(Some(&db), "probes.evaluate", json!({ "bookId": "b1", "asOfDate": "2026-11-21", "locale": "zh-CN" }));
    assert!(
        probes["alerts"].as_array().unwrap().iter().any(|a| a["probeId"] == "industry_auto_detected"),
        "expected industry_auto_detected probe: {probes}"
    );

    // 2. Merchant Baseline + 3x Anomaly Guard + Beginner Tax Coach Hint:
    // Propose "Shell 650.00" WITHOUT specifying payment_account -> kernel remembers Credit Card "2000" AND flags 10.0x anomaly!
    let anom = call(
        Some(&db),
        "tools.call",
        json!({
            "bookId": "b1",
            "name": "propose_expense",
            "arguments": { "idempotency_key": "sh-typo", "amount": "650.00", "date": "2026-11-18", "merchant": "Shell" },
            "callerOrigin": owner,
        }),
    );
    assert_eq!(anom["details"]["paymentAccount"], "2000", "should auto-pick habitual Credit Card 2000");
    let pending = call(
        Some(&db),
        "tools.call",
        json!({ "bookId": "b1", "name": "list_pending_proposals", "arguments": {}, "callerOrigin": owner }),
    );
    let card_payload = &pending["proposals"][0]["payload"];
    assert_eq!(card_payload["amountAnomaly"]["ratioX10"], 100, "650 vs median 65 = 10.0x");
    assert!(card_payload["taxCoachHint"].as_str().unwrap().contains("带教提示"));

    // 3. Apply inferred contractor pack + post $10,000 income + $2,260 materials -> check Unit Economics & Dynamic Ideas & Goals!
    call(
        Some(&db),
        "industry.apply",
        json!({ "bookId": "b1", "industry": "contractor", "capsules": capsules, "callerOrigin": owner }),
    );
    let inc = call(
        Some(&db),
        "tools.call",
        json!({ "bookId": "b1", "name": "propose_income_or_payment", "arguments": { "idempotency_key": "inc-1", "amount": "11300.00", "date": "2026-11-19", "customer": "Acme" }, "callerOrigin": owner }),
    );
    call(
        Some(&db),
        "tools.call",
        json!({ "bookId": "b1", "name": "resolve_proposal", "arguments": { "proposal_id": inc["proposalId"], "decision": "approve" }, "callerOrigin": owner }),
    );
    let mat = call(
        Some(&db),
        "tools.call",
        json!({ "bookId": "b1", "name": "propose_expense", "arguments": { "idempotency_key": "mat-1", "amount": "2260.00", "date": "2026-11-19", "merchant": "Home Depot" }, "callerOrigin": owner }),
    );
    call(
        Some(&db),
        "tools.call",
        json!({ "bookId": "b1", "name": "resolve_proposal", "arguments": { "proposal_id": mat["proposalId"], "decision": "approve" }, "callerOrigin": owner }),
    );

    call(
        Some(&db),
        "persona.upsertGoal",
        json!({ "bookId": "b1", "kind": "annual_profit", "amount": "120000" }),
    );
    let after = call(Some(&db), "persona.insights", json!({ "bookId": "b1", "asOfDate": "2026-11-21" }));
    assert!(after["inferredIndustry"].is_null(), "industry already set -> no longer suggests");
    assert_eq!(after["unitEconomics"]["metricId"], "job_gross_margin");
    assert_eq!(after["unitEconomics"]["valueFormatted"], "80.0%", "$10k net rev - $2k net materials = 80.0%");
    assert!(
        after["ideas"].as_array().unwrap().iter().any(|x| x["id"] == "fuel_without_mileage"),
        "logged Shell gas with 0 mileage trips -> should surface fuel_without_mileage idea"
    );
    assert!(
        after["goals"].as_array().unwrap().iter().any(|g| g["kind"] == "annual_profit" && g["targetCents"] == 12_000_000),
        "custom $120,000 annual profit goal should be tracked"
    );

    // 4. Verbosity manual override (`concise` -> `veteran` suppresses starter taxCoachHint)
    call(
        Some(&db),
        "book.update",
        json!({ "bookId": "b1", "changes": { "profile": { "verbosity": "concise" } } }),
    );
    assert_eq!(
        call(Some(&db), "persona.insights", json!({ "bookId": "b1", "asOfDate": "2026-11-21" }))["maturity"]["stage"],
        "veteran"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
