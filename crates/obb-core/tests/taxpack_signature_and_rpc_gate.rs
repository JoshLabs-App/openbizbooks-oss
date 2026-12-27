//! P0-6 验收：自制税包自称官方被拒、签名篡改被拒、外部身份直写 RPC 被拒；
//! 官方税包正常加载、区域税包销售税参考预览照常、老板本机操作零回归。

use obb_core::rpc::invoke_json;
use obb_core::rpc_gate::{gate_rpc, EXTERNAL_RPCS, OWNER_ONLY_RPCS};
use obb_core::taxpack::{
    active_taxpack, hot_swap_taxpack, taxpack_signature_message,
    verify_taxpack_signature_with_key, TaxPack, TaxPackSignature,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn official_pack_raw() -> String {
    fs::read_to_string(repo_root().join("modules/taxpacks/ca-us-2026/taxpack.json")).unwrap()
}

fn official_signature() -> TaxPackSignature {
    let manifest: Value = serde_json::from_str(
        &fs::read_to_string(repo_root().join("modules/taxpacks/ca-us-2026/manifest.json"))
            .unwrap(),
    )
    .unwrap();
    serde_json::from_value(manifest["signature"].clone()).unwrap()
}

fn rpc(method: &str, params: Value) -> Value {
    let raw = invoke_json(
        Some(":memory:"),
        &json!({ "method": method, "params": params }).to_string(),
    );
    serde_json::from_str(&raw).unwrap()
}

const EXTERNAL: fn() -> Value = || json!({ "type": "external_mcp", "client_id": "claude" });
const OWNER: fn() -> Value = || json!({ "type": "in_app_owner", "actor_id": "owner" });

#[test]
fn embedded_official_pack_verifies_and_loads() {
    let pack = active_taxpack();
    assert_eq!(pack.pack_id, "taxpack-2026");
    assert!(pack.is_official, "embedded pack must verify as official");
    let info = rpc("core.info", json!({}));
    assert_eq!(info["data"]["taxpackOfficial"], json!(true));
}

#[test]
fn self_made_pack_claiming_official_is_rejected() {
    // 自制包：改税率 + 自报 isOfficial=true + 自带自验哈希，旧后门全放行。
    let mut forged: Value = serde_json::from_str(&official_pack_raw()).unwrap();
    forged["isOfficial"] = json!(true);
    forged["salesTax"]["caProvinces"]["ON"][0]["rate"] = json!(0.01);
    let forged_raw = forged.to_string();

    // isOfficial 自报被忽略：反序列化后官方身份为 false。
    let parsed: TaxPack = serde_json::from_str(&forged_raw).unwrap();
    assert!(!parsed.is_official, "isOfficial must never be self-reported");

    let before = active_taxpack();
    let err = hot_swap_taxpack(&forged_raw, None, None).unwrap_err();
    assert_eq!(err.code, "TAXPACK_SIGNATURE_INVALID");
    assert_eq!(active_taxpack().version, before.version, "active pack must be unchanged");

    // 借官方签名信封套自制包：字节对不上，验签失败。
    let err = hot_swap_taxpack(&forged_raw, None, Some(&official_signature())).unwrap_err();
    assert_eq!(err.code, "TAXPACK_SIGNATURE_INVALID");
    assert_eq!(active_taxpack().version, before.version);
}

#[test]
fn tampered_signature_and_wrong_key_are_rejected() {
    let raw = official_pack_raw();
    let mut sig = official_signature();
    // 签名篡改一位。
    let mut chars: Vec<char> = sig.sig.chars().collect();
    chars[0] = if chars[0] == '0' { '1' } else { '0' };
    sig.sig = chars.into_iter().collect();
    let err = hot_swap_taxpack(&raw, None, Some(&sig)).unwrap_err();
    assert_eq!(err.code, "TAXPACK_SIGNATURE_INVALID", "tampered signature must be rejected");

    // 错钥匙：测试钥匙对给同一税包签名，签名本身有效但不是官方钥匙。
    use ed25519_dalek::{Signer, SigningKey};
    let test_key = SigningKey::from_bytes(&[7u8; 32]);
    let pack: TaxPack = serde_json::from_str(&raw).unwrap();
    let message = taxpack_signature_message(&pack.pack_id, &pack.version, &raw);
    let test_sig = test_key.sign(&message);
    let test_sig_hex: String = test_sig.to_bytes().iter().map(|b| format!("{b:02x}")).collect();
    let test_pub_hex: String = test_key
        .verifying_key()
        .to_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert!(
        verify_taxpack_signature_with_key(
            &test_pub_hex,
            &pack.pack_id,
            &pack.version,
            &raw,
            &test_sig_hex
        ),
        "test-key signature is cryptographically valid"
    );
    // 冒充官方 keyId + 测试钥匙签名 → 拒。
    let forged_sig = TaxPackSignature {
        alg: "ed25519".into(),
        key_id: official_signature().key_id,
        sig: test_sig_hex.clone(),
    };
    let err = hot_swap_taxpack(&raw, None, Some(&forged_sig)).unwrap_err();
    assert_eq!(err.code, "TAXPACK_SIGNATURE_INVALID", "wrong-key signature must be rejected");
    // 未知 keyId → 拒。
    let unknown_sig = TaxPackSignature {
        alg: "ed25519".into(),
        key_id: "attacker-key".into(),
        sig: test_sig_hex,
    };
    let err = hot_swap_taxpack(&raw, None, Some(&unknown_sig)).unwrap_err();
    assert_eq!(err.code, "TAXPACK_SIGNATURE_INVALID");
}

#[test]
fn official_signed_hot_swap_still_works_via_rpc() {
    let raw = official_pack_raw();
    let sig = official_signature();
    let res = rpc(
        "taxpack.hotSwap",
        json!({
            "json": raw,
            "signature": { "alg": sig.alg, "keyId": sig.key_id, "sig": sig.sig },
            "callerOrigin": OWNER(),
        }),
    );
    assert_eq!(res["ok"], json!(true), "owner + official signature must swap: {res}");
    assert_eq!(res["data"]["official"], json!(true));
    assert!(active_taxpack().is_official);
}

#[test]
fn external_identity_cannot_hot_swap_or_direct_write() {
    // 外部身份连带官方签名的 hotSwap 也不能调（owner-only）。
    let raw = official_pack_raw();
    let sig = official_signature();
    let res = rpc(
        "taxpack.hotSwap",
        json!({
            "json": raw,
            "signature": { "alg": sig.alg, "keyId": sig.key_id, "sig": sig.sig },
            "callerOrigin": EXTERNAL(),
        }),
    );
    assert_eq!(res["ok"], json!(false));
    assert_eq!(res["errorDetail"]["code"], json!("DIRECT_RPC_FORBIDDEN"));

    for method in [
        "ledger.postJournal",
        "moduleDoc.transitionStatus",
        "moduleDoc.upsert",
        "book.create",
        "proposal.resolve",
        "sync.applyPull",
        "module.install",
        "period.close",
        "bank.stageCsvImport",
    ] {
        let res = rpc(method, json!({ "bookId": "b1", "callerOrigin": EXTERNAL() }));
        assert_eq!(res["ok"], json!(false), "{method} must be refused for external");
        assert_eq!(
            res["errorDetail"]["code"],
            json!("DIRECT_RPC_FORBIDDEN"),
            "{method} must fail at the gate, got {res}"
        );
    }
}

#[test]
fn gate_classification_covers_every_rpc_exactly() {
    // 外部身份：直写面全拒、只读/提议面全放行（门禁层，不进处理器）。
    for method in OWNER_ONLY_RPCS {
        let err = gate_rpc(method, &json!({ "callerOrigin": EXTERNAL() })).unwrap_err();
        assert_eq!(err.code, "DIRECT_RPC_FORBIDDEN", "{method}");
        gate_rpc(method, &json!({ "callerOrigin": OWNER() }))
            .unwrap_or_else(|e| panic!("owner must pass gate for {method}: {e:?}"));
    }
    for method in EXTERNAL_RPCS {
        gate_rpc(method, &json!({ "callerOrigin": EXTERNAL() }))
            .unwrap_or_else(|e| panic!("external must pass gate for {method}: {e:?}"));
    }
    // 分类表与四个处理器的 match 臂逐一核对：新增 RPC 未分类即失败。
    let mut handler_rpcs = BTreeSet::new();
    for file in ["rpc.rs", "rpc_handlers.rs", "rpc_ext.rs", "rpc_evolve.rs"] {
        let src = fs::read_to_string(repo_root().join(format!("crates/obb-core/src/{file}")))
            .unwrap();
        for line in src.lines() {
            let line = line.trim();
            if line.starts_with('"') && line.contains("\" =>") {
                for part in line.split('|') {
                    let name = part.trim().trim_start_matches('"');
                    if let Some(end) = name.find('"') {
                        let name = &name[..end];
                        if name.contains('.') {
                            handler_rpcs.insert(name.to_string());
                        }
                    }
                }
            }
        }
    }
    let classified: BTreeSet<String> = EXTERNAL_RPCS
        .iter()
        .chain(OWNER_ONLY_RPCS.iter())
        .map(|s| s.to_string())
        .collect();
    assert_eq!(
        handler_rpcs, classified,
        "every RPC handler must be classified in rpc_gate.rs exactly once"
    );
}

#[test]
fn owner_local_direct_write_has_zero_regression() {
    // 老板本机：显式 owner 与缺省（可信嵌入方）都能直写。
    for params in [
        json!({ "bookId": "b1", "name": "我的账本", "callerOrigin": OWNER() }),
        json!({ "bookId": "b2", "name": "我的账本" }),
    ] {
        let res = rpc("book.create", params);
        assert_eq!(res["ok"], json!(true), "owner book.create must work: {res}");
    }
    // 外部只读面照常。
    let res = rpc(
        "tax.salesTax",
        json!({ "subtotal": 100.0, "province": "ON", "callerOrigin": EXTERNAL() }),
    );
    assert_eq!(res["ok"], json!(true), "external sales-tax calc must work: {res}");
}

#[test]
fn regional_pack_preview_still_works_for_external() {
    // 区域税包销售税参考预览照常（外部身份可校验，永不冒充官方）。
    let regional = json!({
        "schema": "obb.regional-taxpack/v1",
        "country": "DE",
        "currency": "EUR",
        "effectiveYear": 2026,
        "salesTaxes": [
            { "code": "USt", "name": "Umsatzsteuer (Regelsatz)", "rateBps": 1900, "appliesTo": "standard" }
        ],
        "sources": [{ "url": "https://www.bzst.de/DE/Unternehmen/Umsatzsteuer/umsatzsteuer_node.html", "title": "BZSt Umsatzsteuer", "publisher": "Bundeszentralamt für Steuern" }],
        "status": "draft"
    });
    let res = rpc(
        "taxpack.validateRegional",
        json!({ "raw": regional.to_string(), "callerOrigin": EXTERNAL() }),
    );
    assert_eq!(res["ok"], json!(true), "regional preview must keep working: {res}");
    assert_eq!(res["data"]["validated"]["isOfficial"], json!(false));
}
