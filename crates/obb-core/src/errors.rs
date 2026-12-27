//! 用途：定义三端共用的结构化错误码常量（ISSUED_DOCUMENT_LOCKED 等）与 AI 自愈提示契约。

use serde::{Deserialize, Serialize};
use std::fmt;

// 三端（Rust 内核 / Web 工作台 / Cloud Worker）统一错误码字符串（一搜见三端）
pub const CODE_ISSUED_DOCUMENT_LOCKED: &str = "ISSUED_DOCUMENT_LOCKED";
pub const CODE_UNBALANCED_JOURNAL_ENTRY: &str = "UNBALANCED_JOURNAL_ENTRY";
pub const CODE_MCP_CALLER_FORBIDDEN: &str = "MCP_CALLER_FORBIDDEN";
pub const CODE_IDEMPOTENCY_KEY_REQUIRED: &str = "IDEMPOTENCY_KEY_REQUIRED";
pub const CODE_IDEMPOTENCY_KEY_REUSED: &str = "IDEMPOTENCY_KEY_REUSED";
pub const CODE_TAXPACK_INVALID: &str = "TAXPACK_INVALID";
pub const CODE_TAXPACK_SIGNATURE_INVALID: &str = "TAXPACK_SIGNATURE_INVALID";
pub const CODE_DIRECT_RPC_FORBIDDEN: &str = "DIRECT_RPC_FORBIDDEN";
pub const CODE_CAPSULE_INVALID: &str = "CAPSULE_INVALID";
pub const CODE_CURRENCY_LOCKED: &str = "CURRENCY_LOCKED";
pub const CODE_INVOICE_MATCH_REQUIRED: &str = "INVOICE_MATCH_REQUIRED";
pub const CODE_AMBIGUOUS_INVOICE_MATCH: &str = "AMBIGUOUS_INVOICE_MATCH";
pub const CODE_OVERPAYMENT: &str = "OVERPAYMENT";
pub const CODE_INVALID_AMOUNT: &str = "INVALID_AMOUNT";
pub const CODE_INVALID_INPUT: &str = "INVALID_INPUT";
pub const CODE_BOOK_NOT_FOUND: &str = "BOOK_NOT_FOUND";
pub const CODE_ACCOUNT_NOT_FOUND: &str = "ACCOUNT_NOT_FOUND";
pub const CODE_DOCUMENT_NOT_FOUND: &str = "DOCUMENT_NOT_FOUND";
pub const CODE_TRANSACTION_NOT_FOUND: &str = "TRANSACTION_NOT_FOUND";
pub const CODE_PROPOSAL_NOT_FOUND: &str = "PROPOSAL_NOT_FOUND";
pub const CODE_PROPOSAL_ALREADY_RESOLVED: &str = "PROPOSAL_ALREADY_RESOLVED";
pub const CODE_SANDBOX_SQL_FORBIDDEN: &str = "SANDBOX_SQL_FORBIDDEN";
pub const CODE_WHEEL_EXPR_INVALID: &str = "WHEEL_EXPR_INVALID";
pub const CODE_SQLITE_ERROR: &str = "SQLITE_ERROR";
pub const CODE_NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED: &str = "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED";
pub const CODE_CONTRACT_OVERBILLED: &str = "CONTRACT_OVERBILLED";
pub const CODE_UNKNOWN_SALES_TAX_REGION: &str = "UNKNOWN_SALES_TAX_REGION";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggested_tool: Option<String>,
    /// 计划卡失败时：第几步、哪个工具、原因（界面直接用，不用从文案里解析）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_step: Option<serde_json::Value>,
}

