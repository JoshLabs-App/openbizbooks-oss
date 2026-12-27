//! 用途：TigerBeetle 式确定性随机状态机乱序压测与 SQLite EXPLAIN QUERY PLAN 索引门禁。

use obb_core::ai_proposals::{list_proposals, CallerOrigin};
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::ledger_db::{
    bootstrap_database, create_book_with_defaults, snapshot_account_balances,
    upsert_merchant_rule, verify_and_repair_book_invariants, void_journal_entry,
};
use obb_core::oplog_sync::{
    apply_pulled_sync_batch, export_book_snapshot, mark_ops_pushed, pending_push_ops, OpEnvelope,
};
use obb_core::sqlite::{DbConn, SqlParam};
use obb_core::module_registry::install_or_update_module;
use obb_core::tools::{call_tool, capsule_tools, propose, ToolContext};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Instant;

const BOOK: &str = "b1";
const NOW: &str = "2026-11-21T12:00:00.000Z";

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self { Self(seed.max(1)) }
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[(self.next() as usize) % items.len()]
    }
}

fn load_catalog() -> Vec<CatalogCapsule> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../modules");
    load_capsule_catalog(&dir).expect("load capsule catalog")
}

fn ctx_mcp(cat: Vec<CatalogCapsule>, dev: &str) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::ExternalMcp { client_id: "sim_ai".into() },
        now_iso: NOW.into(),
        device_id: dev.into(),
        catalog: cat,
    }
}

fn ctx_owner(dev: &str) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: "owner".into() },
        now_iso: NOW.into(),
        device_id: dev.into(),
        catalog: Vec::new(),
    }
}

fn call(conn: &DbConn, ctx: &ToolContext, name: &str, args: Value) -> Value {
    let res = match name {
        "propose_expense" => propose::propose_expense(conn, BOOK, &args, ctx),
        "propose_income_or_payment" => propose::propose_income_or_payment(conn, BOOK, &args, ctx),
        "propose_document_transition" => propose::propose_document_transition(conn, BOOK, &args, ctx),
        "resolve_proposal" => propose::resolve_proposal(conn, BOOK, &args, ctx),
        "propose_invoice" => capsule_tools::propose_invoice(conn, BOOK, &args, ctx),
        "propose_mileage_trip" => capsule_tools::propose_mileage_trip(conn, BOOK, &args, ctx),
        _ => call_tool(conn, BOOK, name, &args, ctx),
    };
    res.unwrap_or_else(|e| panic!("{name} failed: {e:?}"))
}

fn approve(conn: &DbConn, ctx: &ToolContext, staged: &Value, over: Option<Value>) -> Value {
    let pid = staged["proposalId"].as_str().expect("proposalId");
    let mut args = json!({ "proposal_id": pid, "decision": "approve" });
    if let Some(o) = over {
        args["override"] = o;
    }
    call(conn, ctx, "resolve_proposal", args)
}

