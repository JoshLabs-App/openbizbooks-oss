//! 用途：内置 2026 加美税率与工资税表加载、官方 Ed25519 验签与热切换注册表（P0-6）。
//! Official TaxPack registry with Ed25519 signature verification.
//!
//! Embeds the compiled 2026 pack as an offline-first guarantee (`EMBEDDED_TAXPACK_JSON`).
//! A pack counts as official ONLY when its exact bytes carry a valid signature from a
//! compiled-in official public key (see `docs/TAXPACK-SIGNING.md` for key custody and
//! rotation). `isOfficial` inside pack JSON is ignored — it can never be self-reported.
//! Hot-swap therefore only ever swaps official → official; self-made packs claiming to
//! be official are rejected, and regional reference packs keep using the sales-tax
//! preview path (`regional_pack.rs`), never this registry.

use crate::errors::{CoreError, CODE_TAXPACK_SIGNATURE_INVALID};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock, RwLock};

const EMBEDDED_TAXPACK_JSON: &str =
    include_str!("../../../modules/taxpacks/ca-us-2026/taxpack.json");

/// 官方税包签名公钥（Ed25519，32 字节原始公钥 hex）。轮换：新钥匙先加进列表并重签
/// 税包随内核热更上线，旧钥匙保留一个版本周期后再移除（docs/TAXPACK-SIGNING.md）。
/// 私钥永不进仓库/内核，只存于维护方安全通道，签名走 `scripts/sign-taxpack.mjs`。
pub const OFFICIAL_TAXPACK_KEYS: &[(&str, &str)] = &[(
    "obb-taxpack-ed25519-2026-1",
    "261b5f08699f7355d3f5d42fcb14595c5ecbc4812920f351f407bcb3ef1fee7a",
)];

/// 内置税包的官方签名（与 `modules/taxpacks/ca-us-2026/manifest.json` 的
/// `signature` 一致）。税包字节一改必须重签，否则内置包验签失败、官方身份失效，
/// 工资/T4 隔离阻断点随即拦截——测试套件会先于上线抓到这件事。
const EMBEDDED_TAXPACK_SIGNATURE: (&str, &str) = (
    "obb-taxpack-ed25519-2026-1",
    "16907da73e6b1f79251dc0e8459de6b3c78a34f4e7694e34eb9e466e0520414da03c1167a62f448fe93d1b590d0026a700b1ad3be4b52a6243bfedc13f730607",
);

/// 签名消息格式（与 `scripts/sign-taxpack.mjs` 逐字一致）：
/// `obb-taxpack/v1\n{packId}\n{version}\n{sha256hex(税包原始字节)}`
pub fn taxpack_signature_message(pack_id: &str, version: &str, raw_json: &str) -> Vec<u8> {
    format!(
        "obb-taxpack/v1\n{pack_id}\n{version}\n{}",
        sha256_hex(raw_json.as_bytes())
    )
    .into_bytes()
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if s.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let bytes = s.as_bytes();
    let nibble = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    for pair in bytes.chunks_exact(2) {
        out.push((nibble(pair[0])? << 4) | nibble(pair[1])?);
    }
    Some(out)
}

/// 用指定公钥验签（纯函数，测试可用测试钥匙对覆盖篡改/错钥匙）。
pub fn verify_taxpack_signature_with_key(
    public_key_hex: &str,
    pack_id: &str,
    version: &str,
    raw_json: &str,
    signature_hex: &str,
) -> bool {
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    let Some(pub_bytes) = hex_decode(public_key_hex) else { return false };
    let Ok(pub_arr) = <[u8; 32]>::try_from(pub_bytes.as_slice()) else { return false };
    let Ok(verifying_key) = VerifyingKey::from_bytes(&pub_arr) else { return false };
    let Some(sig_bytes) = hex_decode(signature_hex) else { return false };
    let Ok(sig_arr) = <[u8; 64]>::try_from(sig_bytes.as_slice()) else { return false };
    let signature = Signature::from_bytes(&sig_arr);
    let message = taxpack_signature_message(pack_id, version, raw_json);
    verifying_key.verify(&message, &signature).is_ok()
}

