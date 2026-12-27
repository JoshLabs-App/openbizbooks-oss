# OpenBizBooks 代码地图（`docs/CODE_MAP.md`）

> 由 `npm run map` / `npm run codemap`（[`scripts/codemap.mjs`](../scripts/codemap.mjs)）自动生成，并由 Git `pre-commit` 钩子自动同步。**AI 改代码前先看本页定位目标文件与导出符号，再用 `npm run slice -- <名>` 切出定义（地图不写行数，免并行冲突），禁止盲扫全仓或读 `vendor/`、`fixtures/golden/`。**

## 速查：要改什么 → 去哪个文件、哪个函数

| 要改什么 | 目标文件与核心函数 |
| :--- | :--- |
| 改待确认卡片 / 1 秒改数 / 审批入账 | `apps/web/src/ai-chat.mjs` (`renderColleague`, `openEditPopover`, `saveEditPopover`) ↔ `crates/obb-core/src/ai_proposals.rs` (`stage_ai_proposal`, `resolve_proposal`) |
| 改分类记忆（「记住了」+ 撤销） | `apps/web/src/ai-chat.mjs` (`learnMerchant`, `undoLearn`) ↔ `crates/obb-core/src/merchant_rules.rs` (`upsert_merchant_rule`, `delete_merchant_rule`, `match_merchant_rule`) |
| 改 AI 同事开场白 / 首次见面 5 题 / 情境问题与零 Token 对话直答 | `apps/web/src/colleague.mjs` (`buildGreeting`, `formatStatusAnswer`) + `apps/web/src/ai-answers.mjs` (`showAnswer`, `renderCmdPalette`, `saveAnswerCommand`) |
| 改顶栏同步状态 / 左上角「我的账本」切换 | `apps/web/src/sync-bar.mjs` (`syncStatusText`, `renderHeader`, `openBookSwitcher`, `switchBook`) ↔ `apps/web/src/cloud-sync.mjs` (`syncOnce`) |
| 改账本四格看板 / 现金走势 / 下钻筛选 | `apps/web/src/ledger-view.mjs` (`renderDashboard`, `renderCharts`, `drill`) ↔ `crates/obb-core/src/tools/read.rs` (`get_tax_and_cashflow_status`, `query_ledger`) |
| 改 5 列闪电键盘 / 算式求值 | `apps/web/src/ledger-view.mjs` (`pressKey`, `commitKeypad`) ↔ `crates/obb-core/src/money.rs` (`evaluate_keypad_expression`) |
| 改手工记账弹窗（支出/收款/发票/里程/图表） | `apps/web/src/manual-forms.mjs` (`createManualForms`) |
| 改拍小票暂存 / 直存老板 Google Drive | `apps/web/src/receipt-capture.mjs` (`captureReceipt`, `uploadReceipt`) + `apps/web/src/google-drive.mjs` (`GoogleDrive`) |
| 改小票 OCR 文字提取 / 商户词典 / 倾斜拼行 | `apps/web/src/receipt-parse.mjs` (`parseReceiptText`) + `receipt-merchants.mjs` + `receipt-rows.mjs` (`mergeReceiptRows`) |
| 改底部一句话离线速记与查账指令解析 | `apps/web/src/quick-parse.mjs` (`parseCommand`, `inferStatusFocus`, `resolveRange`) |
| 改工具箱胶囊开关 / 区域税包自生长 | `apps/web/src/toolbox-view.mjs` (`renderToolbox`, `activateTaxPack`) ↔ `crates/obb-core/src/module_registry.rs` + `regional_pack.rs` |
| 改通用声明式胶囊 VM / 对话即造模块 / AI 自进化与句式蒸馏 | `crates/obb-core/src/capsule_vm.rs` + `self_evolve.rs` ↔ `apps/web/src/self-evolve-ui.mjs` + `capsule-views.mjs` ↔ `workers/obb-cloud/src/evolve.js` |
| 改账本资料 / 报税频率 / 联系人 / 导出备份 | `apps/web/src/book-settings.mjs` (`openSettings`, `saveBookProfile`, `saveContact`) ↔ `crates/obb-core/src/book_admin.rs` |
| 改发票/单据状态机与 ISSUED_DOCUMENT_LOCKED 硬锁 | `crates/obb-core/src/module_docs.rs` (`transition_module_doc_status`, `record_module_doc_payment`) + `ledger_schema.rs` + `modules/mod-invoicing/` |
| 改销售税 / 里程抵扣 / 报税截止日计算 | `crates/obb-core/src/tax_engine.rs` (`calculate_sales_tax`, `calc_mileage_deduction`) + `tax_calendar.rs` |
| 改加拿大 / 美国法定工资扣缴 | `crates/obb-core/src/payroll_engine.rs` → 加拿大 `payroll_ca.rs` / 美国 `payroll_us.rs` |
| 改主动简报巡检探针与重复支出一键合并 | `crates/obb-core/src/cfo_probes.rs` + `duplicate_expenses.rs` (`list_duplicate_expense_groups`, `merge_duplicate_group`, `dismiss_duplicate_group`) ↔ `apps/web/src/duplicate-merge.mjs` (`duplicateProbeCard`, `mergeDuplicates`, `openDuplicateModal`) |
| 改 MCP 能力清单与语义工具契约 | `crates/obb-core/src/tools/defs.rs` + `tools/mod.rs` + `tools/propose.rs` + `tools/capsule_tools.rs` |
| 改第一性原理自解与现场造轮子（只读 SQL / 算式表 / 固化小工具） | `apps/web/src/ai-wheels.mjs` + `ai-wheels-local.mjs` ↔ `workers/obb-cloud/src/ai_solver.js` ↔ `crates/obb-core/src/wheel_sandbox.rs` + `custom_tools.rs` |
| 改云端验证码登录 / OpLog 多设备同步 | `workers/obb-cloud/src/index.js` + `workers/obb-cloud/src/auth.js` + `workers/obb-cloud/src/sync.js` ↔ `crates/obb-core/src/oplog_sync.rs` |
| 改云端 Remote MCP `/mcp` / 脱敏 AI 网关 | `workers/obb-cloud/src/cloud.js` (`handleMcp`, `redact`, `handleCloudRoutes`) |
| 改 JoshMoney 历史账本关联与导入迁移 | `apps/web/src/sync-bar.mjs` (`openJoshMoneyImport`) ↔ `workers/obb-cloud/src/joshmoney.js` ↔ `crates/obb-core/src/migrate_joshmoney.rs` |
| 改单一色彩总表 | `apps/web/src/theme-palette.mjs` ↔ `apps/web/src/tokens.css` (`scripts/sync-theme-tokens.mjs`, `scripts/check-hardcoded-colors.mjs`) |

## 三端同名契约（Rust 内核 ↔ Web 工作台 ↔ Cloud Worker 用同一字符串，一搜见三端）

- **语义工具（`tools.call` / MCP）**：`get_system_manifest`、`query_ledger`、`get_document_detail`、`get_tax_and_cashflow_status`、`propose_expense`、`propose_income_or_payment`、`propose_document_transition`、`manage_merchant_rule`、`manage_probe_alert`、`manage_workspace_preference`、`propose_module_toggle`、`list_pending_proposals`、`run_wheel_sandbox`、`propose_custom_journal`、`resolve_proposal`、`void_entry`、`restore_entry`、`amend_entry`、`bulk_recategorize`、`manage_contact`、`propose_plan`、`get_period_checklist`、`create_reminder`、`list_reminders`、`manage_book`、`settle_customer_payment`、`transfer_between_books`、`undo_book_transfer`、`close_period`、`merge_duplicates`、`attach_receipt`、`set_goal`、`get_proposal_status`、`get_year_end_forms`、`calculate_payroll`、`prepare_tax_return`、`run_what_if`、`reconcile_bank`、`export_ledger`、`propose_loan`、`get_loan_status`、`propose_loan_payment`、`propose_credit_note`、`propose_fx_journal`、`draft_collection_message`、`cross_book_report`、`deliver_document`、`create_cpa_link`、`export_cpa_pack`、`list_deliveries`、`mark_delivery`、`amend_document`、`import_bank_statement`（另含胶囊注入：`propose_invoice`、`propose_mileage_trip`）
- **内核 RPC（`rpc.rs` ↔ `ObbKernel.call`）**：`core.info`、`taxpack.hotSwap`、`keypad.evaluate`、`entry.computeTax`、`migrate.joshmoney`、`taxpack.validateRegional`、`golden.eval`、`tax.salesTax`、`mileage.calculate`、`payroll.calculate`、`fx.settlementPreview`、`assets.depreciationSchedule`、`capsule.validateAndDryRun`、`evolve.learnIntent`、`evolve.matchIntent`、`evolve.listIntents`、`evolve.deleteIntent`、`evolve.recordFriction`、`evolve.inspect`、`evolve.applyAdaptation`、`evolve.exportDigest`、`wheel.readonlySql`、`wheel.evalFormula`、`wheel.proposeJournal`、`wheel.save`、`wheel.list`、`wheel.run`、`wheel.delete`、`wheel.previewTable`、`wheel.stageTable`、`migrate.upgradeRecurring`、`migrate.upgradeModules`、`map.contactPins`、`map.saveGeocode`、`projects.report`、`projects.tagTransaction`、`cfo.cpaExport`、`cfo.whatIf`、`cfo.safeToSpend`、`bank.previewCsvImport`、`bank.stageCsvImport`、`audit.dismiss`、`audit.restore`、`audit.listDismissed`、`audit.updateProbePolicy`、`audit.getProbePolicies`、`period.checklist`、`period.close`、`period.reopen`、`period.adjustEntry`、`industry.catalog`、`industry.preview`、`industry.apply`、`payroll.yearEndSummary`、`persona.insights`、`persona.upsertGoal`、`persona.deleteGoal`、`persona.merchantBaseline`、`proposal.reopen`、`merchant.listRules`、`tools.list`、`tools.call`、`proposal.stage`、`proposal.list`、`book.get`、`contact.list`、`ledger.accountBalances`、`ledger.inspectDuplicates`、`merchant.matchRule`、`module.list`、`module.enabledTools`、`moduleDoc.get`、`moduleDoc.list`、`probes.evaluate`、`drive.plan`、`drive.lookupFileId`、`backup.scope`、`db.bootstrap`、`book.create`、`book.update`、`book.setAside`、`book.delete`、`backup.restoreBook`、`ledger.postJournal`、`ledger.amendStandaloneJournal`、`ledger.voidJournal`、`ledger.restoreTransactions`、`ledger.mergeDuplicates`、`ledger.dismissDuplicateGroup`、`ledger.ensureCatalog`、`ledger.upsertAccount`、`ledger.verifyInvariants`、`contact.upsert`、`merchant.upsertRule`、`merchant.deleteRule`、`module.install`、`module.setEnabled`、`module.uninstall`、`moduleDoc.upsert`、`moduleDoc.deleteDraft`、`moduleDoc.transitionStatus`、`moduleDoc.markPaidExisting`、`moduleDoc.recordPayment`、`proposal.resolve`、`sync.recordMutation`、`sync.preparePush`、`sync.markPushed`、`sync.applyPull`、`sync.exportSnapshot`、`backup.bookSlice`、`drive.recordFileId`、`drive.attachTransaction`
- **统一错误码（`errors.rs` ↔ `OBB_ERRORS`）**：`ISSUED_DOCUMENT_LOCKED`、`UNBALANCED_JOURNAL_ENTRY`、`MCP_CALLER_FORBIDDEN`、`IDEMPOTENCY_KEY_REQUIRED`、`IDEMPOTENCY_KEY_REUSED`、`TAXPACK_INVALID`、`TAXPACK_SIGNATURE_INVALID`、`DIRECT_RPC_FORBIDDEN`、`CAPSULE_INVALID`、`CURRENCY_LOCKED`、`INVOICE_MATCH_REQUIRED`、`AMBIGUOUS_INVOICE_MATCH`、`OVERPAYMENT`、`INVALID_AMOUNT`、`INVALID_INPUT`、`BOOK_NOT_FOUND`、`ACCOUNT_NOT_FOUND`、`DOCUMENT_NOT_FOUND`、`TRANSACTION_NOT_FOUND`、`PROPOSAL_NOT_FOUND`、`PROPOSAL_ALREADY_RESOLVED`、`SANDBOX_SQL_FORBIDDEN`、`WHEEL_EXPR_INVALID`、`SQLITE_ERROR`、`NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED`、`CONTRACT_OVERBILLED`、`UNKNOWN_SALES_TAX_REGION`

## 全仓手写文件清单（自动提取首行用途 + 导出符号）

### 一、`crates/obb-core`（Rust 确定性微内核 + WASM 加载器）