fn fmt_cents(cents: i64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

fn assert_invariants(conn: &DbConn, seed: u64, step: usize, dev: &str) {
    let rep = verify_and_repair_book_invariants(conn, BOOK, false)
        .unwrap_or_else(|e| panic!("invariants error at seed={seed} step={step} dev={dev}: {e:?}"));
    assert!(
        rep.ok && rep.violations.is_empty(),
        "invariant violation at seed={seed} step={step} dev={dev}: {rep:?}"
    );
}

/// Completely reverses or Fisher-Yates shuffles ops (including multiple ops on the SAME entity!)
/// and injects random duplicate ops to verify full HLC commutativity & idempotency.
fn scramble_and_duplicate_ops(ops: &[OpEnvelope], rng: &mut Rng) -> Vec<OpEnvelope> {
    let mut flat = ops.to_vec();
    if rng.next() % 2 == 0 {
        flat.reverse();
    } else {
        for i in (1..flat.len()).rev() {
            let j = (rng.next() as usize) % (i + 1);
            flat.swap(i, j);
        }
    }
    let mut out = Vec::with_capacity(flat.len() + 4);
    for op in flat {
        out.push(op.clone());
        if rng.next() % 5 == 0 {
            out.push(op);
        }
    }
    out
}

fn sync_one_way(src: &DbConn, dst: &DbConn, cloud_seq: &mut i64, rng: &mut Rng, seed: u64, step: usize) {
    let mut ops = pending_push_ops(src, Some(BOOK), 500).expect("pending_push_ops");
    if ops.is_empty() {
        return;
    }
    let mut acks = Vec::with_capacity(ops.len());
    for op in &mut ops {
        *cloud_seq += 1;
        op.server_seq = Some(*cloud_seq);
        acks.push((op.op_id.clone(), *cloud_seq));
    }
    mark_ops_pushed(src, &acks).expect("mark_ops_pushed");

    let scrambled = scramble_and_duplicate_ops(&ops, rng);
    let applied = apply_pulled_sync_batch(dst, BOOK, None, &scrambled, *cloud_seq, NOW)
        .unwrap_or_else(|e| panic!("apply_pulled_sync_batch failed at seed={seed} step={step}: {e:?}"));
    assert!(applied <= ops.len());

    let replay = apply_pulled_sync_batch(dst, BOOK, None, &scrambled, *cloud_seq, NOW)
        .unwrap_or_else(|e| panic!("duplicate sync replay failed at seed={seed} step={step}: {e:?}"));
    assert_eq!(replay, 0, "duplicate sync batch re-applied ops at seed={seed} step={step}");
}

fn setup_sim_pair(cat: &[CatalogCapsule]) -> (DbConn, DbConn, i64) {
    let dev_a = DbConn::open_in_memory().unwrap();
    let dev_b = DbConn::open_in_memory().unwrap();
    for (dev, name) in [(&dev_a, "dev_a"), (&dev_b, "dev_b")] {
        bootstrap_database(dev).unwrap();
        create_book_with_defaults(dev, BOOK, "Sim Book", "CA", "ON", "CAD", true, 1_000_000, NOW).unwrap();
        for c in cat {
            install_or_update_module(dev, BOOK, &c.spec, None, name, NOW, false).unwrap();
        }
    }
    (dev_a, dev_b, 0)
}

#[test]
fn deterministic_monkey_simulation_preserves_all_accounting_and_sync_invariants() {
    let start = Instant::now();
    let cat = load_catalog();
    let exp_accs = ["8523", "8810", "8811", "9270"];
    let pay_accs = ["1000", "2000"];
    let amounts = [1i64, 10, 99, 113, 1_575, 12_345, 56_500, 125_000, 250_099];
    let dates = ["2026-10-05", "2026-10-19", "2026-11-03", "2026-11-20"];
    let mcp_a = ctx_mcp(Vec::new(), "dev_a");
    let mcp_b = ctx_mcp(Vec::new(), "dev_b");
    let owner_a = ctx_owner("dev_a");
    let owner_b = ctx_owner("dev_b");

    for seed in 1u64..=20 {
        let mut rng = Rng::new(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let (dev_a, dev_b, mut cloud_seq) = setup_sim_pair(&cat);
        let (mut tx_a, mut tx_b) = (Vec::<String>::new(), Vec::<String>::new());

        for step in 0usize..80 {
            let on_a = (rng.next() % 2) == 0;
            let (conn, dev_name, tx_list, mcp, owner) = if on_a {
                (&dev_a, "dev_a", &mut tx_a, &mcp_a, &owner_a)
            } else {
                (&dev_b, "dev_b", &mut tx_b, &mcp_b, &owner_b)
            };
            let idem = format!("s{seed}-st{step}-{dev_name}");
            let date = *rng.pick(&dates);
            let roll = rng.next() % 100;

            if roll < 30 {
                let staged = call(conn, mcp, "propose_expense", json!({
                    "idempotency_key": idem, "amount": fmt_cents(*rng.pick(&amounts)),
                    "amount_is_gross": (rng.next() % 2) == 0,
                    "expense_account": *rng.pick(&exp_accs), "payment_account": *rng.pick(&pay_accs),
                    "merchant": format!("Vendor {}", step % 7), "date": date
                }));
                let pid = staged["proposalId"].as_str().unwrap().to_string();
                match rng.next() % 3 {
                    0 => {
                        let res = approve(conn, owner, &staged, None);
                        tx_list.push(res["proposal"]["resolvedEntityId"].as_str().unwrap().into());
                    }
                    1 => {
                        let over = json!({
                            "amountCents": *rng.pick(&amounts),
                            "expenseAccount": *rng.pick(&exp_accs)
                        });
                        let res = approve(conn, owner, &staged, Some(over));
                        tx_list.push(res["proposal"]["resolvedEntityId"].as_str().unwrap().into());
                    }
                    _ => {
                        call(conn, owner, "resolve_proposal", json!({
                            "proposal_id": pid, "decision": "reject", "reason": "monkey reject"
                        }));
                    }
                }
            } else if roll < 42 {
                let before_bytes = conn.serialize().expect("serialize before dry_run");
                match rng.next() % 3 {
                    0 => {
                        call(conn, mcp, "propose_expense", json!({
                            "idempotency_key": idem, "dry_run": true,
                            "amount": fmt_cents(*rng.pick(&amounts)),
                            "expense_account": *rng.pick(&exp_accs), "date": date
                        }));
                    }
                    1 => {
                        call(conn, mcp, "propose_invoice", json!({
                            "idempotency_key": idem, "dry_run": true, "customer": "DryRun Client",
                            "date": date, "lines": [{ "description": "Consulting", "quantity": 2, "unit_price": "150.00" }]
                        }));
                    }
                    _ => {
                        call(conn, mcp, "propose_mileage_trip", json!({
                            "idempotency_key": idem, "dry_run": true,
                            "distance": 45 + (rng.next() % 500) as i64, "purpose": "DryRun visit", "date": date
                        }));
                    }
                }
                let after_bytes = conn.serialize().expect("serialize after dry_run");
                assert_eq!(before_bytes, after_bytes, "dry_run mutated DB at seed={seed} step={step} dev={dev_name}");
            } else if roll < 62 {
                let unit_cents = 500 + ((rng.next() % 200) as i64) * 100;
                let qty = 1 + (rng.next() % 3) as i64;
                let inv_s = call(conn, mcp, "propose_invoice", json!({
                    "idempotency_key": format!("{idem}-inv"), "customer": format!("Cust-{seed}-{}", step % 5),
                    "date": date, "tax_exempt": (rng.next() % 4) == 0,
                    "lines": [{ "description": "Work", "quantity": qty, "unit_price": fmt_cents(unit_cents) }]
                }));
                approve(conn, owner, &inv_s, None);
                let inv_id = inv_s["details"]["invoiceId"].as_str().unwrap().to_string();
                let total_cents = inv_s["card"]["totalCents"].as_i64().unwrap();

                let iss_s = call(conn, mcp, "propose_document_transition", json!({
                    "idempotency_key": format!("{idem}-iss"), "doc_id": inv_id, "action": "issue"
                }));
                approve(conn, owner, &iss_s, None);

                let pay_cents = if (rng.next() % 2) == 0 && total_cents >= 2 { total_cents / 2 } else { total_cents };
                let pay_s = call(conn, mcp, "propose_income_or_payment", json!({
                    "idempotency_key": format!("{idem}-pay"), "amount": fmt_cents(pay_cents),
                    "invoice_id": inv_id, "date": date
                }));
                approve(conn, owner, &pay_s, None);
            } else if roll < 75 {
                let mil_s = call(conn, mcp, "propose_mileage_trip", json!({
                    "idempotency_key": idem, "distance": 10 + (rng.next() % 2500) as i64,
                    "purpose": format!("Trip {step}"), "date": date
                }));
                approve(conn, owner, &mil_s, None);
            } else if roll < 85 && !tx_list.is_empty() {
                let idx = (rng.next() as usize) % tx_list.len();
                let tx_id = tx_list.swap_remove(idx);
                conn.in_transaction(|db| void_journal_entry(db, BOOK, &tx_id, dev_name, NOW, true))
                    .unwrap_or_else(|e| panic!("void_journal_entry failed at seed={seed} step={step}: {e:?}"));
            } else {
                if (rng.next() % 2) == 0 {
                    sync_one_way(&dev_a, &dev_b, &mut cloud_seq, &mut rng, seed, step);
                    sync_one_way(&dev_b, &dev_a, &mut cloud_seq, &mut rng, seed, step);
                } else {
                    sync_one_way(&dev_b, &dev_a, &mut cloud_seq, &mut rng, seed, step);
                    sync_one_way(&dev_a, &dev_b, &mut cloud_seq, &mut rng, seed, step);
                }
                assert_invariants(&dev_a, seed, step, "dev_a");
                assert_invariants(&dev_b, seed, step, "dev_b");
                continue;
            }

            assert_invariants(conn, seed, step, dev_name);
        }

        sync_one_way(&dev_a, &dev_b, &mut cloud_seq, &mut rng, seed, 80);
        sync_one_way(&dev_b, &dev_a, &mut cloud_seq, &mut rng, seed, 80);
        assert!(pending_push_ops(&dev_a, Some(BOOK), 100).unwrap().is_empty());
        assert!(pending_push_ops(&dev_b, Some(BOOK), 100).unwrap().is_empty());
        assert_invariants(&dev_a, seed, 80, "dev_a_final");
        assert_invariants(&dev_b, seed, 80, "dev_b_final");

        let snap = export_book_snapshot(&dev_a, BOOK, cloud_seq).unwrap();
        let dev_c = DbConn::open_in_memory().unwrap();
        bootstrap_database(&dev_c).unwrap();
        apply_pulled_sync_batch(&dev_c, BOOK, Some(&snap), &[], cloud_seq, NOW).unwrap();
        assert_invariants(&dev_c, seed, 80, "dev_c_final");
        assert!(list_proposals(&dev_c, BOOK, None).unwrap().is_empty());

        let bal_a = snapshot_account_balances(&dev_a, BOOK).unwrap();
        let bal_b = snapshot_account_balances(&dev_b, BOOK).unwrap();
        let bal_c = snapshot_account_balances(&dev_c, BOOK).unwrap();
        assert_eq!(bal_a, bal_b, "seed={seed}: dev_a != dev_b balances after full sync");
        assert_eq!(bal_a, bal_c, "seed={seed}: dev_a != dev_c balances after snapshot restore");
    }

    let elapsed = start.elapsed();
    eprintln!("deterministic_monkey_simulation (20 seeds x 80 steps = 1600 steps): {elapsed:?}");
}

#[test]
fn hot_queries_use_indexes_under_explain_query_plan() {
    let cat = load_catalog();
    let conn = DbConn::open_in_memory().unwrap();
    bootstrap_database(&conn).unwrap();
    create_book_with_defaults(&conn, BOOK, "Index Gate", "CA", "ON", "CAD", true, 500_000, NOW).unwrap();

    let mcp = ctx_mcp(cat, "dev_idx");
    let owner = ctx_owner("dev_idx");
    let mod_s = call(&conn, &mcp, "propose_module_toggle", json!({
        "idempotency_key": "idx-mod", "module_id": "mod-invoicing", "operation": "install"
    }));
    approve(&conn, &owner, &mod_s, None);

    upsert_merchant_rule(&conn, BOOK, "Coffee Shop", "8523", Some("1000"), "HST", true, "dev_idx", NOW).unwrap();
    let exp_s = call(&conn, &mcp, "propose_expense", json!({
        "idempotency_key": "idx-exp-1", "amount": "113.00", "merchant": "Coffee Shop", "date": "2026-11-20"
    }));
    approve(&conn, &owner, &exp_s, None);
    call(&conn, &mcp, "propose_expense", json!({
        "idempotency_key": "idx-exp-pending", "amount": "45.00", "merchant": "Stationery", "date": "2026-11-21"
    }));
    let inv_s = call(&conn, &mcp, "propose_invoice", json!({
        "idempotency_key": "idx-inv-1", "customer": "Acme", "date": "2026-11-20",
        "lines": [{ "description": "Dev", "quantity": 1, "unit_price": "500.00" }]
    }));
    approve(&conn, &owner, &inv_s, None);

    let checks: &[(&str, &[SqlParam])] = &[
        (
            "EXPLAIN QUERY PLAN SELECT id, total_cents FROM transactions WHERE book_id = ? AND date = ? AND status = ?",
            &[BOOK.into(), "2026-11-20".into(), "posted".into()],
        ),
        (
            "EXPLAIN QUERY PLAN SELECT id, debit_cents, credit_cents FROM transaction_lines WHERE transaction_id = ? ORDER BY line_no ASC",
            &["tx:none".into()],
        ),
        (
            "EXPLAIN QUERY PLAN SELECT id, debit_cents, credit_cents FROM transaction_lines WHERE account_id = ?",
            &["b1:1000".into()],
        ),
        (
            "EXPLAIN QUERY PLAN SELECT id, status FROM jm_module_docs WHERE book_id = ? AND module_id = ? AND status = ? ORDER BY doc_date ASC",
            &[BOOK.into(), "mod-invoicing".into(), "draft".into()],
        ),
        (
            "EXPLAIN QUERY PLAN SELECT id FROM ai_proposals WHERE book_id = ? AND status = ? ORDER BY created_at DESC",
            &[BOOK.into(), "pending".into()],
        ),
        (
            "EXPLAIN QUERY PLAN SELECT id FROM merchant_rules WHERE book_id = ? AND merchant_pattern = ?",
            &[BOOK.into(), "coffee shop".into()],
        ),
        (
            "EXPLAIN QUERY PLAN SELECT op_id FROM jm_oplog WHERE server_seq IS NULL AND book_id = ? ORDER BY hlc ASC LIMIT 100",
            &[BOOK.into()],
        ),
    ];

    let forbidden = [
        "SCAN transactions", "SCAN transaction_lines", "SCAN jm_module_docs",
        "SCAN ai_proposals", "SCAN merchant_rules", "SCAN jm_oplog",
    ];

    for (sql, params) in checks {
        let rows = conn.query_json_rows(sql, params).expect("explain query plan");
        assert!(!rows.is_empty(), "empty EXPLAIN QUERY PLAN for: {sql}");
        let joined: String = rows
            .iter()
            .filter_map(|r| r.get("detail").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join(" | ");
        assert!(
            joined.contains("SEARCH") && joined.contains("INDEX"),
            "expected SEARCH + INDEX in query plan for `{sql}`, got: {joined}"
        );
        for bad in forbidden {
            assert!(!joined.contains(bad), "unexpected unindexed `{bad}` in `{sql}`: {joined}");
        }
    }
}