/// 官方验签：`key_id` 必须在编译进内核的官方公钥列表里且签名有效。
pub fn verify_official_taxpack_signature(
    key_id: &str,
    pack_id: &str,
    version: &str,
    raw_json: &str,
    signature_hex: &str,
) -> bool {
    OFFICIAL_TAXPACK_KEYS
        .iter()
        .find(|(id, _)| *id == key_id)
        .map(|(_, pub_hex)| {
            verify_taxpack_signature_with_key(pub_hex, pack_id, version, raw_json, signature_hex)
        })
        .unwrap_or(false)
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaxPack {
    pub schema_version: u32,
    pub pack_id: String,
    pub version: String,
    /// 官方身份只由内核验签后置位；JSON 里自报的 `isOfficial` 一律忽略（P0-6）。
    #[serde(default, skip_deserializing)]
    pub is_official: bool,
    pub sales_tax: SalesTaxConfig,
    pub mileage: MileageConfig,
    pub reports: ReportsConfig,
    pub payroll: PayrollTables,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SalesTaxConfig {
    pub gst_registration_threshold: f64,
    pub gst_reporting_annual_max: f64,
    pub gst_reporting_quarterly_max: f64,
    pub ca_provinces: HashMap<String, Vec<TaxComponentSpec>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TaxComponentSpec {
    #[serde(rename = "type")]
    pub tax_type: String,
    pub rate: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MileageConfig {
    pub ca_first_tier_km: f64,
    pub ca_territory_bonus: f64,
    pub ca_territories: Vec<String>,
    pub ca_tier_rates: HashMap<String, [f64; 2]>,
    pub us_flat_rates: HashMap<String, f64>,
    /// 年内改过的美国费率：键是年份，值按日期升序；`from` 当天及以后用 `rate`（IRS 2026 年 7 月 1 日起 0.76）。
    /// 缺省没有改动；不带日期的调用仍用 `us_flat_rates` 的全年费率。
    #[serde(default)]
    pub us_rate_changes: HashMap<String, Vec<UsRateChange>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsRateChange {
    pub from: String,
    pub rate: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportsConfig {
    pub t2125_labels: HashMap<String, String>,
    pub gifi_labels: HashMap<String, String>,
    #[serde(rename = "scheduleCLabels")]
    pub schedule_c_labels: HashMap<String, String>,
    pub quick_method_rates: HashMap<String, f64>,
    pub nec_reporting_threshold: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BracketTable {
    pub thresholds: Vec<f64>,
    pub rates: Vec<f64>,
    pub constants: Vec<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvincialMeta {
    pub default_tcp: f64,
    pub tax_reduction_base: Option<f64>,
    pub tax_reduction_income_cutoff: Option<f64>,
    pub tax_reduction_phase_out_end: Option<f64>,
    pub k5p_threshold: Option<f64>,
    pub k5p_rate: Option<f64>,
    pub lcp_max: Option<f64>,
    pub lcp_rate: Option<f64>,
    pub uses_provincial_cea: Option<bool>,
    /// 安省附加税两档门槛（T4127 的 V1：T4 超过 `surtax_lower` 部分 20%，超过 `surtax_upper` 再加 36%）。
    /// 缺省沿用 2026 的 5818 / 7446，所以 2026 税表不用动。
    #[serde(default)]
    pub surtax_lower: Option<f64>,
    #[serde(default)]
    pub surtax_upper: Option<f64>,
}

/// 联邦基本个人免税额 BPAF 公式参数（T4127 第 2 章）：NI ≤ lower_ni 取 max；NI ≥ upper_ni 取 min；
/// 中间按 max − (NI − lower_ni) × slope_numerator / slope_denominator 线性递减，结果四舍五入到分。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BpafSpec {
    pub max: f64,
    pub min: f64,
    pub lower_ni: f64,
    pub upper_ni: f64,
    pub slope_numerator: f64,
    pub slope_denominator: f64,
}

/// 曼省基本个人免税额 BPAMB 公式参数：NI ≤ lower_ni 取 max；NI ≥ upper_ni 取 0；中间按 max × (upper_ni − NI)/(upper_ni − lower_ni)。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BpambSpec {
    pub max: f64,
    pub lower_ni: f64,
    pub upper_ni: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaEdition {
    pub id: String,
    pub federal_lowest_rate: f64,
    pub federal: BracketTable,
    pub provincial: HashMap<String, BracketTable>,
    pub provincial_meta: HashMap<String, ProvincialMeta>,
    pub cea: f64,
    pub ympe: f64,
    pub cpp_basic_exemption: f64,
    pub cpp_total_rate: f64,
    pub cpp_base_rate: f64,
    pub cpp2_rate: f64,
    pub cpp_max_total: f64,
    pub cpp_max_base: f64,
    pub cpp_max2: f64,
    pub qpp_total_rate: f64,
    pub qpp_base_rate: f64,
    pub qpp_max_total: f64,
    pub qpp_max_base: f64,
    pub ei_employee_rate: f64,
    pub ei_employer_rate: f64,
    pub ei_max_employee: f64,
    pub ei_qc_employee_rate: f64,
    pub ei_qc_employer_rate: f64,
    pub ei_qc_max_employee: f64,
    pub qpip_employee_rate: f64,
    pub qpip_employer_rate: f64,
    pub qpip_max_employee: f64,
    pub qc_federal_abatement: f64,
    /// 缺省（2026 税表）用内核里写死的 2026 公式常数；2027 起税表自带。
    #[serde(default)]
    pub bpaf: Option<BpafSpec>,
    #[serde(default)]
    pub bpamb: Option<BpambSpec>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QcTable {
    pub thresholds: Vec<f64>,
    pub rates: Vec<f64>,
    pub constants: Vec<f64>,
    pub basic_personal: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsFica {
    pub edition: String,
    pub ss_employee_rate: f64,
    pub ss_employer_rate: f64,
    pub ss_wage_base: f64,
    pub medicare_employee_rate: f64,
    pub medicare_employer_rate: f64,
    pub add_medicare_rate: f64,
    pub add_medicare_threshold: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateBracketProfile {
    pub standard_deduction: f64,
    pub thresholds: Vec<f64>,
    pub rates: Vec<f64>,
    pub supplemental_rate: f64,
}

pub type StateBracketSchedule = HashMap<String, StateBracketProfile>;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pub15tRow {
    pub at_least: f64,
    pub but_less_than: Option<f64>,
    pub base: f64,
    pub rate: f64,
    pub excess_over: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct WageAdjustment {
    pub married_joint: f64,
    pub other: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MdCounty {
    pub code: String,
    pub rate: f64,
    pub label_en: String,
    pub label_zh: String,
}

/// 美国联邦工资预扣与 FICA 的「某一年」税表（2027 起）。2026 的仍放在 `PayrollTables` 顶层字段（老内核兼容）。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsEdition {
    pub us_fica: UsFica,
    pub pub15t_standard: HashMap<String, Vec<Pub15tRow>>,
    pub pub15t_checkbox: HashMap<String, Vec<Pub15tRow>>,
    pub pub15t_wage_adjustment: WageAdjustment,
}

/// 某个发薪日实际使用的美国联邦税表（引用）。
pub struct UsFederalTables<'a> {
    pub fica: &'a UsFica,
    pub standard: &'a HashMap<String, Vec<Pub15tRow>>,
    pub checkbox: &'a HashMap<String, Vec<Pub15tRow>>,
    pub wage_adjustment: &'a WageAdjustment,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PayrollTables {
    pub ca_editions: HashMap<String, CaEdition>,
    pub qc: QcTable,
    pub us_fica: UsFica,
    pub us_nyc_schedule: StateBracketSchedule,
    pub us_state_flat_rate: HashMap<String, f64>,
    pub us_state_brackets: HashMap<String, StateBracketSchedule>,
    pub us_md_counties: Vec<MdCounty>,
    pub pub15t_standard: HashMap<String, Vec<Pub15tRow>>,
    pub pub15t_checkbox: HashMap<String, Vec<Pub15tRow>>,
    pub pub15t_wage_adjustment: WageAdjustment,
    /// 2027 起的美国联邦税表，键是年份（如 "2027"）。没有的年份回落到顶层 2026 字段。
    #[serde(default)]
    pub us_editions: HashMap<String, UsEdition>,
    /// 各地区税表（美国州 / 地方、魁省省税）覆盖到的年份；缺省或缺项表示不做地区提示。
    /// 联邦与 FICA、加拿大联邦与 CPP/EI 升到新一年后，这些地区税表可能还停在旧年份，年份护栏据此另给提示。
    #[serde(default)]
    pub regional_table_years: HashMap<String, i32>,
}

fn year_prefix(s: &str) -> Option<i32> {
    let head = s.trim().get(0..4)?;
    if !head.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    head.parse().ok()
}

impl PayrollTables {
    /// 按发薪日挑加拿大 T4127 版本：取不晚于发薪年份的最新年份；该年 7 月 1 日起优先 `YYYY-jul`，没有就用 `YYYY-jan`。
    /// 发薪日年份早于所有税表时用最早的一年；日期读不出年份按 2026 处理（沿用旧行为）。
    pub fn ca_edition_for_pay_date(&self, pay_date: &str) -> &CaEdition {
        let year = year_prefix(pay_date).unwrap_or(2026);
        let month_day = pay_date.get(5..10).unwrap_or("01-01");
        self.pick_ca_edition(year, month_day >= "07-01")
    }

    /// 按年份挑加拿大版本（年终汇总用）：取该年最后一版（有 jul 用 jul）。
    pub fn ca_edition_for_year(&self, year: i32) -> &CaEdition {
        self.pick_ca_edition(year, true)
    }

    fn pick_ca_edition(&self, year: i32, second_half: bool) -> &CaEdition {
        let years: Vec<i32> = self.ca_editions.keys().filter_map(|k| year_prefix(k)).collect();
        let latest_not_after = years.iter().copied().filter(|y| *y <= year).max();
        let chosen = latest_not_after.or_else(|| years.iter().copied().min()).unwrap_or(2026);
        let jan = self.ca_editions.get(&format!("{chosen}-jan"));
        let jul = self.ca_editions.get(&format!("{chosen}-jul"));
        let hit = if second_half { jul.or(jan) } else { jan.or(jul) };
        hit.or_else(|| self.ca_editions.get("2026-jan"))
            .or_else(|| self.ca_editions.values().next())
            .expect("CA T4127 edition missing")
    }

    /// 按发薪年份挑美国联邦税表：取不晚于发薪年份的最新年份；早于所有年份时用最早的（顶层 2026）。
    pub fn us_federal_for_year(&self, year: i32) -> UsFederalTables<'_> {
        let base_year = year_prefix(&self.us_fica.edition).unwrap_or(2026);
        let mut best: Option<(i32, &UsEdition)> = None;
        for (k, e) in &self.us_editions {
            if let Some(y) = year_prefix(k) {
                if y <= year && y > base_year && best.map(|(by, _)| y > by).unwrap_or(true) {
                    best = Some((y, e));
                }
            }
        }
        match best {
            Some((_, e)) => UsFederalTables {
                fica: &e.us_fica,
                standard: &e.pub15t_standard,
                checkbox: &e.pub15t_checkbox,
                wage_adjustment: &e.pub15t_wage_adjustment,
            },
            None => UsFederalTables {
                fica: &self.us_fica,
                standard: &self.pub15t_standard,
                checkbox: &self.pub15t_checkbox,
                wage_adjustment: &self.pub15t_wage_adjustment,
            },
        }
    }

    pub fn us_federal_for_pay_date(&self, pay_date: &str) -> UsFederalTables<'_> {
        self.us_federal_for_year(year_prefix(pay_date).unwrap_or(2026))
    }
}

static ACTIVE_TAXPACK: OnceLock<RwLock<Arc<TaxPack>>> = OnceLock::new();

fn registry() -> &'static RwLock<Arc<TaxPack>> {
    ACTIVE_TAXPACK.get_or_init(|| {
        let mut embedded: TaxPack = serde_json::from_str(EMBEDDED_TAXPACK_JSON)
            .expect("embedded ca-us-2026/taxpack.json must parse");
        // 内置包同样过验签才认官方；字节被改而未重签时官方身份失效（隔离阻断点拦截），
        // 但税率表本身仍可读，销售税参考预览照常，不让应用打不开。
        let (key_id, sig_hex) = EMBEDDED_TAXPACK_SIGNATURE;
        embedded.is_official = verify_official_taxpack_signature(
            key_id,
            &embedded.pack_id,
            &embedded.version,
            EMBEDDED_TAXPACK_JSON,
            sig_hex,
        );
        RwLock::new(Arc::new(embedded))
    })
}

pub fn active_taxpack() -> Arc<TaxPack> {
    registry().read().expect("taxpack lock poisoned").clone()
}

/// Returns `(is_official, active_pack_id)` for a book.
/// Only CA and US books backed by the official embedded/verified CA/US TaxPack without
/// an active third-party/draft regional taxpack override are considered official.
pub fn is_official_taxpack_for_book(conn: &crate::sqlite::DbConn, book_id: &str) -> Result<(bool, String), CoreError> {
    let row = conn
        .query_json_rows(
            "SELECT country, active_taxpack_id FROM books WHERE id = ?",
            &[book_id.into()],
        )?
        .pop();
    let Some(b) = row else {
        return Err(CoreError::not_found("BOOK_NOT_FOUND", format!("book '{book_id}' not found")));
    };
    let country = b.get("country").and_then(|v| v.as_str()).unwrap_or("").to_ascii_uppercase();
    let pack_id = b.get("active_taxpack_id").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let has_regional_override = conn
        .query_i64(
            "SELECT COUNT(*) FROM module_registry WHERE book_id = ? AND kind = 'taxpack' AND enabled = 1",
            &[book_id.into()],
        )?
        .unwrap_or(0)
        > 0;
    let pack = active_taxpack();
    let is_na = matches!(country.as_str(), "CA" | "US");
    let pack_looks_official = pack_id.is_empty()
        || pack_id == pack.pack_id
        || matches!(pack_id.as_str(), "taxpack-2026" | "ca-us-2026");
    let is_official = is_na && !has_regional_override && pack.is_official && pack_looks_official;
    let resolved_id = if pack_id.is_empty() { pack.pack_id.clone() } else { pack_id };
    Ok((is_official, resolved_id))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// 官方签名信封（manifest.json 的 `signature` 字段 / hotSwap 参数同形）。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaxPackSignature {
    #[serde(default)]
    pub alg: String,
    pub key_id: String,
    /// Ed25519 签名 hex（64 字节）。
    pub sig: String,
}

/// 热切换整包税表（P0-6 后门封堵）：只接受带官方 Ed25519 签名的税包。
/// - `signature` 必填且 `keyId` 必须在官方公钥列表内、验签通过，否则
///   `TAXPACK_SIGNATURE_INVALID` 拒绝，现有税包原样保留；
/// - 包内自报 `isOfficial` 被忽略，验签通过后内核才置官方身份；
/// - `expected_sha256` 仍可带（下载完整性双检），但自带自验的哈希不再是信任依据。
/// 调用方身份（owner-only）由 RPC 门禁把关（`rpc_gate.rs`），本函数只管验签。
pub fn hot_swap_taxpack(
    raw_json: &str,
    expected_sha256: Option<&str>,
    signature: Option<&TaxPackSignature>,
) -> Result<String, CoreError> {
    let actual_hash = sha256_hex(raw_json.as_bytes());
    if let Some(expected) = expected_sha256 {
        let clean = expected.trim().to_ascii_lowercase();
        if !clean.is_empty() && clean != actual_hash {
            return Err(CoreError::new(
                "HASH_MISMATCH",
                format!("TaxPack SHA-256 mismatch: expected {clean}, got {actual_hash}"),
            ));
        }
    }
    let mut parsed: TaxPack = serde_json::from_str(raw_json)
        .map_err(|e| CoreError::invalid_input(format!("invalid TaxPack JSON: {e}")))?;
    let signature = signature.ok_or_else(|| {
        CoreError::with_recovery(
            CODE_TAXPACK_SIGNATURE_INVALID,
            format!(
                "taxpack '{}@{}' has no official signature; hot-swap refused",
                parsed.pack_id, parsed.version
            ),
            "Only taxpacks signed with the official Ed25519 key can be hot-swapped. Regional reference packs must use the sales-tax preview path and can never claim official status.",
            None,
        )
    })?;
    if !signature.alg.is_empty() && !signature.alg.eq_ignore_ascii_case("ed25519") {
        return Err(CoreError::new(
            CODE_TAXPACK_SIGNATURE_INVALID,
            format!("unsupported taxpack signature alg '{}'", signature.alg),
        ));
    }
    if !verify_official_taxpack_signature(
        &signature.key_id,
        &parsed.pack_id,
        &parsed.version,
        raw_json,
        &signature.sig,
    ) {
        return Err(CoreError::with_recovery(
            CODE_TAXPACK_SIGNATURE_INVALID,
            format!(
                "official signature verification failed for taxpack '{}@{}' (keyId '{}'); hot-swap refused",
                parsed.pack_id, parsed.version, signature.key_id
            ),
            "The pack bytes do not match a valid official Ed25519 signature. The active taxpack was left unchanged.",
            None,
        ));
    }
    parsed.is_official = true;
    let version = format!("{}@{}", parsed.pack_id, parsed.version);
    let mut guard = registry()
        .write()
        .map_err(|_| CoreError::new("INTERNAL_ERROR", "taxpack write lock poisoned"))?;
    *guard = Arc::new(parsed);
    Ok(version)
}
