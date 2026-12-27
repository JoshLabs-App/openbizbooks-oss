# Contributing / 贡献指南

Thanks for helping OpenBizBooks grow. The project is AGPL-3.0; by contributing
you agree your contribution is licensed under AGPL-3.0.

## Ground rules

1. **Money math lives in the Rust kernel** (`crates/obb-core`), in integer
   cents. The AI layer never does arithmetic; it passes raw amounts.
2. **Tax and payroll rules need an official source + tests.** Any change to
   GST/HST/PST/QST, CPP/EI, T4/T4A, ROE or remittance logic must cite the
   official source (CRA / Revenu Québec / ESDC page or guide, with URL and
   access date) in the PR description and include golden tests proving the
   numbers. PRs that change tax math without a source and tests will be closed.
3. **Owner-confirmation red lines are not negotiable**: payroll, tax filing,
   deletes, external sends and settings changes always require the owner.
   Do not add auto-approval paths around them.
4. **No payment links, ever.** OpenBizBooks must not generate, store or
   display payment links or touch user funds.
5. Tests must pass: `npm run web:test`, `npm run cloud:test`,
   `npm run contracts:check`, and the relevant `cargo test` suites.
6. UI strings are bilingual (zh-CN source, en-CA dictionary). Add both.
7. Never commit secrets, real ledger data, or customer information.
   Test fixtures must use invented sample businesses.

## Workflow

Fork → branch → PR against `main` with a clear description (what, why, source
links for tax changes, test evidence). Small focused PRs merge fastest.

---

感谢参与。项目采用 AGPL-3.0，贡献即同意以 AGPL-3.0 授权。

1. **算钱只在 Rust 内核**（整数分），AI 层永不做算术。
2. **税务/工资规则必须附官方来源 + 测试**：GST/HST/PST/QST、CPP/EI、T4/T4A、ROE、
   汇缴逻辑的改动，PR 说明须引用官方来源（CRA/Revenu Québec/ESDC 链接与查阅日期）
   并附黄金测试证明数字；无来源无测试的税务改动会被关闭。
3. **老板确认红线不可绕**：发工资、报税、删除、对外发送、改设置永远要老板确认。
4. **永不做收款链接**，不生成、不存储、不展示，不经手用户资金。
5. 测试须全绿（web/cloud/contracts/相关 cargo）。
6. 界面文案中英双语，两边都加。
7. 永不提交密钥、真实账本或客户信息；测试夹具用虚构样本生意。