| 文件 | 用途（首行注释） | 主要导出函数 / 类型 |
| :--- | :--- | :--- |
| `crates/obb-core/src/adaptive_goals.rs` | 动态千人千面【点子】与可量化【经营目标】计算、目标读写与 OpLog 跨端同步子模块。 | `evaluate_persona_insights`, `upsert_owner_goal`, `delete_owner_goal` |
| `crates/obb-core/src/adaptive_persona.rs` | 第一性原理千人千面自适应内核（看账识人自推断、商户历史基线与3倍反常防呆、行业第一算账单位、动态点子/目标与熟练度蜕皮）。 | `MerchantBaseline`, `AmountAnomaly`, `compute_merchant_baseline`, `check_expense_anomaly`, `compute_maturity_stage`, `tax_coach_hint_for_expense` |
| `crates/obb-core/src/ai_proposals.rs` | 独立 AI 提案收件箱（ai_proposals）、Savepoint 原生 dry_run 沙盒与老板确认入账状态机。 | `CallerOrigin`, `StageProposalRequest`, `ProposalDecision`, `ProposalView`, `ProposalStageOutcome`, `ProposalResolution` |
| `crates/obb-core/src/backup_slice.rs` | 云端备份「只含当前账本」的切片（备份格式 v2：仍是同一套 SQLite 结构，只是镜像里只剩一本账），以及镜像范围检查。 | `book_ids`, `export_book_slice`, `book_slice_json`, `scope_json` |
| `crates/obb-core/src/bank_import.rs` | 银行与信用卡 CSV 账单导入解析、±2 天防重核对与幂等 AI 提案暂存。 | `BankCsvImportOptions`, `BankCsvPreviewRow`, `BankCsvPreview`, `BankCsvStageItem`, `BankCsvStageResult`, `parse_csv_records` |
| `crates/obb-core/src/bank_import_parse.rs` | 银行与信用卡 CSV 日期规范化、整数分金额解析、表头识别及借贷方向判定。 | `normalize_csv_date`, `parse_csv_amount_cents` |
| `crates/obb-core/src/bank_import_stage.rs` | 银行账单预览、±2 天防重核对、商户规则推荐与 Tier 1 提案卡片暂存。 | `preview_bank_csv_import`, `stage_bank_csv_import` |
| `crates/obb-core/src/bin/obb.rs` | 本地命令行工具（obb）——提供 stdio Local MCP 服务端与老板命令行审批台。 | — |
| `crates/obb-core/src/book_admin.rs` | 账本资料（报税周期/财年/币种锁）与客户供应商名录（contacts）确定性读写。 | `get_book`, `update_book`, `list_contacts`, `upsert_contact` |
| `crates/obb-core/src/book_aside.rs` | 体检 2026-12-23 H2，先记账后登录时，本机账本与云端同编号账本撞车。 | `set_book_aside` |
| `crates/obb-core/src/book_lifecycle.rs` | P0-7 删单本账与从备份精确还原单本账（老板本机直写面，外部身份被 rpc_gate 拒绝）。 | `delete_book`, `restore_book` |
| `crates/obb-core/src/capsule_loader.rs` | 加载五合一业务胶囊（manifest/schema/tools/probes/views）并按字节顺序校验 SHA-256。 | `CatalogCapsule`, `capsule_from_parts`, `regional_pack_capsule`, `load_capsule_dir`, `load_capsule_catalog` |
| `crates/obb-core/src/capsule_sandbox.rs` | 声明式胶囊巡检探针解释器与 AI 生成胶囊的六重物理铁笼内存沙盒验证器。 | `evaluate_declarative_probes`, `validate_and_dry_run_capsule` |
| `crates/obb-core/src/capsule_vm.rs` | 通用声明式五合一胶囊虚拟机（整数分安全公式求值、通用单据语义工具执行与复式入账规则编译）。 | `is_declarative_handler`, `eval_formula_cents`, `call_declarative_capsule_tool`, `compile_declarative_posting` |
| `crates/obb-core/src/cfo_export.rs` | CPA 年底报税导出包（试算平衡表/T2125/GIFI/Schedule C/GST-HST）与老板 What-If 经营推演引擎。 | `taxable_profit_for_period`, `report_periods_for_year`, `CpaExportFile`, `TrialBalanceSummary`, `DuplicateExpenseFinding`, `MissingReceiptFinding` |
| `crates/obb-core/src/cfo_export_csv.rs` | CPA 导出包试算平衡表、总账 CSV 与各国税表（Schedule C / T2125 / GIFI / GST-HST）生成。 | `fiscal_year_bounds` |
| `crates/obb-core/src/cfo_probes.rs` | 确定性 CFO 巡检探针（逾期发票、待批卡片、报税倒计时、疑似重记与 GST 登记线）。 | `CfoProbeAlert`, `evaluate_cfo_probes`, `evaluate_cfo_probes_localized` |
| `crates/obb-core/src/cfo_probes_audit.rs` | CFO 巡检审计忽略/恢复管理及高复杂度探针的数据库查询与中英文文案构造辅助。 | `dismiss_audit_alert`, `restore_audit_alert`, `list_dismissed_audits` |
| `crates/obb-core/src/cfo_whatif.rs` | 确定性老板 What-If 经营沙盘（招人现金流跑道、GST 简易法对比、大额设备采购推演）。 | `run_what_if_scenario` |
| `crates/obb-core/src/clients_map.rs` | 客户地图坐标缓存（contacts.geocode_json）与批量定位更新。 | `ClientMapPin`, `address_fingerprint`, `load_client_map_pins`, `count_client_map_pin_statuses`, `save_client_geocode_pin`, `GeocodePinInput` |
| `crates/obb-core/src/custom_probes.rs` | 用户自定义 CFO 巡检探针（custom_probe）阈值求值、SQL/绑定指标计算与告警生成。 | `eval_single_custom_probe`, `evaluate_custom_probes` |
| `crates/obb-core/src/custom_tools.rs` | 通用复式分录提案构建器（propose_custom_journal）与账本专属自造工具（ai_custom_tools）校验、固化与执行。 | `run_wheel_sandbox`, `propose_custom_journal`, `save_custom_tool`, `get_custom_tool`, `list_custom_tools`, `delete_custom_tool` |
| `crates/obb-core/src/drive_files.rs` | 收据原图在老板自有 Google Drive / iCloud Drive 的精确文件 ID 索引表（jm_drive_files）与交易凭证原子回填。 | `is_local_receipt_id`, `is_cloud_drive_id`, `DriveSyncAction`, `plan_google_drive_sync`, `record_google_drive_file_id`, `lookup_google_drive_file_id` |
| `crates/obb-core/src/duplicate_expenses.rs` | 疑似重复支出的确定性分组核验、最优保留挑选、一键合并冲销（含 dry_run 沙盒与一键撤销）及「不是重复」已核对状态同步。 | `DuplicateCategorySummary`, `DuplicateCandidateRow`, `DuplicateProbeGroup`, `same_day_posted_expenses`, `same_day_posted_incomes`, `candidate_rows_by_ids` |
| `crates/obb-core/src/errors.rs` | 定义三端共用的结构化错误码常量（ISSUED_DOCUMENT_LOCKED 等）与 AI 自愈提示契约。 | `CoreError`, `new`, `with_recovery`, `issued_document_locked`, `invalid_input`, `non_official_taxpack_payroll_blocked` |
| `crates/obb-core/src/ffi.rs` | C ABI（iOS/Android 原生壳）与 WASM（网页/Worker）跨语言内存与 RPC 导出桥。 | `JNINativeInterface` |
| `crates/obb-core/src/fx_and_assets.rs` | 多币种结汇自动算汇兑损益（FX Gain/Loss）与固定资产折旧引擎（CRA CCA + IRS Section 179）。 | `rate_to_micros`, `micros_to_rate`, `mul_rate_micros_cents`, `mul_bps_cents`, `FxAccountSuggestion`, `FxPreviewLine` |
| `crates/obb-core/src/golden_eval.rs` | 跨宿主黄金测试执行器（golden.eval），让 WASM 与 Native 跑完全一致的 446 项断言。 | `eval_golden_case` |
| `crates/obb-core/src/industry_pack.rs` | 千人千面行业预设包（IndustryPack）——一句话职业识别、行业人话科目、预设商户记忆、胶囊自动装配与专属看板/快捷指令初始化。 | `IndustryAccountSpec`, `IndustrySlashSpec`, `IndustryPackSpec`, `find_pack`, `resolve_trade_description`, `catalog_json` |
| `crates/obb-core/src/jm_catalog.rs` | JoshMoney 官方全量报税科目目录初始化、自定义分类/账户管理与年终 T4/W-2/1099 汇总。 | `seed_official_jm_accounts`, `ensure_cash_account`, `resolve_payment_account_meta`, `ensure_book_catalog`, `upsert_custom_account`, `compute_payroll_year_end_summary` |
| `crates/obb-core/src/ledger_amend.rs` | 独立普通收支分录（source_doc_id IS NULL）的原地确定性微调（ledger.amendStandaloneJournal），保凭证与平衡不变量。 | `AmendStandaloneJournalInput`, `amend_standalone_journal` |
| `crates/obb-core/src/ledger_db.rs` | 复式分录核心入账与冲销引擎（post_journal_entry）、收支拆税分录构造器与科目余额重算。 | `JournalLineInput`, `JournalEntryInput`, `PostedTransactionView`, `AccountMeta`, `resolve_account_meta`, `recompute_account_balance` |
| `crates/obb-core/src/ledger_invariants.rs` | 执行账本借贷平衡校验、重复分录折叠、科目余额与发票已收金额的整数分自检修复。 | `InvariantReport`, `snapshot_account_balances`, `verify_and_repair_book_invariants` |
| `crates/obb-core/src/ledger_schema.rs` | 定义 SQLite STRICT 复式总账表结构、ISSUED_DOCUMENT_LOCKED 物理防篡改触发器与新建账本默认科目初始化。 | `bootstrap_database`, `seed_default_accounts`, `create_book_with_defaults` |
| `crates/obb-core/src/lib.rs` | 确定性会计微内核模块总入口（复式总账、加美税薪、五合一胶囊、AI 提案收件箱与 OpLog 同步）。 | — |
| `crates/obb-core/src/merchant_rules.rs` | 管理商户分类记忆规则（merchant_rules）的自动学习、精确撤销与记账匹配。 | `MerchantRuleView`, `normalize_merchant_pattern`, `delete_merchant_rule`, `upsert_merchant_rule`, `match_merchant_rule`, `list_merchant_rules` |
| `crates/obb-core/src/migrate_joshmoney.rs` | JoshMoney 2.x 历史账本确定性迁移引擎（科目映射、复式分录重建与逐年逐户余额核对）。 | `AccountCheck`, `YearTotals`, `MigrationReport`, `migrate_joshmoney_book` |
| `crates/obb-core/src/migrate_joshmoney_heal.rs` | 对已导入的 JoshMoney 历史账本执行零静默写库守卫的幂等无损自愈（两非科目、权益/借贷往来、固定资产分录）。 | `heal_imported_joshmoney_books` |
| `crates/obb-core/src/migrate_joshmoney_modules.rs` | 按已启用的模块胶囊（发票项目、发薪、固定收支、固定资产、客户地图）无损补齐 JoshMoney 历史数据。 | `LegacyModulesUpgradeReport`, `upgrade_legacy_joshmoney_modules` |
| `crates/obb-core/src/migrate_joshmoney_payroll.rs` | 将 JoshMoney 归档的员工档案与历史工资单（含工资条与年初至今扣缴明细）无损迁入 mod-payroll。 | — |
| `crates/obb-core/src/migrate_joshmoney_recurring.rs` | 将 JoshMoney 归档的定期收支、应付账单与提醒无损升级至 mod-recurring 模块单据仓。 | `LegacyRecurringUpgradeReport`, `upgrade_legacy_recurring_records` |
| `crates/obb-core/src/module_docs.rs` | 通用模块单据仓（jm_module_docs）状态机、开票入账映射与收款核销。 | `extract_sin_metadata`, `sanitize_employee_payload`, `UpsertModuleDocInput`, `ModuleDocView`, `compute_doc_affordances`, `upsert_module_doc` |
| `crates/obb-core/src/module_docs_payment.rs` | 通用模块单据仓（jm_module_docs）应收与应付账单收付款核销入账。 | `record_module_doc_payment`, `mark_pay_run_paid_existing`, `record_bill_payment` |
| `crates/obb-core/src/module_docs_posting.rs` | 通用模块单据仓（jm_module_docs）开票、里程、账单、固定资产与薪酬入账分录构建。 | `default_posting_for_module_doc` |
| `crates/obb-core/src/module_registry.rs` | 账本级五合一胶囊注册表（安装、启停、依赖检查与停用保历史分录）。 | `ModuleCapsuleSpec`, `ModuleRecordView`, `module_oplog_entity_id`, `is_module_enabled`, `install_or_update_module`, `set_module_enabled` |
| `crates/obb-core/src/money.rs` | 整数分金额原语 Cents(i64)、CRA/IRS 四舍五入拆税与 5 列闪电键盘算式求值器。 | `Cents`, `from_dollars`, `to_dollars`, `to_fixed2`, `checked_add`, `checked_sub` |
| `crates/obb-core/src/oplog_sync.rs` | 单用户多设备增量 OpLog 队列、幂等合并与整本账原子快照导入导出。 | `set_wasm_clock_ms`, `current_epoch_ms`, `next_hlc`, `new_op_id`, `OpEnvelope`, `BookSnapshot` |
| `crates/obb-core/src/payroll_ca.rs` | 加拿大法定工资扣缴引擎（CRA T4127 联邦/省税、CPP/CPP2、EI 及魁省 QPP/QPIP）。 | — |
| `crates/obb-core/src/payroll_engine.rs` | 加美法定工资统一调度入口与工资单列映射（payroll.calculate）。 | `PayrollYtd`, `Td1Claims`, `UsW4Claims`, `OneTimeEarnings`, `PayrollRequest`, `PayrollBreakdown` |
| `crates/obb-core/src/payroll_us.rs` | 美国法定工资扣缴引擎（FICA 社保医保、IRS Pub 15-T 联邦预扣、50 州与城市地方税）。 | — |
| `crates/obb-core/src/period_close.rs` | 月末一键关账 5 项巡检、会计期间硬锁（Period Lock）、解封审计与红字冲销分录。 | `PeriodCloseResult`, `PeriodReopenResult`, `AdjustingEntryResult`, `get_period_lock_date`, `list_period_close_history`, `enforce_period_not_locked` |
| `crates/obb-core/src/period_close_checklist.rs` | 月末一键关账 5 项确定性巡检（硬门禁：待批卡片/试算平衡；软警告：重复支出/缺小票/草稿单据）。 | `ChecklistItem`, `PeriodCloseChecklist`, `evaluate_month_end_checklist` |
| `crates/obb-core/src/probe_policy.rs` | CFO 巡检探针策略管控（彻底关闭、暂停提醒、截至日期忽略旧账、金额门槛调节与一键撤销，随 OpLog 跨端同步）。 | `probe_policies_from_meta`, `is_probe_suppressed`, `probe_ignore_through_date`, `missing_receipt_threshold_cents`, `probe_label_zh`, `resolve_probe_id` |
| `crates/obb-core/src/projects.rs` | 项目制成本核算（Job Costing）、凭证明细归集与单项目毛利/预算消耗计算。 | `ProjectAccountCost`, `ProjectCostBreakdown`, `ProjectProfitability`, `ProjectRankEntry`, `ProjectProfitabilitySummary`, `ProjectProfitabilityRankings` |
| `crates/obb-core/src/proposal_exec.rs` | AI 提案 Savepoint 原生 dry_run 沙盒推演、科目余额变化表构建与老板批准后的确定性入账执行器。 | — |
| `crates/obb-core/src/regional_pack.rs` | 全球自生长区域税包（obb.regional-taxpack/v1）物理边界校验与胶囊打包。 | `RegionalTaxPack`, `RegionalSalesTax`, `FilingRule`, `ExpenseRule`, `Source`, `ValidatedPack` |
| `crates/obb-core/src/rpc.rs` | 微内核统一 JSON RPC 调度入口（invoke_json）、SQLite 连接池托管与无状态算税/算薪/键盘路由。 | `invoke_json`, `export_db`, `import_db` |
| `crates/obb-core/src/rpc_evolve.rs` | AI 自进化与通用声明式胶囊验证微内核 RPC 路由（capsule.validateAndDryRun 与 evolve.*）。 | — |
| `crates/obb-core/src/rpc_ext.rs` | 微内核扩展有状态 RPC 处理器（沙盒自造轮子 wheel.*、银行对账、CFO 导出/推演、月末关账与项目地图）。 | — |
| `crates/obb-core/src/rpc_gate.rs` | 直写 RPC 白名单与宿主身份天花板（P0-6）——外部身份只能走只读/提议面， | `set_host_identity`, `host_identity`, `effective_caller`, `effective_tool_caller`, `gate_rpc` |
| `crates/obb-core/src/rpc_handlers.rs` | 微内核有状态 JSON RPC 业务处理器（账本、复式分录、查重合并、模块单据、胶囊注册表、提案与同步）。 | — |
| `crates/obb-core/src/sales_tax.rs` | 加拿大销售税分税种拆分（GST/HST/PST/QST）——ITC 只认 GST/HST、QST 走 ITR、 | `TaxComponentSpec2`, `BookSalesTax`, `combined_rate`, `is_mixed`, `unknown_region_error`, `ca_province_components` |
| `crates/obb-core/src/schema_mapper.rs` | 脏表格与多行粘贴智能映射导入引擎（预览、记忆复用、±2 天防重与多行手续费拆账暂存）。 | `ColumnMappingSpec`, `PreviewTableRow`, `PreviewTableResult`, `preview_table`, `stage_table` |
| `crates/obb-core/src/schema_mapper_parse.rs` | 脏表格与多行粘贴的分隔符探测、启发式表头推断与自由格式行解析器。 | — |
| `crates/obb-core/src/self_evolve.rs` | AI 自进化内环引擎（L1→L0 参数化句式骨架蒸馏同步、痛觉摩擦日志、工作台可塑自适应改造与零隐私遥测摘要）。 | `LearnedIntentView`, `ExtractedPattern`, `extract_intent_pattern`, `learn_intent_rule`, `match_learned_intent`, `list_learned_intents` |
| `crates/obb-core/src/sqlite.rs` | 零第三方 Rust 依赖的 libsqlite3 安全封装（兼容 Native、Android 与 WASM）。 | `sqlite3`, `sqlite3_stmt`, `SqlParam`, `DbConn`, `open`, `open_in_memory` |
| `crates/obb-core/src/tax_calendar.rs` | 按月/季/年与财年结束月计算销售税申报税期起止日及法定截止日。 | `FilingPeriod`, `to_json`, `filing_period` |
| `crates/obb-core/src/tax_engine.rs` | 加美销售税（GST/HST/PST/QST）、CRA/IRS 分档里程抵扣与税务汇总计算引擎。 | `TaxComponent`, `TaxCalculation`, `calculate_sales_tax`, `calculate_quick_method_remittance`, `QuickVsRegular`, `compare_quick_vs_regular` |
| `crates/obb-core/src/tax_vault.rs` | 第一刀 CFO 核心引擎——「真正能放心花的钱（Safe-to-Spend）」与实时所得税/自雇税预备金（Tax Vault）。 | `TaxVaultLine`, `SafeToSpendReport`, `compute_safe_to_spend` |
| `crates/obb-core/src/tax_vault_rates.rs` | 按国家/地区与公司形态（CA/US 独资或公司及通用保守税率）估算所得税与自雇税预备金及分期预缴日历。 | — |
| `crates/obb-core/src/tax_year_guard.rs` | 税表年份护栏（体检 2026-12-23 H3）。内置税表只有一个年份；当「发薪日 / 行程日」或「今天」的年份 | `year_of`, `epoch_ms_year`, `clock_year`, `payroll_table_year`, `payroll_regional_warning`, `payroll_year_warning` |
| `crates/obb-core/src/taxpack.rs` | 内置 2026 加美税率与工资税表加载、官方 Ed25519 验签与热切换注册表（P0-6）。 | `taxpack_signature_message`, `verify_taxpack_signature_with_key`, `verify_official_taxpack_signature`, `TaxPack`, `SalesTaxConfig`, `TaxComponentSpec` |
| `crates/obb-core/src/tools/analysis.rs` | 只读分析类意图工具——年末表单汇总、工资试算、销售税申报表底稿、假设推演、银行对账、账本导出、催款草稿、多账本对比（D-321）。全部不写账、不发任何东西。 | `get_year_end_forms`, `calculate_payroll`, `prepare_tax_return`, `run_what_if`, `reconcile_bank`, `export_ledger` |
| `crates/obb-core/src/tools/capsule_contracts.rs` | 合同与报价模块（mod-contracts）新建/编辑合同报价单与一键转正式发票语义工具处理器。 | `compute_doc_lines_and_taxes`, `propose_contract`, `convert_contract_to_invoice` |
| `crates/obb-core/src/tools/capsule_payroll.rs` | 北美与通用薪酬模块（mod-payroll）员工建档与发薪单试算语义工具处理器。 | `propose_employee`, `propose_pay_run`, `years_between` |
| `crates/obb-core/src/tools/capsule_projects_assets.rs` | 项目盈亏核算（mod-projects）与固定资产折旧建档（mod-assets）语义工具处理器。 | `propose_project`, `get_project_profitability`, `calculate_asset_depreciation`, `propose_fixed_asset` |
| `crates/obb-core/src/tools/capsule_recurring_map.rs` | 经常性账单（mod-recurring）与客户地图地理编码（mod-clients-map）语义工具处理器。 | `propose_recurring_or_bill`, `propose_pay_bill`, `list_client_map_pins`, `save_client_geocode` |
| `crates/obb-core/src/tools/capsule_tools.rs` | 已启用业务胶囊注入的语义工具总入口与发票/里程工具处理器。 | `propose_invoice`, `propose_mileage_trip` |
| `crates/obb-core/src/tools/common.rs` | 语义工具层共用参数解析（十进制转整数分、日期校验、商户规则匹配与错误提示）。 | `ToolContext`, `with_local_date`, `today`, `actor`, `is_external`, `opt_str` |
| `crates/obb-core/src/tools/correct.rs` | 「改账」类意图工具——作废 / 恢复 / 改一笔 / 批量改分类 / 联系人增改：一律先出带预演的确认卡，老板在 App 内批准后才执行（D-314）。 | `void_entry`, `restore_entry`, `amend_entry`, `bulk_recategorize`, `manage_contact`, `apply_confirmed` |
| `crates/obb-core/src/tools/crossbook.rs` | 核销与跨账本（D-332）——①`settle_customer_payment`：一笔客户付款按「最老发票优先」分配，余额进预收款，内核算分配、卡上逐张写明； | `settle_customer_payment`, `transfer_between_books`, `undo_book_transfer`, `expense_in_other_book`, `apply_confirmed` |
| `crates/obb-core/src/tools/defs.rs` | 11 个核心 AI/MCP 语义工具的名称、信任分级（Tier 0/1/2）与 JSON Schema 定义。 | `core_tool_definitions`, `module_handler_known` |
| `crates/obb-core/src/tools/lifecycle.rs` | 账本生命周期类意图工具——提醒（create_reminder / list_reminders）、账本（manage_book）、关账（close_period）、合并重复（merge_duplicates）、附小票（attach_receipt）、目标（set_goal）：写类一律先预演出确认卡（D-320）。 | `create_reminder`, `list_reminders`, `due_reminder_count`, `manage_book`, `close_period`, `merge_duplicates` |
| `crates/obb-core/src/tools/loan_credit.rs` | P2-4 贷款台账（摊销表/还款本息拆分）、credit note、多币种分录层。 | `amortization`, `propose_loan`, `get_loan_status`, `propose_loan_payment`, `propose_credit_note`, `propose_fx_journal` |
| `crates/obb-core/src/tools/mod.rs` | 语义工具总分发器（按调用方身份与已启用模块动态过滤工具并执行权限门控）。 | `available_tools`, `call_tool` |
| `crates/obb-core/src/tools/outbound.rs` | 对外发送与单据/流水批量类意图工具——发票发送、会计链接、会计包（永远先出确认卡，批准后只入「发送队列」）、改已发出的发票、导入银行流水（D-321）。 | `deliver_document`, `create_cpa_link`, `export_cpa_pack`, `list_deliveries`, `mark_delivery`, `amend_document` |
| `crates/obb-core/src/tools/plan.rs` | `propose_plan`——把一句话里的多件事（开发票并发出、改分类再汇总……）合成「一张计划卡」：先整套预演，老板点一次「好」按顺序办完，后一步可引用前一步的结果（D-317）。 | `propose_plan`, `apply_confirmed` |
| `crates/obb-core/src/tools/propose.rs` | Tier 1/2 写入类核心工具（记支出、记收款核销、单据流转、装卸模块、老板审批与商户记忆）。 | `propose_expense`, `propose_income_or_payment`, `propose_document_transition`, `manage_merchant_rule`, `propose_module_toggle`, `proposal_title` |
| `crates/obb-core/src/tools/read.rs` | Tier 0 只读工具（system.manifest 能力清单、流水聚合查询、单据详情与现金流/税况看板）。 | `get_system_manifest`, `query_ledger`, `get_document_detail`, `get_tax_and_cashflow_status` |
| `crates/obb-core/src/tools/setting_gate.rs` | 外部 AI 的设置类写入（商家规则 / 提醒静音 / 工作台偏好）一律先出确认卡，老板在 App 内批准后才生效（D-310）。 | `gate_external_setting`, `apply_confirmed` |
| `crates/obb-core/src/wasm_host.rs` | wasm32-unknown-unknown 下为内置 SQLite 提供的时钟与随机数宿主钩子。 | `LocalTime` |
| `crates/obb-core/src/wheel_sandbox.rs` | AI 现场「造轮子」确定性安全沙盒（只读 SQLite 聚合沙盒与整数分/基点声明式算式表虚拟机）。 | `run_readonly_sql`, `calc_annuity_pmt_cents`, `eval_wheel_expr`, `eval_formula_sheet` |
| `crates/obb-core/src/wheel_scope.rs` | 只读沙盒 SQL 的「按账本圈地」：把业务表在这条查询里替换成只含当前账本的同名临时视图（CTE），并拒绝读其它表。 | `scope_to_book` |
| `crates/obb-core/src/workspace_prefs.rs` | 双平面完备性内核控制层（一句话改默认付款账户、报税频率、计税方法、销售税状态、称呼/同事名及找回误驳回卡片）。 | `preferred_payment_account`, `manage_workspace_preference_tool` |
| `crates/obb-core/js/obb-kernel.mjs` | WASM 确定性微内核跨端加载器（网页工作台、Cloudflare Worker 与 Node 测试共用）及三端统一 RPC/工具/错误码契约。 | `OBB_RPC`, `OBB_TOOLS`, `OBB_ERRORS`, `ObbKernel` |

