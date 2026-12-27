//! 用途：直写 RPC 白名单与宿主身份天花板（P0-6）——外部身份只能走只读/提议面，
//! 直写账本的 RPC 仅限老板本机宿主，callerOrigin 不再接受参数自报升级。
//!
//! 信任模型：
//! - 宿主（Web 工作台 / Cloudflare Worker / 原生壳）在加载内核时用
//!   `set_host_identity` 绑定身份。绑定为外部身份后是**天花板**：参数里自报
//!   `in_app_owner` 一律降回外部身份，无法升级；绑定只能收紧不能放松。
//! - 老板本机宿主绑定 owner 时，参数可**降级**为外部身份（本机替外部 AI
//!   出卡时如实标注来源，cloud-sync 暂存提议走的就是这条）。
//! - 未绑定宿主身份的嵌入方（原生 CLI / 内核测试）视为可信本机进程：
//!   参数 callerOrigin 照旧生效，缺省按 owner 处理直写门禁；但 tools 面
//!   缺省仍是外部身份（既有 fail-closed 行为不变）。
//! - 外部身份可调的 RPC 只有只读/无状态计算/提议收件箱面（EXTERNAL_RPCS）；
//!   其余全部是直写面（OWNER_ONLY_RPCS），外部调用报 DIRECT_RPC_FORBIDDEN。
//!   新增 RPC 必须显式分类，集成测试会拿处理器的 match 臂逐一核对。

use crate::ai_proposals::CallerOrigin;
use crate::errors::{CoreError, CODE_DIRECT_RPC_FORBIDDEN};
use serde_json::Value;
use std::sync::RwLock;

/// 外部身份（external_mcp 等）可调用的 RPC：只读、无状态计算、或只写独立
/// 提议收件箱（零污染账本，老板确认才入账）的面。tools.call 内部再按
/// callerOrigin 分工具权限（老板专用工具外部不可见不可调）。
pub const EXTERNAL_RPCS: &[&str] = &[
    // 无状态计算 / 校验
    "core.info",
    "keypad.evaluate",
    "entry.computeTax",
    "tax.salesTax",
    "mileage.calculate",
    "payroll.calculate",
    "fx.settlementPreview",
    "assets.depreciationSchedule",
    "taxpack.validateRegional",
    "capsule.validateAndDryRun",
    "industry.catalog",
    "industry.preview",
    // 语义工具面（内部 caller-aware）
    "tools.list",
    "tools.call",
    // 提议收件箱（只暂存/只读，确认入账是老板专用）
    "proposal.stage",
    "proposal.list",
    // 沙盒只读 / 提议
    "wheel.readonlySql",
    "wheel.evalFormula",
    "wheel.previewTable",
    "wheel.list",
    "wheel.proposeJournal",
    "wheel.run",
    "bank.previewCsvImport",
    // 只读查询
    "book.get",
    "contact.list",
    "ledger.accountBalances",
    "ledger.inspectDuplicates",
    "merchant.listRules",
    "merchant.matchRule",
    "module.list",
    "module.enabledTools",
    "moduleDoc.get",
    "moduleDoc.list",
    "cfo.cpaExport",
    "cfo.whatIf",
    "cfo.safeToSpend",
    "payroll.yearEndSummary",
    "period.checklist",
    "persona.insights",
    "persona.merchantBaseline",
    "projects.report",
    "map.contactPins",
    "audit.listDismissed",
    "audit.getProbePolicies",
    "probes.evaluate",
    "evolve.matchIntent",
    "evolve.listIntents",
    "evolve.inspect",
    "evolve.exportDigest",
    "drive.plan",
    "drive.lookupFileId",
    "backup.scope",
];