impl CoreError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recovery_hint: None,
            suggested_tool: None,
            failed_step: None,
        }
    }

    pub fn with_recovery(
        code: impl Into<String>,
        message: impl Into<String>,
        recovery_hint: impl Into<String>,
        suggested_tool: Option<&str>,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            recovery_hint: Some(recovery_hint.into()),
            suggested_tool: suggested_tool.map(String::from),
            failed_step: None,
        }
    }

    pub fn issued_document_locked(message: impl Into<String>) -> Self {
        Self::with_recovery(
            CODE_ISSUED_DOCUMENT_LOCKED,
            message,
            "Issued or locked documents cannot be modified or deleted directly. Propose a status transition back to 'draft' first, wait for owner confirmation, then edit.",
            Some("propose_document_transition"),
        )
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new(CODE_INVALID_INPUT, message)
    }

    pub fn non_official_taxpack_payroll_blocked(pack_id: &str) -> Self {
        Self::with_recovery(
            "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED",
            format!(
                "statutory payroll and year-end tax filing are blocked for non-official taxpack '{pack_id}'"
            ),
            "Switch this book to an official CA/US TaxPack in Book Settings before running statutory payroll or generating T4/W-2 summaries.",
            None,
        )
    }

    pub fn not_found(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(code, message)
    }

    pub fn from_sqlite_err(err: impl Into<String>) -> Self {
        let msg = err.into();
        if msg.contains(CODE_ISSUED_DOCUMENT_LOCKED) {
            return Self::issued_document_locked(msg);
        }
        Self::new(CODE_SQLITE_ERROR, msg)
    }

    /// Returns `(message, recovery_hint)` localized for `locale` (`zh`/`zh-CN`/`zh-Hans` ->
    /// natural Simplified Chinese; anything else -> original English).
    pub fn localized_message(&self, locale: &str) -> (String, Option<String>) {
        if !is_zh_locale(locale) {
            return (self.message.clone(), self.recovery_hint.clone());
        }

        let (msg, hint): (&str, Option<&str>) = match self.code.as_str() {
            "ISSUED_DOCUMENT_LOCKED" => (
                "该单据已发放并锁定，不能直接修改或删除。",
                Some("请先将单据状态退回为草稿（draft），经确认后再修改。"),
            ),
            "PERIOD_LOCKED" => (
                "该会计期间已关账锁定，不可直接修改历史记录，请在开放账期录入调整分录或由老板先解封账期。",
                Some("请在开放账期录入调整分录，或由老板先解封账期后再处理。"),
            ),
            "PERIOD_CLOSE_BLOCKED" => (
                "硬门槛巡检未通过，暂时无法关账。",
                Some("请先处理完截至关账日的待确认卡片，并确保借贷试算 100% 平衡。"),
            ),
            "PERIOD_CLOSE_WARNINGS" => (
                "存在未处理的关账提醒项，暂未自动关账。",
                Some("请逐项核对或标为正常，或确认后选择强制关账（force=true）。"),
            ),
            "UNBALANCED_JOURNAL_ENTRY" => (
                "借贷金额不平衡，无法入账。",
                Some("请检查分录的借方总额与贷方总额，确保两者完全相等且总金额大于 0。"),
            ),
            "NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED" => (
                "当前账本未使用官方加美税包，内核已物理禁用法定发薪与 T4/W-2 年度报税汇总。",
                Some("法定工资扣缴与年终税表仅支持加拿大与美国官方核验税包，请勿将非官方模板用于报税。"),
            ),
            "CONTRACT_OVERBILLED" => (
                "开票累计金额超过合同总额，已拦截防重复超开。",
                Some("请核对合同已关联的发票，或调小本次进度款比例/定金金额后再转票。"),
            ),
            "MCP_CALLER_FORBIDDEN" => (
                "外部 AI 客户端无权直接确认或拒绝记账卡片。",
                Some("请老板在应用内的待确认卡片上亲自点选确认或拒绝。"),
            ),
            "MODULE_NOT_ENABLED" => (
                "所需功能模块尚未启用，无法执行此操作。",
                Some("请先在工具箱或模块卡片中安装并启用对应功能模块后再试。"),
            ),
            "INVALID_AMOUNT" => (
                "金额格式或数值无效。",
                Some("请传入有效金额（最多保留两位小数，例如 113.00）。"),
            ),
            "PROPOSAL_ALREADY_RESOLVED" => (
                "该待确认卡片已经处理过，不能重复确认或拒绝。",
                Some("如需调整已入账内容，请先查看最新账本记录或新建一笔更正/冲销记录。"),
            ),
            "UNKNOWN_SALES_TAX_REGION" => (
                "账本的省份不在已知的销售税地区里，无法分开计算 GST/HST、PST 与 QST，本笔没有入账。",
                Some("请先在账本设置里选好省份（例如 ON、BC、QC），再重新记这笔账。"),
            ),
            "INVALID_INPUT" | "INVALID_ARGUMENT" => (
                "输入参数不完整或格式不正确。",
                Some("请核对必填字段与格式后重试。"),
            ),
            "BOOK_NOT_FOUND" => (
                "找不到对应的账本。",
                Some("请先创建账本或检查账本编号是否正确。"),
            ),
            "ACCOUNT_NOT_FOUND" => (
                "账本中找不到指定的记账科目。",
                Some("请使用当前账本已有的科目代码（例如 1000 银行存款、8810 办公用品）。"),
            ),
            "DOCUMENT_NOT_FOUND" => (
                "找不到对应的单据。",
                Some("请刷新单据列表并确认单据编号是否存在。"),
            ),
            "TRANSACTION_NOT_FOUND" => (
                "找不到对应的账务流水记录。",
                Some("请刷新账本流水并确认记录编号是否存在。"),
            ),
            "PROPOSAL_NOT_FOUND" => (
                "找不到对应的待确认卡片。",
                Some("请刷新待确认卡片列表后再试。"),
            ),
            "CONTACT_NOT_FOUND" => (
                "找不到对应的往来联系人。",
                Some("请检查联系人编号或先新增该联系人。"),
            ),
            "CURRENCY_LOCKED" => (
                "账本已有记账记录，币种已锁定不能更改。",
                Some("当前账本金额均按原币种记录；如需其他币种，请新建一个账本。"),
            ),
            "OVERPAYMENT" => (
                "收款或付款金额超过了当前未结清余额。",
                Some("请核对单据剩余未付或未收金额后重新输入。"),
            ),
            "INVOICE_MATCH_REQUIRED" => (
                "请先指定要核销的客户账单（发票）。",
                Some("存在多张待收款账单或无法自动匹配，请明确选择对应账单。"),
            ),
            "AMBIGUOUS_INVOICE_MATCH" => (
                "匹配到多张符合条件的待收款账单，无法自动核销。",
                Some("请指定具体的账单编号后再确认入账。"),
            ),
            "IDEMPOTENCY_KEY_REQUIRED" => (
                "缺少防重提交标识（idempotency_key）。",
                Some("请携带唯一的 idempotency_key 重试，避免重复记账。"),
            ),
            "TAXPACK_INVALID" => (
                "税包配置校验未通过，未能启用。",
                Some("请检查并修正税包内容后重新校验，现有税率未被改动。"),
            ),
            "TAXPACK_SIGNATURE_INVALID" => (
                "税包官方签名校验未通过，未能启用，现有税率未被改动。",
                Some("只有带官方 Ed25519 签名的税包才能热切换；自制或被改过的税包不能自称官方。区域参考税包请走销售税参考预览。"),
            ),
            "DIRECT_RPC_FORBIDDEN" => (
                "外部 AI 身份不能直接调用内核直写接口。",
                Some("外部 AI 只能通过工具提议（tools.call），由老板在应用内确认后入账；直写接口仅限老板本机宿主。"),
            ),
            "TOOL_NOT_AVAILABLE" => (
                "该工具所属的功能模块尚未启用。",
                Some("请先安装并启用对应功能模块，之后该工具会自动解锁。"),
            ),
            "UNKNOWN_METHOD" | "UNKNOWN_TOOL" => (
                "不支持的操作或方法名称。",
                Some("请检查调用方法名称是否正确。"),
            ),
            "HASH_MISMATCH" => (
                "模块文件校验和（SHA-256）不匹配，已拒绝安装。",
                Some("请重新获取完整的官方模块文件后再安装。"),
            ),
            "SQLITE_ERROR" => {
                return (
                    format!("本地账本数据库操作失败：{}", self.message),
                    Some("请稍后重试；若持续出现请检查数据完整性。".to_string()),
                );
            }
            _ => {
                return (self.message.clone(), self.recovery_hint.clone());
            }
        };

        (msg.to_string(), hint.map(String::from))
    }
}

/// Returns `true` when `locale` requests Simplified Chinese (`zh`, `zh-CN`, `zh-Hans`, etc.).
pub fn is_zh_locale(locale: &str) -> bool {
    let norm = locale.trim().to_ascii_lowercase().replace('_', "-");
    norm == "zh" || norm == "zh-cn" || norm == "zh-hans" || norm.starts_with("zh-hans-") || norm.starts_with("zh-cn-")
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CoreError {}

impl From<String> for CoreError {
    fn from(s: String) -> Self {
        Self::from_sqlite_err(s)
    }
}

impl From<&str> for CoreError {
    fn from(s: &str) -> Self {
        Self::from_sqlite_err(s.to_string())
    }
}