### 二、`apps/web/src`（离线优先网页工作台 + 官网）

| 文件 | 用途（首行注释） | 主要导出函数 / 类型 |
| :--- | :--- | :--- |
| `apps/web/src/adaptive-ui.mjs` | 第一性原理千人千面前端编排（看账识人一键装配、动态点子、可量化进度条目标、3倍反常防呆与话风蜕皮）。 | `refreshPersonaInsights`, `acceptInferredIndustry`, `dismissInferredIndustry`, `setVerbosityPref`, `renderProposalAdaptiveBanners`, `renderDynamicIdeasPane` |
| `apps/web/src/agent-inbox-ui.mjs` | 24×7 同事专属收票邮箱、每日 60 秒晨报与围栏托管规则设置面板（纯设计令牌，零工程黑话）。 | `openAgentMailboxModal`, `copyAgentMailbox`, `rotateAgentMailbox`, `refreshCloudMorningBrief`, `toggleAgentTrustRule`, `submitSampleBillEmail` |
| `apps/web/src/ai-answers.mjs` | 对话内零 Token 规则直答卡片、统一连续聊天时间线渲染、快捷指令面板（/）与常用问法自沉淀引擎。 | `bindQueryRunner`, `resetAnswersMemoryForTest`, `hydrateAnswersBook`, `syncAnswersBook`, `normQuery`, `loadSavedCommands` |
| `apps/web/src/ai-chat.mjs` | 【助手】开场白、首次见面引导、探针行动卡、非官方税包隔离提示、对话直答、紧凑待确认卡片流、1 秒改数与端侧 STT。 | `probeCard`, `askChip`, `renderGreeting`, `renderColleague`, `toggleAllActions`, `approveProposal` |
| `apps/web/src/ai-wheels-local.mjs` | 本地离线工具合成器（主动提醒规则、押金/待摊/退货/换汇/抽成拆单、比例分摊、居家办公、月供、报价与明细分析）。 | `trySynthesizeLocalWheel` |
| `apps/web/src/ai-wheels-view.mjs` | 现场自造轮子卡片纯视图渲染器（算式实时行、只读 SQL 表、自定义探针状态卡、否定追问栏与驳回纠偏卡）。 | `formatUnit`, `inputDisplayVal`, `renderRefineBoxPanelHtml`, `renderFormulaRowsHtml`, `renderSqlBodyHtml`, `renderProbeWheelHtml` |
| `apps/web/src/ai-wheels.mjs` | 现场自定义工具前端编排器（驳回重做闭环、主动提醒/跨期台账、脏表格映射、本地实时算式与高频固化）。 | `syncWheelsBook`, `resetWheelsMemoryForTest`, `recordAiTurn`, `getLastTurnContext`, `isNegationFollowUp`, `listSavedWheels` |
| `apps/web/src/assist-sheet.mjs` | 底栏正中「交给 Bibi」入口：轻点弹出「拍 / 说 / 转发 / 打字 / 手动记」，长按直接语音；取代左下角悬浮头像。 | `openAssist`, `wireAssistButton` |
| `apps/web/src/auto-save-policy.mjs` | 「Bibi 自动保存」边界设置（是否自动存、金额上限、涉及税务分类是否先问你），存在本机；直入账关卡读取它，设置页修改它。 | `AUTOSAVE_HARD_MAX_CENTS`, `AUTOSAVE_DEFAULT_MAX_CENTS`, `AUTOSAVE_LIMIT_CHOICES`, `TAX_SENSITIVE_ACCOUNTS`, `getAutoSavePolicy`, `setAutoSavePolicy` |
| `apps/web/src/backup-health.mjs` | H5 备份失败不再静默——记下最近一次本机 / 云端备份的结果（成功时间、失败时间与原因类别），连续失败满 2 次提示一次，成功后清除。 | `classifyBackupError`, `createBackupHealth`, `runLocalBackup`, `withHealth`, `backupHealth` |
| `apps/web/src/backup-restore.mjs` | P0-7 设置「备份与还原」——列云端历史备份（每本账最多 8 份）与本机备份， | `bookStats`, `statsMatch`, `formatBytes`, `performCloudRestore`, `performLocalRestore`, `performDeleteBook` |
| `apps/web/src/backup-rotation.mjs` | H5 本机账本备份——按时间错开：当前 1 + 上一份 1 + 最近 3 个有改动的 UTC 日各留当天第一份和最后一份（最多 8 份）；新备份不覆盖旧的（不依赖浏览器，存取函数由调用方注入，便于测试）。 | `KEEP_BACKUPS`, `SYNC_MIN_INTERVAL_MS`, `pickRetained`, `createLocalBackups` |
| `apps/web/src/bank-import-core.mjs` | 银行流水文件解析纯函数（CSV/OFX/QIF → {date, description, amount} 行；金额只做文本规范化，算钱仍归内核）。 | `normalizeDate`, `normalizeAmount`, `parseBankCsv`, `parseOfx`, `parseQif`, `parseBankFile` |
| `apps/web/src/bank-import.mjs` | 银行流水导入 UI（选 CSV/OFX/QIF → 预览匹配 → 提议入账确认卡 → 标记已对账持久保存）。 | `openBankImport`, `proposeBankImport`, `markBankReconciled` |
| `apps/web/src/book-settings.mjs` | 「设置（账本与备份）」手机原生分组列表与二级子页导航、底部选择触发、客户与供应商名录、整库备份导出导入与自省抽屉。 | `openManifestDrawer`, `closeManifestDrawer`, `onSettingsCountryChange`, `toggleSettingsTheme`, `bookProfileHtml`, `saveBookProfile` |
| `apps/web/src/breathe-dock.mjs` | 跨页常驻单指呼吸主钮与动态 3-5 栏底栏管理（长按端侧语音带当前页实体上下文、轻点唤出快捷菜单、按胶囊显隐发票/工资 Tab）。 | `syncDynamicBottomNav`, `renderBreatheDock`, `toggleBreatheSheet`, `closeBreatheSheet`, `breatheHoldStart`, `breatheHoldCancel` |
| `apps/web/src/capsule-views.mjs` | 通用五合一声明式胶囊视图插槽（ViewCardSchema/v1 分项金额渲染、工具箱动态按钮与沙盒实时试算录入弹窗）。 | `getDeclarativeCapsuleAction`, `renderProposalCapsuleBreakdown`, `closeCapsuleModal`, `openCapsuleDocModal`, `previewCapsuleDoc`, `submitCapsuleDoc` |
| `apps/web/src/charts.mjs` | 零依赖离线 SVG/HTML 数据图表组件（单调三次样条平滑曲线、渐变面积图、双系列趋势曲线、环形分类图、月度柱状图与横条）。 | `fmtShort`, `niceTicks`, `smoothPath`, `smoothAreaPath`, `cashLineChart`, `dualTrendCurveChart` |
| `apps/web/src/chat-history.mjs` | 按账本永久保存与 AI 同事的连续聊天记录（IndexedDB 500 轮 + localStorage 150 轮双写、分页展开、日期分隔与跨重开上下文恢复）。 | `MAX_IDB_EXCHANGES`, `MAX_LS_EXCHANGES`, `DEFAULT_VISIBLE_TURNS`, `PAGE_STEP_TURNS`, `hydrateChatHistoryBook`, `syncChatTimelineBook` |
| `apps/web/src/chat-timeline.mjs` | 兼容转发至 chat-history.mjs（按账本永久保存连续聊天记录与跨重开上下文恢复）。 | — |
| `apps/web/src/cloud-intent-exec.mjs` | 云端意图结果的通用落地——云端按完整工具目录选出的任意工具（改账、关账、提醒、发送、多步计划、各类只读查询）都在这里走同一条路： | `SPECIAL_INTENT_TOOLS`, `OWNER_ONLY_INTENT_TOOLS`, `isGenericIntentTool`, `showCloudQuestion`, `askMissingFirst`, `runGenericIntent` |
| `apps/web/src/cloud-sync.mjs` | 网页端云同步客户端（邮件确认链接 + 验证码兜底登录、全账本 OpLog 推拉、R2 快照恢复、小票纯内存识图与 mcp_inbox 拉取）。 | `queueResolution`, `pendingResolutions`, `clearResolutions`, `rememberInboxCard`, `inboxCardFor`, `cacheTrustPolicy` |
| `apps/web/src/colleague-batch.mjs` | AI 财务同事首屏心安状态带、常规小票聚合批审漏斗（消除审批债）与对外提醒防撞辅助。 | `ROUTINE_MAX_CENTS`, `ROUTINE_MIN_CONFIDENCE`, `ROUTINE_COLLAPSE_THRESHOLD`, `isRoutineExpanded`, `toggleRoutineExpandedState`, `resetRoutineExpandedState` |
| `apps/web/src/colleague.mjs` | AI 财务同事离线话术引擎（7 种情境开场白、零 Token 对话直答规则、周期节奏判断与推荐问题）。 | `INDUSTRIES`, `MONEY_CHANNELS`, `DEFAULT_COLLEAGUE_NAME`, `normalizeColleagueName`, `AWAY_DAYS`, `BREAKING_IN_DAYS` |
| `apps/web/src/connect-guide.mjs` | App 内连接引导（Muse / Claude / ChatGPT 分平台截图级步骤 + 排障 + 首个提问示例）。 | `connectGuideHtml` |
| `apps/web/src/cpa-handover.mjs` | 年底/季末给会计师的「一页人话交接单」预览弹窗、说明复制与报税表格包下载。 | `buildAccountantNote`, `openCpaHandoverModal`, `loadCpaNotes`, `replyCpaNote`, `changeCpaYear`, `copyCpaNote` |
| `apps/web/src/cpa-note.mjs` | 给会计师的交接说明纯文本生成（中英双语，英文模式零中文）。 | `gstSummaryLine`, `buildAccountantNote` |
| `apps/web/src/delivery-outbox.mjs` | 老板批准「发送」确认卡之后的真正投递（D-325）：在设备上生成发票文件 / 会计包 / 只读会计链接，调起系统分享面板或带好收件人的邮件草稿，由老板亲手点发送；回执只写「已交给系统分享」，从不写「已发出」。 | `OUTBOUND_TOOLS`, `pendingDeliveries`, `recentDeliveries`, `handOffToSystem`, `invoiceMaterial`, `runDelivery` |
| `apps/web/src/direct-entry-cards.mjs` | 已入账结果卡片按账本双写持久化（IndexedDB + localStorage）、底账状态实时同步、Muse 卡片渲染与 1 秒原地改账/冲销弹窗。 | `bindLearnMerchant`, `bindReceiptRestoreHook`, `bindDriveConnectHook`, `bindForgetGuardHook`, `resetCardsStoreForTest`, `getBookMeta` |
| `apps/web/src/direct-entry.mjs` | 分级直录门禁（L0 确定性记账与清晰小票自动入账）、5 秒防重锁与小票算术核验流水线。 | `DIRECT_ENTRY_MAX_CENTS`, `DIRECT_SUBMIT_WINDOW_MS`, `bindEntryRecordedHook`, `clearDirectEntryGuards`, `resetDirectEntriesMemoryForTest`, `normalizeGuardText` |
| `apps/web/src/duplicate-merge.mjs` | 疑似重复支出的逐笔多行明细（时间/分类/备注分行列出）、AI 同事异同推理、直接点选保留/冲销、1 秒合并、标记非重复与一键撤销。 | `duplicateProbeCard`, `renderSameDayProposalWarning`, `toggleInlineDuplicate`, `expandInlineDuplicate`, `confirmInlineDuplicate`, `mergeDuplicates` |
| `apps/web/src/entry-followup.mjs` | 记账与拍小票后的上下文追口纠偏引擎（支持「是现金 / 把银行改成现金 / 收据是现金 / 算餐饮 / 金额改成 xx / 撤销刚记的」原地秒改）。 | `parseFollowUpIntent`, `tryHandleEntryFollowUp` |
| `apps/web/src/file-inbox-format.mjs` | 文件收件箱纯格式化（状态标签/摘要/大小），无 DOM 依赖可单测。 | `FILE_STATE_LABELS`, `fileStateLabel`, `fileSizeText`, `fileSummary` |
| `apps/web/src/file-inbox.mjs` | 设置「外部 AI 连接」里的文件收件箱——外部 AI 经 MCP 上传的小票/发票/PDF/CSV | `fileInboxSectionHtml`, `refreshFileInbox`, `viewMcpFileUi`, `retryMcpFileUi`, `deleteMcpFileUi`, `saveMcpFileRetentionUi` |
| `apps/web/src/gestures.mjs` | 手机手势三件套：流水行左滑（修改 / 删除）、首页与账本下拉刷新同步、屏幕左边缘右滑返回。弹层下拉关闭另见 mobile-ui.mjs / ui-sheet.mjs。 | `closeRow`, `edgeBackAction`, `installGestures` |
| `apps/web/src/google-drive.mjs` | 小票原图直连老板自有 Google Drive（仅用 drive.file 非敏感权限上传至 OpenBizBooks/Receipts）。 | `OBB_GOOGLE_WEB_CLIENT_ID`, `DRIVE_SCOPE`, `GoogleDrive` |
| `apps/web/src/haptic.mjs` | 触感反馈统一入口（原生 obbHaptic 桥优先，其次 Android 振动，iOS 网页静默）；只在选中/切换/成功/失败时用。 | `haptic` |
| `apps/web/src/hot-update-backup.mjs` | H5 热更生效（刷新页面加载新内核）之前，先把账本备份一份（本机必做，已登录再传云端）；备份失败或卡住不拦刷新。 | `backupBeforeHotUpdate`, `reloadAfterBackup` |
| `apps/web/src/i18n-dict-1.mjs` | 界面英文词典第 1/6 批（中文原文 -> EN-CA），由 i18n.mjs 运行时翻译层使用。 | `DICT_1` |
| `apps/web/src/i18n-dict-2.mjs` | 界面英文词典第 2/6 批（中文原文 -> EN-CA），由 i18n.mjs 运行时翻译层使用。 | `DICT_2` |
| `apps/web/src/i18n-dict-3.mjs` | 界面英文词典第 3/6 批（中文原文 -> EN-CA），由 i18n.mjs 运行时翻译层使用。 | `DICT_3` |
| `apps/web/src/i18n-dict-4.mjs` | 界面英文词典第 4/6 批（中文原文 -> EN-CA），由 i18n.mjs 运行时翻译层使用。 | `DICT_4` |
| `apps/web/src/i18n-dict-5.mjs` | 界面英文词典第 5/6 批（中文原文 -> EN-CA），由 i18n.mjs 运行时翻译层使用。 | `DICT_5` |
| `apps/web/src/i18n-dict-6.mjs` | 界面英文词典第 6/6 批（中文原文 -> EN-CA），由 i18n.mjs 运行时翻译层使用。 | `DICT_6` |
| `apps/web/src/i18n-dict-7.mjs` | 界面英文词典第 7 批（中文原文 -> EN-CA），由 i18n.mjs 运行时翻译层使用。 | `DICT_7` |
| `apps/web/src/i18n-dict-8.mjs` | 英文首跑闭环新增文案词典（P1-3：财年/货币、第一笔账、Connect your AI、免费开始口径）。 | `DICT_8` |
| `apps/web/src/i18n.mjs` | 界面语言层（中文原文为真源；英文模式下运行时词典翻译 DOM 文本与属性，中文模式零改动）。 | `getUiLang`, `translateText`, `applyUiLang`, `setUiLang`, `initI18n` |
| `apps/web/src/icons.js` | 工作台与官网共享的内联线性与填充 SVG 图标库（对齐 Muse 原生矢量路径，window.OBB.icons）。 | — |
| `apps/web/src/industry-ui.mjs` | 千人千面行业定制交互（首次见面 5 题、国家与地区税率绑定、一句话职业实时识别与行业看板挂件）。 | `colleagueName`, `tradeBadgeLabel`, `industryExamples`, `isMeetActive`, `resetMeet`, `shouldShowMeet` |
| `apps/web/src/invoice-send.mjs` | 发票真发送确认页 + 发信身份设置 + 发送记录/分享链接。 | `deliveryStateText`, `openInvoiceSendConfirm`, `confirmInvoiceSend`, `openInvoiceSenderSettings`, `saveInvoiceSenderSettings`, `openInvoiceDeliveries` |
| `apps/web/src/jm-auto-import.mjs` | 登录后把同一邮箱在旧版 JoshMoney 云端的账本自动带过来（D-306）：逐账户对账全部一致才写入， | `autoImportJoshMoney` |
| `apps/web/src/jm-catalog-prefs.mjs` | JoshMoney 官方全量报税分类中英文映射、新建分类模板、多税率预设记忆（TaxRatePrefs）与常用账户记忆。 | `OFFICIAL_ACCOUNT_ZH`, `EXPENSE_SECTION_TEMPLATES`, `REVENUE_SECTION_TEMPLATES`, `BOOK_KINDS`, `CA_PROVINCE_TAX_PCT`, `normPct` |
| `apps/web/src/jm-contact-detail.mjs` | 客户/供应商详情下钻弹窗（资料编辑、私密备注 merchantNote、税号脱敏展示、关联发票与收支流水、一键导航/记里程/开发票）。 | `getContactMerchantNote`, `setContactMerchantNote`, `openContactDetailModal`, `openContactCreateModal`, `jmContactDetailActions` |
| `apps/web/src/jm-contracts-ui.mjs` | 客户合同与报价单工作台（项目工作范围/条款模板/定金比例/甲乙双方签字打印 PDF/一键转定金或全额发票 + T5018/1099 分包合同工台账）。 | `openContractsWorkspace`, `jmContractActions` |
| `apps/web/src/jm-doc-export.mjs` | 方案 A 外部链接拉起（原生 openExternal + Web 兜底）、应用内只读预览/打印/saveFile 导出（含固定比例 A4 缩放查看器）、税号脱敏与 Google Maps 10 站路线构造。 | `MAX_ROUTE_STOPS`, `setDocExportUi`, `maskTaxId`, `openExternalUrl`, `jmCopyExternalLink`, `buildGoogleMapsRouteUrl` |
| `apps/web/src/jm-entry-wizard.mjs` | 原版 JoshMoney「记一笔」全展开三段式录单向导（无折叠、红绿切换、5×4 算式键盘、真税预览、P0 小票挂载防双记、P1 防双键盘叠压）。 | `createEntryWizard` |
| `apps/web/src/jm-home.mjs` | 1:1 复原原版 JoshMoney 总览页（HomeView + TodoMonthCalendar + 待办 + 收支表/现金流/资产负债表三卡 + 逾期客户明细 + GST 门槛 + 六宫格 + 右下 52/58 悬浮钮），数据全部来自现有内核契约。 | `renderHome`, `jmHomeActions` |
| `apps/web/src/jm-invoices-ui.mjs` | 原版 JoshMoney「发票」底栏页签（单根挂载 #obb-invoicing：项目 · 发票 · 客户 + 56px FAB、D-48 零静默写库按需启用）。 | `prunePickedInvoiceIds`, `renderInvoicesTabRoot`, `openInvoicesWorkspace`, `openInvoicingModal`, `jmInvoiceActions` |
| `apps/web/src/jm-local-import.mjs` | 把原生壳从手机里旧版 JoshMoney 数据库（SQLite/joshmoney.db，只读副本）读出的表，按账本拆开后 | `splitLegacyTables`, `legacyLocalPending`, `importLegacyLocal` |
| `apps/web/src/jm-log-categories.mjs` | 原生 App 风格「记账 · 分类」视图（期间筹码、三列汇总卡、环形分类占比图、分组卡片占比条与点击下钻明细）。 | `renderLogCategories`, `jmLogCategoriesActions` |
| `apps/web/src/jm-log-overview.mjs` | 原生 App 风格「记账 · 总览」视图（全期/年度/月度筹码、小眼睛隐私遮罩、净利润英雄卡、平滑双曲线/柱状切换、三年对比平滑样条曲线及账户余额抽屉）。 | `renderLogOverview`, `openAccountBalancesModal`, `jmLogOverviewActions` |
| `apps/web/src/jm-map-ui.mjs` | 真实交互式 Web Mercator (EPSG:3857) 客户地图（离线经纬网格基底、并发<=4 OSM 瓦片、水滴图钉+名称胶囊、拖拽缩放/双指捏合、子集筛选、节流地理编码）。 | `MAX_MERCATOR_LAT`, `TILE_MAX_CONCURRENCY`, `GEOCODE_THROTTLE_MS`, `GEOCODE_TIMEOUT_MS`, `isValidMapCoord`, `filterPlottablePins` |
| `apps/web/src/jm-payroll-helpers.mjs` | 工资工作台表单初始化、DOM 同步、发薪参数构造与年度 YTD 整分汇总辅助。 | `PAYSLIP_LOCALE_OPTS`, `PAYSLIP_TEMPLATE_OPTS`, `normVacPct`, `createEmployeeFormState`, `createRunFormState`, `buildPayRunPayloadArgs` |
| `apps/web/src/jm-payroll-ui.mjs` | 原版 JoshMoney「工资」底栏页签（单根挂载 #obb-payroll：员工 · 工资 · T4/W-2 + 56px FAB、D-48 零静默写库与非官包硬阻断）。 | `renderPayrollTabRoot`, `openPayrollModal`, `jmPayrollActions` |
| `apps/web/src/jm-print-ca-statement.mjs` | 加拿大版「EMPLOYEE PAYROLL STATEMENT」工资表打印版（员工名、计薪期间、时薪 / 工时 / 常规工资 / 假期工资 / 应发合计， | `fmtStatementDate`, `renderCaStatementSheet`, `CA_STATEMENT_CSS` |
| `apps/web/src/jm-print-docs.mjs` | JoshMoney 独立单文件离线打印/导出 HTML 模板（三语专业发票 A4、批量导出、甲乙双方签字合同报价单、T4/W-2/1099 年度税表）。 | `A4_PAGE_WIDTH`, `A4_PAGE_HEIGHT`, `toEmbedA4Html`, `openStandalonePrintWindow`, `renderInvoicePrintHtml`, `renderInvoiceBatchPrintHtml` |
| `apps/web/src/jm-print-i18n.mjs` | 打印单据三语字典（发票/工资单）、模板归一化、YTD 汇总与加拿大版 Employee Paystub 渲染。 | `normalizePayslipTemplate`, `fmtStubNum`, `fmtHoursHHMM`, `INVOICE_LOCALE_OPTS`, `INVOICE_DEFAULT_NOTES`, `normalizeInvoiceLocale` |
| `apps/web/src/jm-tabs.css` | 1:1 对齐原版 JoshMoney 五页视觉与交互（总览 HomeView / 记账 LogView / 发票 InvoicesTabView / 工资 PayTabView / 报税 TaxTabView）与底栏，小助理页（home）保持不变。 | — |
| `apps/web/src/jm-tax-ui.mjs` | 原版 JoshMoney「报税」底栏页签（单根挂载 #obb-tax-root：年度简报、T2125/GIFI/Schedule C 栏位、GST 常规与简易法对比、小票区间与交接包）。 | `periodBoundsForBookYear`, `renderTaxTab`, `jmTaxActions` |
| `apps/web/src/ledger-detail.mjs` | 【记账】单笔流水与单据详情视图、一键修改、支出/收入互转、删除作废与红字对冲操作。 | `ACTION_LABEL`, `ENTRY_KIND_LABEL`, `DOC_TYPE_LABEL`, `STATUS_LABEL`, `zhEntryKind`, `zhDocType` |
| `apps/web/src/ledger-view.mjs` | 【记账】原版 JoshMoney 三栏视图（总览/明细/分类）、期间筹码与可折叠三列汇总、挂账未付虚影行、复式分录详情与闪电键盘。 | `isPinsLoadedForBook`, `loadPins`, `drawCharts`, `chartSlot`, `chartBody`, `pinSpec` |
| `apps/web/src/login-book-guard.mjs` | 登录后第一次同步之前保护本机账本，不让两本账被悄悄并在一起（体检 H2）： | `setAsideLocalBooks`, `STASH_KEEP`, `stashBeforeSignIn` |
| `apps/web/src/manual-forms.mjs` | 「记一笔」三段式向导壳层（托管 jm-entry-wizard.mjs）与里程、自定义图表弹窗入口。 | `createManualForms` |
| `apps/web/src/mcp-connection-format.mjs` | 外部 AI 连接列表的纯格式化（scope/状态/类型中文标签与一行摘要），无 DOM 依赖可单测。 | `scopeLabel`, `connectionKindLabel`, `connectionStatusLabel`, `auditOutcomeLabel`, `connectionSummary`, `deadProposalStateLabel` |
| `apps/web/src/mcp-connections.mjs` | 设置里「外部 AI 连接」管理——OAuth 一键连接说明、连接列表（scope/过期/状态）、 | `openMcpConnections`, `refreshDeadProposals`, `requeueDeadProposalUi`, `clearDeadProposalUi`, `refreshMcpConnections`, `revokeMcpConnectionUi` |
| `apps/web/src/migration-import-core.mjs` | 迁移导入解析纯函数（P2-1：QuickBooks IIF / Xero & QBO journal CSV → 平衡分录预览）。 | `toCents`, `parseIif`, `parseJournalCsv`, `parseMigrationFile`, `trialTotals` |
| `apps/web/src/migration-import.mjs` | 迁移导入 UI（P2-1：QuickBooks IIF / Xero journal CSV 预览→逐笔确认卡；全量分录导出）。 | `openMigrationImport`, `stageMigration`, `exportJournal` |
| `apps/web/src/mobile-ui.mjs` | 全站移动端交互底座（底部选择面板 Bottom Sheet Picker 接管原生 <select>、遮罩点按与下滑手势收起抽屉）。 | `openSelectPicker`, `openSelectPickerById`, `filterSelectPicker`, `closeSelectPicker`, `pickSelectOption`, `installMobileUi` |
| `apps/web/src/muse-shell.css` | 悬浮顶栏、同伴头像名牌、3 标签底栏、圆角气泡、药丸输入栏、桌面端宽屏适配与侧滑抽屉样式。 | — |
| `apps/web/src/muse-shell.mjs` | Muse 版式与 Bibi 动态同伴交互壳（多状态毛绒动画切换、双行工作胶囊、侧滑抽屉、同伴主页、点子/目标/资源库与药丸输入栏）。 | `COMPANION_SKINS`, `getCompanionSkin`, `applyCompanionSkinDom`, `setCompanionSkin`, `museDisplayName`, `setBibiState` |
| `apps/web/src/muse-spaces.css` | Muse 多空间列表（点子/目标/资源库文件行）、分段胶囊切换器、侧滑抽屉与同伴主页样式。 | — |
| `apps/web/src/onboarding-core.mjs` | 首跑引导纯函数（省份/货币/财年默认值、英文示例句、漏斗埋点事件构造；无金额/商家/PII）。 | `MEET_STEPS`, `provinceFromTimeZone`, `inferBookDefaults`, `CURRENCY_OPTIONS`, `defaultCurrencyForCountry`, `CA_TAX_LABELS` |
| `apps/web/src/payroll-export-core.mjs` | 工资/税务数据包 CSV 纯函数（ROE / T4A / PD7A 月度拆分 / T4 Summary / 直存净薪单）。 | `roeCsv`, `t4aCsv`, `remittanceCsv`, `t4SummaryCsv`, `netPayCsv`, `downloadCsv` |
| `apps/web/src/probe-control.mjs` | 老板拍板与记忆归档中心（归档提醒、找回误驳回卡片、商户分类记忆管理、后台自愈升级回执）与双平面对话控制执行器。 | `loadDecisionArchive`, `dismissProbe`, `setProbeThreshold`, `snoozeProbe`, `restoreProbePolicy`, `undoProbePolicy` |
| `apps/web/src/proposal-edit.mjs` | 待确认卡片 1 秒改数弹窗（支持算式求值、支出/收入方向互转、分类与付款账户修改与确认入账）。 | `bindProposalEditLearnMerchant`, `onEditPopoverKindChange`, `openEditPopover`, `closeEditPopover`, `saveEditPopover` |
| `apps/web/src/proposal-notify.mjs` | P0-4 老板提醒与深链——邮件/Web Push 点开直达确认卡（?confirm=<inboxId>&book=<bookId>）、 | `parseConfirmDeepLink`, `aggregatePending`, `allBooksPending`, `handleConfirmDeepLink`, `startProposalPoll`, `webPushSupported` |
| `apps/web/src/quick-parse-guard.mjs` | 离线解析器护栏（D-309）：认不准就不写库——命令词、单据号、负数/零/超大金额、相对日期、多步指令、疑似注入一律转云端或手填。 | `stripDocNumbers`, `expandAmountUnits`, `MAX_L0_AMOUNT`, `resolveSpokenDate`, `guardEntryText`, `guardAmount` |
| `apps/web/src/quick-parse.mjs` | 指令栏离线确定性口语解析器（L0 零成本识别记支出、收款、开票、里程、中文口语数字与多笔连报）。 | `hasSemanticResidualConflict`, `hasUncertainIntent`, `resolveRange`, `rangeLabel`, `BUILTIN_COMMANDS`, `matchCommands` |
| `apps/web/src/receipt-capture.mjs` | Web 端小票压缩与云端识图、原生 OCR 直录接入、多槽本机小票队列状态栏与 Google Drive 静默补传。 | `drive`, `isEntryWizardOpen`, `setReceipt`, `clearActiveReceipt`, `loadReceipt`, `renderReceiptBar` |
| `apps/web/src/receipt-image.mjs` | 小票图片解码、缩放压缩与 Base64 编码（自 receipt-capture.mjs 原样拆出，行为不变）。 | `MAX_RECEIPT_EDGE_PX`, `MAX_RECEIPT_DECODED_BYTES`, `blobToBase64`, `compressReceiptImage` |
| `apps/web/src/receipt-merchants.mjs` | 加美小票常见商户词典、加油站识别、T2125 税表科目映射与收支/账户类型推断。 | `normalizeCategoryKey`, `TOTAL_LABEL`, `SUBTOTAL_LABEL`, `CJK_TOTAL_LABEL`, `CJK_TAX_LABEL`, `CJK_CHANGE` |
| `apps/web/src/receipt-parse.mjs` | 确定性小票 OCR 文本解析器（只提取商户/日期/票面总计/税额候选，绝不做入账算术，算税归 obb-core）。 | `isReceiptTaxExempt`, `receiptAmountRows`, `receiptTotalCheck`, `parseReceiptText`, `parseReceiptOcr`, `parseQuickEntry` |
| `apps/web/src/receipt-queue.mjs` | 本机多槽小票队列（IndexedDB 持久化）、切账本隔离上传、Google Drive 后台静默补传与 drive.attachTransaction 原子回填及本机原图预览。 | `isLocalReceiptId`, `extractLocalReceiptId`, `makeLocalDriveId`, `onReceiptQueueChange`, `computeBlobSha256`, `getReceiptThumbUrl` |
| `apps/web/src/receipt-rows.mjs` | 把倾斜或褶皱小票的 OCR 文本框按行高与斜度重新拼回同一印刷行（mergeReceiptRows）。 | `mergeReceiptRows` |
| `apps/web/src/self-evolve-ui.mjs` | 工作台自进化与可塑软件引擎（L1→L0 句式蒸馏同步匹配、痛觉摩擦采集、对话即造新胶囊与一键自适应改造/回滚）。 | `isModuleSynthesisCommand`, `tryMatchSyncedIntent`, `recordIntentDistillation`, `recordFriction`, `loadHealedUpgrades`, `clearHealedUpgrade` |
| `apps/web/src/set-aside-notice.mjs` | 登录时账本被另存（先记账后登录 / 换账号）后，给老板看的一次性说明弹窗（体检 H2）。从 sync-bar.mjs 拆出，保持单文件 ≤800 行。 | `announceSetAside` |
| `apps/web/src/settings-prefs.mjs` | 设置页里的「字号」「Bibi 自动保存」「单据语言与模板」三块偏好；就地生效、记在本机，不另开设置页。 | `applyFontScale`, `initFontScale`, `prefsSectionsHtml`, `prefsActions` |
| `apps/web/src/site.css` | OpenBizBooks 官网与开发者页样式表（极简浅色微粒互动风 + 深色模式适配，复用 tokens.css）。 | — |
| `apps/web/src/site.js` | OpenBizBooks 官网交互脚本（中英双语、深浅主题、微粒物理场、自动轮播舞台、聚光卡片与试玩演示）。 | — |
| `apps/web/src/spoken-numbers.mjs` | 中文口语数字确定性转写（两百二十六块五 / 48块5 / 一万六千二 / 1.5万）与一口气连报多笔子句切分器（本地精确按分转写）。 | `parseChineseCardinal`, `normalizeSpokenNumbers`, `parseMultiEntryBatch` |
| `apps/web/src/sync-bar.mjs` | 无感账号与异常提示顶栏、左上角「我的账本」多账本切换与建账引导、邮箱验证码登录、Remote MCP 令牌与 JoshMoney 导入。 | `syncStatusText`, `renderHeader`, `scheduleSync`, `syncNow`, `startBackgroundSync`, `localBooks` |
| `apps/web/src/system-notify.mjs` | 系统级提醒统一层——分类开关（待确认卡/到期账单/工资税务截止/同步异常）、 | `NOTIFY_CATEGORIES`, `notifyPrefs`, `setNotifyPref`, `coalesceDecision`, `desktopBridge`, `systemNotifySupported` |
| `apps/web/src/table-wheel-ui.mjs` | 多行脏表格/微信/外卖/银行乱序流水粘贴识别、本地列映射预览、脱敏表头 AI 补映射与一键批量暂存卡片。 | `isDirtyTablePaste`, `buildDirtyTableCard`, `renderDirtyTableBodyHtml`, `commitDirtyTableCard` |
| `apps/web/src/tax-year-warning.mjs` | 税表年份过期的强提示（体检 H3）。内核在工资 / 里程结果里带回 `yearWarning`（中英两份文案）， | `pickYearWarning`, `uiLang`, `yearWarningText`, `renderYearWarning` |
| `apps/web/src/theme-palette.mjs` | 全站唯一语义色彩总表（暖白 + 墨绿 JoshMoney 真源、浅/深双主题、严肃财务收入绿/支出红/税额蓝/锁单琥珀与图表色，自动同步生成 tokens.css）。 | `LIGHT_THEME_TOKENS`, `DARK_THEME_TOKENS` |
| `apps/web/src/tokens.css` | 全站与工作台共用的设计令牌（像素级对齐 Muse 极简纯白画布 + 收入绿/支出红/税额蓝严肃财务语义色）。 | — |
| `apps/web/src/toolbox-invoicing-assets.mjs` | 【工具箱】固定资产折旧（CRA CCA / IRS Section 179）弹窗、JoshMoney 模块数据自动补齐与客户地图模块转发。 | `syncJoshMoneyModules`, `openAssetsModal`, `switchAssetsTab`, `scheduleAssetPreview`, `submitFixedAsset` |
| `apps/web/src/toolbox-modals.mjs` | 【工具箱】固定收支、供应商账单与到期提醒弹窗及单据核销动作。 | — |
| `apps/web/src/toolbox-view.mjs` | 【工具箱】JoshBox 五合一模块胶囊开关与安装、加拿大各省税率速查及全球区域税包自生长安装。 | `resetTaxLookRegion`, `renderToolbox`, `renderTaxCard`, `handleTaxPackChange`, `activateTaxPack`, `ensureCapsuleInstalled` |
| `apps/web/src/toolbox.mjs` | 【工具箱】胶囊元信息、客户地图外链格式化与加美工资单 HTML 渲染。 | `MODULE_INFO`, `REGION_ZH`, `moduleInfo`, `isTaxPack`, `RECURRING_FREQ_LABELS`, `RECURRING_PRIORITY_LABELS` |
| `apps/web/src/trust-policy-ui.mjs` | P1 信任策略设置界面——按连接/收票邮箱设自动入账额度（单笔+每日、可按商家/科目收窄）、 | `trustSectionHtml`, `refreshTrustSection`, `addTrustRule`, `saveTrustRuleLimits`, `toggleTrustRuleEnabled`, `deleteTrustRule` |
| `apps/web/src/trust-policy.mjs` | P1 信任策略确认引擎（纯判定，无 DOM/网络依赖，可单测）。 | `TRUST_HARD_PER_TX_CENTS`, `TRUST_HARD_DAILY_CENTS`, `TRUST_MIN_CONFIDENCE`, `AUTO_ELIGIBLE_TOOLS`, `NEVER_AUTO_TOOLS`, `TRUST_SENSITIVE_ACCOUNTS` |
| `apps/web/src/ui-ai-cards.mjs` | 「AI 同事」卡片的统一外壳（计划 / 确认 / 回报 / 出错）。只负责长相，不碰数据： | `renderAiCard`, `envelopeToCard`, `planToCard`, `mountAiCardPreview` |
| `apps/web/src/ui-ai-owner.mjs` | AI 同事「改账 / 计划 / 设置变更」待确认卡（D-316 / D-317 / D-310）与回报卡、额度用完 / 暂不支持 / 出错提示卡。 | `warnTexts`, `isOwnerCard`, `planTitle`, `proposalToCard`, `undoPlan`, `feedCount` |
| `apps/web/src/ui-base.css` | 基础组件层（列表行、卡片、分段、按钮、表单行、底部弹层、空状态、骨架屏），只用 tokens.css 令牌，新页面统一用 ui- 类。 | — |
| `apps/web/src/ui-empty.mjs` | 空状态唯一写法：线性图标 + 一句标题 + 一句说明 + 至多一个主动作。各页面不再各写一句灰字。 | `emptyHtml` |
| `apps/web/src/ui-feel.mjs` | 手感层（与业务无关）：悬浮按钮随滚动让开、全站统一的触感反馈（芯片 / 分段 / 确认）。只在 installGestures 里装一次。 | `installFeel` |
| `apps/web/src/ui-redesign.css` | 界面重做层（最后加载）：底栏四栏+正中「交给 Bibi」、页头、单据分段、弹层外壳、AI 同事卡片语气；逐步取代旧页面里各写一套的样式。只用 tokens.css 令牌。 | — |
| `apps/web/src/ui-sheet.mjs` | 底部弹层的统一入口 openSheet/closeSheet：内部就是全站唯一的弹层原语 modal()（遮罩、滑入、下拉关闭、安全区、返回手势都由它负责），只提供统一的标题栏外观。 | `openSheet`, `closeSheet`, `isSheetOpen` |
| `apps/web/src/voice.mjs` | Bibi 五端混合语音引擎（端侧 $0 优先 + 云端 Whisper 词表偏置与静音自停 + 0.9 秒气口合并自动提交 + 只读语音秒答 + 免提语音交班对讲）。 | `VOICE_FINAL_DEBOUNCE_MS`, `bindVoiceCommandRunner`, `isHandsFreeActive`, `isVoiceUtteranceSubmitReady`, `cancelVoiceAutoSubmit`, `loadSttLang` |
| `apps/web/src/wb-state.mjs` | 网页工作台共享运行态、WASM 内核调用封装（rpc/tool/ownerDo）、IndexedDB 持久化与三端统一错误展示。 | `icons`, `NATIVE`, `OWNER`, `MCP_VIEW`, `CA_REGIONS`, `RECEIPT_TOOLS` |
| `apps/web/src/workbench-views.css` | 三栏工作台业务视图样式（闪电键盘、工具箱胶囊、确认弹窗、四格老板看板、图表与查重卡片）。 | — |
| `apps/web/src/workbench.css` | 三栏离线工作台样式表（桌面与手机自适应、底部指令栏避让键盘、卡片与看板布局）。 | — |
| `apps/web/src/workbench.mjs` | 网页工作台总启动入口（加载 WASM 内核与五合一胶囊，连接 AI 同事、复式底账、发票/工资/报税五底栏、同步顶栏与原生宿主桥）。 | `renderAll`, `isIdleForSilentReload`, `tryFlushPendingHotReload`, `checkAppUpdate`, `boot` |
| `apps/web/sw.js` | 网页离线优先 Service Worker（预缓存核心 UI、拆分模块与 WASM 内核，确保断网 0ms 秒开）。 | — |