/// 直写面 RPC：直接改账本/单据/模块/同步状态，或整包换税表。仅老板本机宿主可调。
pub const OWNER_ONLY_RPCS: &[&str] = &[
    "taxpack.hotSwap",
    "golden.eval",
    "migrate.joshmoney",
    "migrate.upgradeModules",
    "migrate.upgradeRecurring",
    "db.bootstrap",
    "book.create",
    "book.update",
    "book.setAside",
    "book.delete",
    "backup.restoreBook",
    "ledger.postJournal",
    "ledger.amendStandaloneJournal",
    "ledger.voidJournal",
    "ledger.restoreTransactions",
    "ledger.mergeDuplicates",
    "ledger.dismissDuplicateGroup",
    "ledger.ensureCatalog",
    "ledger.upsertAccount",
    "ledger.verifyInvariants",
    "contact.upsert",
    "merchant.upsertRule",
    "merchant.deleteRule",
    "module.install",
    "module.setEnabled",
    "module.uninstall",
    "moduleDoc.upsert",
    "moduleDoc.deleteDraft",
    "moduleDoc.transitionStatus",
    "moduleDoc.markPaidExisting",
    "moduleDoc.recordPayment",
    "proposal.resolve",
    "proposal.reopen",
    "period.close",
    "period.reopen",
    "period.adjustEntry",
    "sync.recordMutation",
    "sync.preparePush",
    "sync.markPushed",
    "sync.applyPull",
    "sync.exportSnapshot",
    "backup.bookSlice",
    "drive.recordFileId",
    "drive.attachTransaction",
    "bank.stageCsvImport",
    "wheel.save",
    "wheel.delete",
    "wheel.stageTable",
    "industry.apply",
    "persona.upsertGoal",
    "persona.deleteGoal",
    "projects.tagTransaction",
    "map.saveGeocode",
    "audit.dismiss",
    "audit.restore",
    "audit.updateProbePolicy",
    "evolve.learnIntent",
    "evolve.deleteIntent",
    "evolve.recordFriction",
    "evolve.applyAdaptation",
];

static HOST_IDENTITY: RwLock<Option<CallerOrigin>> = RwLock::new(None);

/// 宿主加载内核时绑定身份。单调收紧：已绑定外部身份后，再绑 owner 无效；
/// 先绑 owner 后绑外部则收紧为外部。WASM 每实例一份静态量，Worker 每次
/// load 新实例重新绑定；Web 老板本机绑 owner。
pub fn set_host_identity(caller: CallerOrigin) {
    let mut guard = HOST_IDENTITY.write().expect("host identity lock poisoned");
    match &*guard {
        Some(CallerOrigin::ExternalMcp { .. }) => {}
        _ => *guard = Some(caller),
    }
}

pub fn host_identity() -> Option<CallerOrigin> {
    HOST_IDENTITY
        .read()
        .expect("host identity lock poisoned")
        .clone()
}

fn param_caller(p: &Value) -> Result<Option<CallerOrigin>, CoreError> {
    match p.get("callerOrigin") {
        Some(v) if !v.is_null() => serde_json::from_value(v.clone())
            .map(Some)
            .map_err(|e| CoreError::invalid_input(format!("invalid params.callerOrigin: {e}"))),
        _ => Ok(None),
    }
}

/// 生效身份：宿主外部天花板优先（参数自报 owner 降回外部，client_id 保留
/// 参数里如实标注的外部来源）；否则参数身份；都没有返回 None（可信嵌入方）。
pub fn effective_caller(p: &Value) -> Result<Option<CallerOrigin>, CoreError> {
    let param = param_caller(p)?;
    if let Some(CallerOrigin::ExternalMcp { client_id: host_client }) = host_identity() {
        let client_id = match &param {
            Some(CallerOrigin::ExternalMcp { client_id }) => client_id.clone(),
            _ => host_client,
        };
        return Ok(Some(CallerOrigin::ExternalMcp { client_id }));
    }
    Ok(param)
}

/// tools 面生效身份：缺省外部（fail-closed，既有行为）。
pub fn effective_tool_caller(p: &Value) -> Result<CallerOrigin, CoreError> {
    Ok(effective_caller(p)?.unwrap_or(CallerOrigin::ExternalMcp {
        client_id: "unspecified_caller".to_string(),
    }))
}

/// 直写 RPC 门禁：在分发前调用。外部身份调直写面直接拒绝，不进处理器。
pub fn gate_rpc(method: &str, p: &Value) -> Result<(), CoreError> {
    if EXTERNAL_RPCS.contains(&method) {
        // 只读/提议面也要校验 callerOrigin 形状合法，避免畸形身份混过 tools 面。
        let _ = effective_caller(p)?;
        return Ok(());
    }
    match effective_caller(p)? {
        Some(CallerOrigin::ExternalMcp { client_id }) => Err(CoreError::with_recovery(
            CODE_DIRECT_RPC_FORBIDDEN,
            format!(
                "external caller '{client_id}' cannot call direct-write RPC '{method}'"
            ),
            "External AI clients must use tools.call to propose changes; the owner confirms on their device before anything is posted. Direct-write RPCs are reserved for the owner's local host.",
            None,
        )),
        // owner，或未绑定宿主身份的可信本机嵌入方（CLI/测试）。
        _ => Ok(()),
    }
}