### 三、`workers/obb-cloud/src`（Cloudflare 同步 + Remote MCP + AI 网关）

| 文件 | 用途（首行注释） | 主要导出函数 / 类型 |
| :--- | :--- | :--- |
| `workers/obb-cloud/src/ai_provider.js` | 云端统一 AI 模型调用底座（默认 Cloudflare Workers AI，支持环境变量无缝切换外部强模型 OpenAI/Gemini 兼容网关）。 | `extractAiText`, `runChatModel`, `parseJsonObject` |
| `workers/obb-cloud/src/ai_receipt.js` | 云端纯内存零留存小票视觉识图网关（@cf/meta/llama-4-scout-17b-16e-instruct，≤1.5MB 校验、日配额拦截、只原样提取票面文字与数字、严禁自行算税）。 | `recognizeReceiptBytes`, `handleAiReceipt` |
| `workers/obb-cloud/src/ai_solver.js` | 第一性原理 AI 自解与现场造轮子云端编排器（否定约束纠偏、多步工具编排、只读 SQL/算式表/通用分录微轮子合成与匿名蓝图统计）。 | `SOLVER_SYSTEM_RULES`, `solverSystemRules`, `handleAiSolve`, `handleAiMapTable`, `handleWheelBlueprint` |
| `workers/obb-cloud/src/ai_voice.js` | 云端短语音转文字网关（@cf/openai/whisper-large-v3-turbo，纯内存转完即焚、256KB 时长上限与单账号日配额硬卡）。 | `handleAiStt` |
| `workers/obb-cloud/src/auth.js` | 邮件确认链接 + 6 位验证码兜底登录、多设备会话鉴权与设备管理路由。 | `otpEmailContent`, `findOrCreateUser`, `createDeviceSession`, `authenticate`, `verifyOtpCode`, `handlePublicAuthRoutes` |
| `workers/obb-cloud/src/backup_freshness.js` | MCP 读回执与 CPA 门户的数据新鲜度戳（P0-2）。外部 AI / 会计读的是 R2 整库备份， | `buildFreshness`, `loadFreshness`, `freshnessNote` |
| `workers/obb-cloud/src/backup_restore.js` | P0-7 备份还原（服务端）——老板在 App 里选一份历史云备份还原这本账。 | `bookStats`, `handleBackupRestore` |
| `workers/obb-cloud/src/bank_provider.js` | P2-2 银行聚合商供应商无关接口。默认 disabled：未签约/未配置时明确报错， | `bankProviderStatus`, `createLinkToken`, `exchangePublicToken`, `syncTransactions`, `disconnect` |
| `workers/obb-cloud/src/biz_agent.js` | 24×7 自主同事云端引擎（专属收票邮箱路由、tools:[] 隔离防注入账单抽取、极窄对内 L2 铁笼与 30 天一错熔断、每日 60 秒晨报）。 | `INBOUND_EMAIL_DOMAIN`, `L2_HARD_MAX_CENTS`, `L2_MIN_APPROVALS`, `L2_BAND_TOLERANCE`, `L2_COOLDOWN_MS`, `R2_TMP_RETENTION_MS` |
| `workers/obb-cloud/src/cloud.js` | R2 整库云备份、Remote MCP（只读快照查询 + 写意图排入 mcp_inbox）、PII 脱敏 AI 意图网关、区域税包 L2 起草与 CPA 零账号只读协作者门户。 | `BACKUP_KEEP`, `pickRetained`, `mcpBoundBook`, `handleCloudRoutes`, `handleMcp`, `bookLocalDate` |
| `workers/obb-cloud/src/colleague_reply.js` | AI 财务同事回复规则（D-34，先亮依据再请拍板）与 /v1/ai/colleague 处理（中英双语）。 | `COLLEAGUE_REPLY_RULES_EN`, `COLLEAGUE_REPLY_RULES`, `handleAiColleague` |
| `workers/obb-cloud/src/cpa_collab.js` | 会计协作补强（P1-6）：CPA 包 ZIP 打包、访问审计、老板批注回复。 | `crc32`, `buildZip`, `ensureCpaCollabTables`, `auditCpaAccess`, `handleCpaCollabOwnerRoutes`, `handleCpaZipRoute` |
| `workers/obb-cloud/src/cpa_portal.js` | CPA 零账号 Magic Link 只读协作者门户（路由鉴权、只读试算表/明细视图与审阅批注）。 | `handleCpaOwnerRoutes`, `handleCpaPublicRoutes` |
| `workers/obb-cloud/src/email_link.js` | 邮件「确认登录」+ 确认页三选一配对数字，原窗口轮询自动登进（JoshLabs 标准，D-53，样板 Cabinet-X D-266）。 | `randomToken`, `pickNumbers`, `describeDevice`, `SEND_WINDOW_MS`, `MAX_SENDS_PER_EMAIL`, `MAX_SENDS_PER_SOURCE` |
| `workers/obb-cloud/src/entitlements.js` | 权益/计费基础设施（P1-5）：套餐与限额可配置，默认全员 free 且不收费；价格数字未定，不在此写死售价。 | `DEFAULT_PLANS`, `loadPlans`, `planForUser`, `aiDailyLimit`, `handleEntitlementRoutes` |
| `workers/obb-cloud/src/evolve.js` | 云端 AI 自进化引擎（两级渐进工具寻址路由、L2 对话合成五合一胶囊+WASM 六重沙盒自愈校验、零隐私进化遥测与架构师 RFC）。 | `capsuleSynthPrompt`, `handleEvolveRoutes` |
| `workers/obb-cloud/src/file_intake.js` | MCP 文件接入（P1-2）——外部 AI 经 MCP 把小票/发票图片、PDF、银行 CSV、 | `FILE_MAX_BYTES`, `FILE_BASE64_MAX_BYTES`, `FILE_OCR_MAX_BYTES`, `FILE_UPLOAD_TOKEN_TTL_MS`, `FILE_DEFAULT_RETENTION_DAYS`, `FILE_TOOLS` |
| `workers/obb-cloud/src/file_parse.js` | MCP 文件接入的确定性解析（银行 CSV 行、PDF 文本层），无 AI、无副作用。 | `parseBankCsvRows`, `extractPdfText` |
| `workers/obb-cloud/src/funnel.js` | 首跑漏斗埋点聚合（只存步骤+语言+省份大类的日计数，无金额/商家/PII/用户标识）。 | `FUNNEL_STEPS`, `sanitizeFunnelEvent`, `ensureFunnelTable`, `handleFunnelRoutes`, `funnelSummary` |
| `workers/obb-cloud/src/http.js` | Cloudflare Worker HTTP JSON/CORS 响应与 SHA-256 / 常量时间比较等零依赖纯底座工具。 | `timingSafeEqualStr`, `json`, `sha256Hex`, `randomHex` |
| `workers/obb-cloud/src/index.js` | Cloudflare Worker 顶层请求路由分发、健康检查、L1 评测门禁与 Android R2 自升级静态分发入口。 | — |
| `workers/obb-cloud/src/intent-catalog.generated.js` | 云端意图路由用的工具目录（名字、参数、必填、只读、中英关键词与用法），由内核定义自动生成，云端候选路由、提示词、求解器清单共用。 | `INTENT_CATALOG_HASH`, `INTENT_CATALOG` |
| `workers/obb-cloud/src/intent_router.js` | 云端「一句话 -> 工具」意图路由（候选工具选择、提示词、护栏）。工具清单来自自动生成的 intent-catalog.generated.js（审计问题 10），不再手写。 | `CATALOG`, `toolBrief`, `solverToolSummary`, `looksMultiAction`, `splitActions`, `selectCandidateTools` |
| `workers/obb-cloud/src/invoice_delivery.js` | 发票真发送（老板确认后经云端邮件通道发出）+ 发票分享链接 + 送达状态回写。 | `ensureInvoiceDeliveryTables`, `validEmail`, `verifiedSendDomains`, `senderIdentity`, `sendViaProvider`, `handleInvoiceDeliveryRoutes` |
| `workers/obb-cloud/src/joshmoney.js` | 云端只读关联与导出老板在 05JoshMoney 的历史账本，供客户端内核迁入。 | `foldJoshMoneyBook`, `findJoshMoneyUser`, `handleJoshMoney` |
| `workers/obb-cloud/src/materialize.js` | P2-5 服务端 OpLog 物化读。备份之后已同步到云端的记录，在读之前应用到 | `loadMaterializedKernel` |
| `workers/obb-cloud/src/mcp_receipts.js` | 外部 AI 的「执行回执」（O-25 / D-323 + P0-4）：设备拉取收件箱后回报每条意图是出卡了还是失败了； | `ackInbox`, `proposalStatus`, `handleInboxRoutes` |
| `workers/obb-cloud/src/mcp_resources.js` | MCP resources/prompts（P1-2 后半）：账本概览/科目表/税期日历只读资源 + 常用任务提示词。 | `MCP_RESOURCES`, `MCP_PROMPTS`, `promptMessages`, `readResource`, `handleResourcePrompt` |
| `workers/obb-cloud/src/oauth.js` | OAuth 2.1 连接层（protected-resource/AS metadata、动态客户端注册、PKCE 授权、 | `MCP_SCOPES`, `DEFAULT_RATE_LIMIT_PER_MIN`, `ensureOauthTables`, `originOf`, `parseScopes`, `validRedirectUri` |
| `workers/obb-cloud/src/owner_metrics.js` | 主人端（feedback.joshlabs.app）只读业务汇总与待办结单接口（令牌不匹配回 404，源头邮箱脱敏）。 | `PR_ONLY_DOMAINS`, `torontoDayBoundsMs`, `maskEmail`, `verifyOwnerMetricsAuth`, `buildOptimizeInstruction`, `handleOwnerMetrics` |
| `workers/obb-cloud/src/proposal_events.js` | P0-4 实时回执与推送——批准/拒绝立即回写（不等备份上传）、连接 Webhook 回调 | `ensureProposalEventTables`, `b64url`, `b64urlDecode`, `validWebhookUrl`, `dispatchProposalEvent`, `processDueWebhookDeliveries` |
| `workers/obb-cloud/src/proposal_lifecycle.js` | P0-5 幂等与提案生命周期硬化——云端存 payload hash，同 key 不同参数明确报 | `QUEUED_TTL_MS`, `WAITING_TTL_MS`, `DERIVED_KEY_GRACE_MS`, `EXPLICIT_KEY_RETENTION_MS`, `TERMINAL_PURGE_MS`, `ensureInboxLifecycleColumns` |
| `workers/obb-cloud/src/r2_cleanup.js` | P0-7 R2 对象清理——按前缀分页删干净（R2 list 一页最多 1000 个， | `bookDbKey`, `bookBackupPrefix`, `bookSnapshotKey`, `deleteR2Prefix`, `deleteBookR2Objects` |
| `workers/obb-cloud/src/reply_lang.js` | Bibi 云端回复语言判定与双语文案（英文界面全英文回复、中文界面零回归、老客户端缺字段按输入推断）。 | `resolveReplyLang`, `t`, `replyLangInstruction`, `aiRateLimitedBody` |
| `workers/obb-cloud/src/sync.js` | D1+R2 账本列表、用户偏好、OpLog 幂等推送/增量拉取、快照检查点压缩与账户数据清除路由。 | `handleSyncAndBookRoutes` |
| `workers/obb-cloud/src/trust_policy.js` | P1 信任策略确认引擎（云端侧）——老板专属的自动入账策略存储（跨设备一致、 | `TRUST_HARD_PER_TX_CENTS`, `TRUST_HARD_DAILY_CENTS`, `ensureTrustTables`, `normalizeMerchantKey`, `sanitizePolicy`, `getTrustPolicy` |
| `workers/obb-cloud/src/worker.js` | Cloudflare 生产环境绑定入口（注入 WASM 内核与五合一胶囊目录后转交 index.js，并承接 Email Routing 与每日定时晨报）。 | — |

### 四、`apps/ios` & `apps/android` & `scripts`（10% 薄原生壳与构建切包脚本）

| 文件 | 用途（首行注释） | 主要导出函数 / 类型 |
| :--- | :--- | :--- |
| `apps/ios/OpenBizBooks/GoogleAuth.swift` | iOS 宿主 Google Drive（drive.file）系统浏览器 PKCE 授权与 Keychain 刷新令牌托管。 | `GoogleAuth` |
| `apps/ios/OpenBizBooks/LegacyLedger.swift` | 把手机里旧版 JoshMoney 账本文件（SQLite/joshmoney.db）复制一份并从副本读成 JSON 交给网页层，原文件只读不动（D-307）。 | `LegacyLedger`, `ReadError` |
| `apps/ios/OpenBizBooks/NativeServices.swift` | iOS 原生端侧语音识别（SFSpeechRecognizer）、Vision 小票拍照 OCR 与 Face ID 生物锁。 | `SpeechService`, `ReceiptOCR`, `ReceiptPicker`, `AppLock`, `LockOverlay` |
| `apps/ios/OpenBizBooks/OpenBizBooksApp.swift` | iOS 薄原生宿主 App 入口与锁屏遮罩。 | `OpenBizBooksApp` |
| `apps/ios/OpenBizBooks/PackStore.swift` | iOS 离线工作台包托管与静默热更（本地 0ms 秒开 + SHA-256 增量复用 + pending→active 5 秒防变砖看门狗与自动拉黑回退）。 | `PackStore` |
| `apps/ios/OpenBizBooks/WebShell.swift` | iOS WKWebView 离线包宿主与 window.OBB.native 双向消息桥。 | `WebShell`, `Coordinator`, `BundleSchemeHandler` |
| `apps/android/app/src/main/java/com/openbizbooks/app/AppUpdater.kt` | Android 端内静默检查云端新版本 APK、校验哈希并唤起系统安装。 | `AppUpdater` |
| `apps/android/app/src/main/java/com/openbizbooks/app/LegacyLedger.kt` | 把手机里旧版 JoshMoney 账本文件（SQLite/joshmoney.db）复制一份并从副本读成 JSON 交给网页层，原文件只读不动（D-307）。 | `LegacyLedger` |
| `apps/android/app/src/main/java/com/openbizbooks/app/MainActivity.kt` | Android 薄原生宿主（WebView 离线壳、端侧 STT、ML Kit 小票 OCR、指纹锁与 Google Drive 授权）。 | `MainActivity` |
| `apps/android/app/src/main/java/com/openbizbooks/app/PackStore.kt` | Android 离线工作台包托管与静默热更（本地 0ms 秒开 + SHA-256 增量复用 + pending→active 5 秒防变砖看门狗与自动拉黑回退）。 | `PackStore` |
| `scripts/ai-eval-scenarios.mjs` | AI 同事「场景评测」——114 条真实口语（中英、含糊、多步、危险、改错账、跨账本）， | — |
| `scripts/ai-eval.mjs` | 运行 fixtures/ai-eval 的 60 条口语与小票解析准确率门禁评测。 | — |
| `scripts/audit/chat-probes.mjs` | 反审探针（只读诊断，不进门禁）：把「离线 L0 解析会错记」的口语，真的送进 App 的直录通道 | — |
| `scripts/audit/cloud-probes.mjs` | 反审探针（只读诊断，不进门禁）：在本机内存版 D1/R2 上起云端 Worker， | — |
| `scripts/audit/kernel-probes.mjs` | 反审探针（只读诊断，不进门禁）：用真实 WASM 内核，像外部 AI 一样调工具，逐条验证 | — |
| `scripts/audit/sandbox-dos.mjs` | 被 kernel-probes.mjs 以子进程运行：无限递归 CTE 应被内核拒绝或限时，否则本进程一直不返回。 | — |
| `scripts/auto-evolve-runner.mjs` | L4 代码级 AI 自升级无人值守调度器（拉取 D1 evolution_issues -> 隔离 worktree -> 白名单路径审计 -> 全量门禁 -> 无感热更上线 -> 结单闭环）。 | `classifyChangedPaths` |
| `scripts/build-android-play-aab.sh` | 构建并签名用于 Google Play 上架的 OpenBizBooks Release AAB（package=ca.joshmoney.app，剥离自升级权限）。 | — |
| `scripts/build-android.sh` | 同步最新网页工作台与 WASM 内核到 Android assets 并编译 APK。 | — |
| `scripts/build-cloud.sh` | 构建网页内核资产并同步到 workers/obb-cloud/kernel/ 供云端测试与部署。 | — |
| `scripts/build-ios-release.sh` | 构建、签名并导出 OpenBizBooks App Store Release IPA（Bundle ID: ca.joshmoney.app）。 | — |
| `scripts/build-ios.sh` | 同步最新网页工作台与 WASM 内核到 iOS 工程并编译安装到模拟器。 | — |
| `scripts/build-web.sh` | 编译 wasm32 release 微内核、打包五合一胶囊，并按全量前端与内核字节哈希自动更新 sw.js 与 pack-manifest.json 热更清单。 | — |
| `scripts/check-boundaries.mjs` | 模块边界（依赖方向）+ 单文件 ≤800 行门禁，规则见 scripts/boundaries.config.json 与 docs/OWNERSHIP.md。 | — |
| `scripts/check-contracts.mjs` | 0.1 秒四端契约对账与架构红线门禁（Rust 真源同步、onclick 断链、SW 缓存、RPC/工具名、Swift/Kotlin 原生桥、文档死链、文件体积与算钱红线）。 | — |
| `scripts/check-hardcoded-colors.mjs` | 全站单一色彩总表与业务层零硬编码色值门禁（拦截裸写 #hex/rgb/hsl 与 var(--x,#...) 兜底，冻结存量水位线只减不增）。 | — |
| `scripts/check-ui-tokens.mjs` | 界面令牌体检与门禁——统计业务层硬编码字号/圆角/间距/内联 style，存量水位线只减不增（scripts/ui-token-budgets.json）。 | — |
| `scripts/clean-temp.mjs` | 构建后轻量临时文件自动清理（保留 target/node_modules/.wrangler/.gradle 增量缓存，清理 >7 天非活跃 .worktrees、*.log、*.tmp 与 coverage/）。 | — |
| `scripts/cloud-release.sh` | Cloudflare Workers Builds（Linux 构建机）上构建与发布，分支 cloud-release 触发；本机发布仍用 deploy-site.sh / deploy-bibi.sh。 | — |
| `scripts/codemod-tokens.mjs` | 一次性把业务层裸写的字号 / 圆角 / 间距换成令牌（字号 9 档、圆角 5 档+全圆、间距精确命中档位才换）。可重复运行（已换的不再动）。 | — |
| `scripts/deploy-bibi.sh` | 供 Bibi 守护进程（joshlabs-agentd）批准上线后按最新提交改动路径精准单通道部署。 | — |
| `scripts/deploy-site.sh` | 构建网页工作台并通过 Wrangler 部署到 openbizbooks.com。 | — |
| `scripts/gen-intent-catalog.mjs` | 云端「一句话 -> 工具」意图目录的唯一生成器（审计问题 10）。 | — |
| `scripts/install-git-hooks.mjs` | 随 npm install (prepare) 自动安装可移植 Git pre-commit 钩子，并在本机外置缓存存在时守护 node_modules 相对软链。 | — |
| `scripts/ios-ensure-signing.mjs` | 确保本机存在 ca.joshmoney.app 的 App Store Provisioning Profile 与分发证书。 | — |
| `scripts/migrate-joshmoney-drive.mjs` | JoshMoney 只读 Drive 客户端、OpenBizBooks Drive 客户端与本地回环 OAuth 授权辅助。 | `DRIVE_FILE_SCOPE`, `DRIVE_READONLY_SCOPE`, `createReadOnlyJmDriveClient`, `createObbDriveClient`, `loadOpenBizBooksOAuthConfig`, `runLocalLoopbackOAuth` |
| `scripts/migrate-joshmoney-receipts.mjs` | 将旧版 JoshMoney 小票原图幂等迁移至 OpenBizBooks/Receipts 并回写 SQLite drive_file_id。 | `parseReceiptUriList`, `basenameOfUri`, `normalizeReceiptName`, `extractReceiptRefsFromTx`, `matchReceiptName`, `planReceiptMigration` |
| `scripts/migrate-joshmoney-receipts.test.mjs` | JoshMoney 小票迁移脚本单元测试（dry-run/apply/去重/匹配校验）。 | — |
| `scripts/mobile-risk-gate.mjs` | 掌上研发三色风险闸门（按 git diff 文件路径与手写行数机械判定 R0/R1/R2，防手机端误推核心内核/鉴权/原生壳变更）。 | `R0_MAX_FILES`, `R0_MAX_LINES`, `R1_MAX_FILES`, `R1_MAX_LINES`, `AUTO_GENERATED_FILES`, `evaluateRisk` |
| `scripts/package-modules.sh` | 切分打包 modules/* 五合一胶囊并输出带 SHA-256 签名的 dist/modules/catalog.json。 | — |
| `scripts/pre-commit-fast.mjs` | Git pre-commit 秒级钩子，自动刷新并暂存 docs/CODE_MAP.md 与 docs/CODEMAP.md，校验单一色彩门禁并对暂存 JS/MJS 做语法速检。 | — |
| `scripts/promote-blueprints.mjs` | L3 群体免疫脚本——从 Cloudflare D1 (wheel_blueprints) 扫描高频匿名工具骨架，经零 PII 与零野生样式校验后生成标准五合一胶囊晋升候选。 | `auditBlueprintCandidate` |
| `scripts/publish-android.sh` | 编译 Android 新版 APK，上传至 GitHub Releases（稳定高速 CDN），并更新 R2 latest.json 触发端内自动升级。 | — |
| `scripts/pull-open-issues.mjs` | 免过期 Token 直连 Cloudflare D1（obb-cloud）拉取与标记已自愈上线工单（evolution_issues），供后台定时 AI 巡检闭环调用。 | — |
| `scripts/release-android-play.mjs` | 全自动上传 AAB、更新双语商店文案/图标/截图并提交 Google Play Production 审核。 | — |
| `scripts/release-gate.mjs` | 发布闸门。deploy-site.sh 与 cloud-release.sh 在上线之前调用： | `runGate` |
| `scripts/release-ios-appstore.mjs` | 全自动更新 App Store Connect 更名文案/截图并提交 OpenBizBooks 3.0.0 审核。 | — |
| `scripts/release-scripts.test.mjs` | 锁住「发布脚本必须先过闸门再上线」（体检 2026-12-23 M1）。 | — |
| `scripts/sign-taxpack.mjs` | 官方税包 Ed25519 签名（维护方工具，P0-6）。税包字节一改必须重签， | — |
| `scripts/slice-graph.mjs` | 跨四端特征图谱手术刀切片器（--index 极低熵能力路由目录 + --feature/--tool/--rpc 零无关噪音代码打包）。 | `CAPABILITY_DOMAINS`, `printCapabilityIndex`, `runGraphSlice` |
| `scripts/slice.mjs` | 按函数或类型名一键切出完整源码定义（带起止行号）与全仓全部调用位置，省去 AI 猜行号多次读取。 | — |
| `scripts/speed-check.mjs` | 每晚速度体检（JOSHUA 2026-12-04）：由 ~/bin/speed-nightly.mjs 调用；只读线上正式站。 | — |
| `scripts/sync-contracts.mjs` | 以 Rust 微内核为唯一真源，自动同步或校验 obb-kernel.mjs 与 types/obb-contracts.d.ts 的错误码、RPC、工具和探针契约。 | — |
| `scripts/sync-theme-tokens.mjs` | 将单一色彩总表 apps/web/src/theme-palette.mjs 自动同步或校验对齐至 apps/web/src/tokens.css。 | — |
| `scripts/test-ai-order.test.mjs` | 锁住 `npm run test:ai` 的步骤顺序（体检 2026-12-23 M2：干净检出上契约检查排在内核编译之前，必挂）。 | — |
| `scripts/test-ai-steps.mjs` | `npm run test:ai` 的验收步骤清单（独立成文件，方便用测试锁住顺序）。 | `STEPS`, `RELEASE_GATE` |
| `scripts/test-ai.mjs` | AI 专用静默全量验收器（全过时只输出 1 行摘要省 90% 上下文，失败时精准打印报错栈与退出码）。 | — |
| `scripts/ui-fresh.sh` | 开发时清掉 Service Worker 与缓存后重新打开 App，避免看到旧文件。用法：scripts/ui-fresh.sh [路径，默认 app.html] | — |
| `scripts/ui-polish-shots.sh` | 界面精修用的全页面截图（浅/深 × 宽度 × 有数据/空账本）。 | — |
| `scripts/ui-shots.sh` | 用 Orca 浏览器按 390x844 逐页截图到指定目录。用法：scripts/ui-shots.sh <输出目录> [页面名...] | — |
| `scripts/ui-snap.sh` | 单张截图到指定文件。用法：scripts/ui-snap.sh <文件名.png> | — |
