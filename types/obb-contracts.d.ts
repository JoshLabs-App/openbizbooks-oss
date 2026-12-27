// 用途：零构建成本的三端接口与返回结构说明书（喂给 typescript-lsp 做字段补全与拼写校验，让 AI 免翻 Rust 源码即可直读字段名）。

export type Cents = number;

// --- AUTO-GENERATED UNIONS FROM crates/obb-core (npm run contracts:sync) ---
export type ObbRpcMethod = 'core.info' | 'taxpack.hotSwap' | 'keypad.evaluate' | 'entry.computeTax' | 'migrate.joshmoney' | 'taxpack.validateRegional' | 'golden.eval' | 'tax.salesTax' | 'mileage.calculate' | 'payroll.calculate' | 'fx.settlementPreview' | 'assets.depreciationSchedule' | 'evolve.learnIntent' | 'evolve.matchIntent' | 'evolve.listIntents' | 'evolve.deleteIntent' | 'evolve.recordFriction' | 'evolve.inspect' | 'evolve.applyAdaptation' | 'evolve.exportDigest' | 'wheel.readonlySql' | 'wheel.evalFormula' | 'wheel.proposeJournal' | 'wheel.save' | 'wheel.list' | 'wheel.run' | 'wheel.delete' | 'wheel.previewTable' | 'wheel.stageTable' | 'migrate.upgradeRecurring' | 'migrate.upgradeModules' | 'map.contactPins' | 'map.saveGeocode' | 'projects.report' | 'projects.tagTransaction' | 'cfo.cpaExport' | 'cfo.whatIf' | 'cfo.safeToSpend' | 'bank.previewCsvImport' | 'bank.stageCsvImport' | 'audit.dismiss' | 'audit.restore' | 'audit.listDismissed' | 'audit.updateProbePolicy' | 'audit.getProbePolicies' | 'period.checklist' | 'period.close' | 'period.reopen' | 'period.adjustEntry' | 'industry.catalog' | 'industry.preview' | 'industry.apply' | 'payroll.yearEndSummary' | 'persona.insights' | 'persona.upsertGoal' | 'persona.deleteGoal' | 'persona.merchantBaseline' | 'proposal.reopen' | 'merchant.listRules' | 'tools.list' | 'tools.call' | 'proposal.stage' | 'proposal.list' | 'book.get' | 'contact.list' | 'ledger.accountBalances' | 'ledger.inspectDuplicates' | 'merchant.matchRule' | 'module.list' | 'module.enabledTools' | 'moduleDoc.get' | 'moduleDoc.list' | 'probes.evaluate' | 'drive.plan' | 'drive.lookupFileId' | 'backup.scope' | 'db.bootstrap' | 'book.create' | 'book.update' | 'book.setAside' | 'book.delete' | 'backup.restoreBook' | 'ledger.postJournal' | 'ledger.amendStandaloneJournal' | 'ledger.voidJournal' | 'ledger.restoreTransactions' | 'ledger.mergeDuplicates' | 'ledger.dismissDuplicateGroup' | 'ledger.ensureCatalog' | 'ledger.upsertAccount' | 'ledger.verifyInvariants' | 'contact.upsert' | 'merchant.upsertRule' | 'merchant.deleteRule' | 'module.install' | 'module.setEnabled' | 'module.uninstall' | 'moduleDoc.upsert' | 'moduleDoc.deleteDraft' | 'moduleDoc.transitionStatus' | 'moduleDoc.markPaidExisting' | 'moduleDoc.recordPayment' | 'proposal.resolve' | 'sync.recordMutation' | 'sync.preparePush' | 'sync.markPushed' | 'sync.applyPull' | 'sync.exportSnapshot' | 'backup.bookSlice' | 'drive.recordFileId' | 'drive.attachTransaction' | 'capsule.validateAndDryRun';
export type ObbErrorCode = 'ISSUED_DOCUMENT_LOCKED' | 'UNBALANCED_JOURNAL_ENTRY' | 'MCP_CALLER_FORBIDDEN' | 'IDEMPOTENCY_KEY_REQUIRED' | 'IDEMPOTENCY_KEY_REUSED' | 'TAXPACK_INVALID' | 'TAXPACK_SIGNATURE_INVALID' | 'DIRECT_RPC_FORBIDDEN' | 'CAPSULE_INVALID' | 'CURRENCY_LOCKED' | 'INVOICE_MATCH_REQUIRED' | 'AMBIGUOUS_INVOICE_MATCH' | 'OVERPAYMENT' | 'INVALID_AMOUNT' | 'INVALID_INPUT' | 'BOOK_NOT_FOUND' | 'ACCOUNT_NOT_FOUND' | 'DOCUMENT_NOT_FOUND' | 'TRANSACTION_NOT_FOUND' | 'PROPOSAL_NOT_FOUND' | 'PROPOSAL_ALREADY_RESOLVED' | 'SANDBOX_SQL_FORBIDDEN' | 'WHEEL_EXPR_INVALID' | 'SQLITE_ERROR' | 'NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED' | 'CONTRACT_OVERBILLED' | 'UNKNOWN_SALES_TAX_REGION' | 'NO_CLOUD_BACKUP' | 'DRIVE_NOT_CONNECTED' | 'DRIVE_AUTH_EXPIRED' | 'SCOPE_DENIED';
export type ObbProbeId = 'pending_ai_proposals' | 'ca_gst_registration_threshold' | 'duplicate_expense_suspect' | 'missing_receipt_audit' | 'sales_tax_filing_due' | 'overdue_invoices' | 'mileage_no_recent_trips' | 'draft_payroll_runs' | 'upcoming_bills_and_reminders' | 'ungeocoded_client_addresses' | 'project_budget_overrun' | 'year_end_depreciation_reminder' | 'industry_auto_detected' | 'open_contracts' | 'overdue_progress_claims' | (string & {});
// --- END AUTO-GENERATED UNIONS ---

export interface CallerOrigin {
  type: 'in_app_owner' | 'external_mcp';
  actor_id?: string;
  client_id?: string;
}

export interface BookSummary {
  id: string;
  name: string;
  legalName?: string;
  country: string;
  region: string;
  currency: string;
  currencyLocked?: boolean;
  taxRegistered: boolean;
  taxRegistrationNumber?: string;
  taxMethod?: 'regular' | 'quick';
  taxReportingPeriod?: 'auto' | 'monthly' | 'quarterly' | 'annual';
  fiscalYearEndMonth?: number;
  defaultSalesTaxRate?: number;
  transactionCount?: number;
  createdAt?: string;
  profile?: {
    onboarded?: boolean;
    onboardedAt?: string;
    ownerName?: string;
    colleagueName?: string;
    industry?: string;
    moneyChannels?: string[];
  };
}

export interface ProbeAlert {
  probeId:
    | 'overdue_invoices'
    | 'pending_ai_proposals'
    | 'sales_tax_filing_due'
    | 'duplicate_expense_suspect'
    | 'ca_gst_registration_threshold'
    | 'mileage_no_recent_trips'
    | 'draft_payroll_runs'
    | string;
  severity: 'action_required' | 'warning' | 'info';
  title: string;
  summary: string;
  amountCents?: Cents;
  suggestedTool?: string;
  details?: Record<string, any>;
}

export interface SystemManifest {
  book: BookSummary;
  snapshot: {
    cashCents: Cents;
    receivableCents: Cents;
    payableCents: Cents;
    netSalesTaxPayableCents: Cents;
    pendingProposalsCount: number;
  };
  modules: {
    enabled: Array<{ id: string; name: string; version: string }>;
    installable: Array<{ id: string; name: string; summary: string; version: string }>;
  };
  tools: Array<{ name: string; tier: 0 | 1 | 2; origin: string; description: string; inputSchema?: Record<string, any> }>;
  alerts: ProbeAlert[];
}

export interface TaxAndCashflowStatus {
  book: BookSummary;
  cashflow: {
    cashCents: Cents;
    creditCardOwingCents: Cents;
    receivableCents: Cents;
    receivableOverdueCents: Cents;
    receivableDueNext30DaysCents: Cents;
    projectedCash30DaysCents: Cents;
    receivableAging: {
      notDueCents: Cents;
      overdue1To30Cents: Cents;
      overdue31To60Cents: Cents;
      overdue61PlusCents: Cents;
    };
  };
  salesTax: {
    periodStart: string;
    periodEnd: string;
    filingFrequency: 'monthly' | 'quarterly' | 'annual';
    filingFrequencyAssumed: boolean;
    filingDueDate: string;
    collectedCents: Cents;
    itcClaimableCents: Cents;
    netPayableCents: Cents;
  };
  profitAndLoss: {
    periodStart: string;
    periodEnd: string;
    fiscalYear?: number | null;
    taxBasis?: boolean;
    revenueCents: Cents;
    expenseCents: Cents;
    netCents: Cents;
    previous: { periodStart: string; periodEnd: string; revenueCents: Cents; expenseCents: Cents; netCents: Cents };
    changeBps: { revenue: number | null; expense: number | null; net: number | null };
    expenseDrivers?: Array<{ code: string; name: string; currentCents: Cents; previousCents: Cents; deltaCents: Cents }>;
  };
  cashSeries?: {
    history: Array<{ date: string; cashCents: Cents }>;
    forecast: Array<{ date: string; projectedCashCents: Cents }>;
    forecastLow?: { date: string; projectedCashCents: Cents } | null;
  };
}

export interface ProposalCardItem {
  proposalId: string;
  tier: 1 | 2;
  toolName: string;
  actionKind: 'post_journal' | 'upsert_module_doc' | 'transition_module_doc' | 'record_doc_payment' | 'toggle_module';
  title: string;
  actor: string;
  sourceRef: string;
  reasoning: string;
  confidence: number;
  colorRole: 'income_green' | 'expense_red' | 'tax_blue' | 'neutral';
  subtotalCents: Cents;
  taxCents: Cents;
  totalCents: Cents;
  createdAt: string;
  payload: Record<string, any>;
  ledgerDiff: Array<{ accountId: string; code: string; name: string; beforeCents: Cents; afterCents: Cents; deltaCents: Cents }>;
  /** 第四批（D-325）：待确认列表里也带这些，界面不用再翻 payload。 */
  book?: { id: string; name: string };
  warnings?: Array<{ code: string; message: string }>;
  externalSend?: boolean;
  summary?: string;
  /** 改一笔 { before, changes, kernelPreview }、批量改分类 { count, totalCents, toAccount, sample, txIds }、作废 / 恢复 { before, after } 等 */
  preview?: Record<string, any>;
  planTitle?: string;
  steps?: PlanStepView[];
  /** 导入银行流水卡 */
  importCount?: number;
  skippedDuplicates?: Array<{ row: number; date: string; amountCents: number; description: string; reason: string }>;
}

export interface PlanStepView { step: number; tool: string; label: string; args: Record<string, any> }

/** 回执里的撤销句柄：`call` 是现成的工具调用（仍会出一张确认卡）；取消待发送用 mark_delivery，不算账务撤销。 */
export interface UndoHandle {
  available: boolean;
  kind: string;
  transactionId?: string;
  via?: string | null;
  call?: { tool: string; args: Record<string, any> } | null;
  steps?: Array<{ step: number; tool: string; label?: string; undo: UndoHandle }>;
  note?: string;
}

/** 发送卡批准后的状态：queued 已批准待发送 / handed_off 已交给系统分享，待老板亲手点发送 / cancelled / failed；从不出现「已发出」。 */
export interface DeliveryStatus { deliveryId: string | null; status: 'queued' | 'handed_off' | 'cancelled' | 'failed'; statusText: string; externalSend?: boolean }

/** 内核错误（e.code / e.recoveryHint / e.suggestedTool）；计划卡失败时多一个 failedStep。 */
export interface ObbErrorDetail {
  code: string; message: string; recoveryHint?: string; suggestedTool?: string;
  failedStep?: { step: number; tool: string; label: string; code: string; reason: string };
}

export interface LedgerQueryResult {
  scope: 'transactions' | 'documents';
  count: number;
  totals: {
    incomeCents?: Cents;
    expenseCents?: Cents;
    netCents?: Cents;
    totalCents?: Cents;
    openCents?: Cents;
  };
  items: Array<Record<string, any>>;
  groups?: Array<{ key: string; label: string; incomeCents: Cents; expenseCents: Cents; netCents: Cents; count: number }>;
}

export interface ObbToolMap {
  get_system_manifest: { args: { as_of?: string; include_schemas?: boolean }; result: SystemManifest };
  get_tax_and_cashflow_status: { args: { as_of?: string; period?: 'month' | 'quarter' | 'year'; include_series?: boolean }; result: TaxAndCashflowStatus };
  list_pending_proposals: { args?: Record<string, never>; result: { count: number; proposals: ProposalCardItem[] } };
  query_ledger: { args: Record<string, any>; result: LedgerQueryResult };
  get_document_detail: { args: { id: string }; result: Record<string, any> };
  propose_expense: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  propose_income_or_payment: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  propose_invoice: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  propose_contract: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  convert_contract_to_invoice: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  propose_mileage_trip: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  propose_recurring_or_bill: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  propose_pay_bill: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  propose_employee: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  propose_pay_run: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  list_client_map_pins: { args: Record<string, any>; result: Record<string, any> };
  save_client_geocode: { args: Record<string, any>; result: Record<string, any> };
  propose_project: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  get_project_profitability: { args: Record<string, any>; result: Record<string, any> };
  calculate_asset_depreciation: { args: Record<string, any>; result: Record<string, any> };
  propose_fixed_asset: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  propose_progress_claim: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  query_progress_claims: { args?: { status?: string }; result: Record<string, any> };
  propose_document_transition: { args: { doc_id: string; action: string; idempotency_key?: string }; result: { proposalId?: string } };
  propose_module_toggle: { args: { module_id: string; operation: 'install' | 'enable' | 'disable' | 'uninstall'; idempotency_key?: string; reasoning?: string }; result: { proposalId?: string } };
  void_entry: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  restore_entry: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  amend_entry: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  bulk_recategorize: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  manage_contact: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  propose_plan: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; steps?: PlanStepView[]; planTitle?: string; summary?: string; needsConfirmation?: boolean } };
  create_reminder: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  close_period: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  merge_duplicates: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  attach_receipt: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  set_goal: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  deliver_document: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  create_cpa_link: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  export_cpa_pack: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  amend_document: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; preview?: any; summary?: string; needsConfirmation?: boolean } };
  import_bank_statement: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any; steps?: PlanStepView[]; importCount?: number; skippedDuplicates?: ProposalCardItem['skippedDuplicates']; summary?: string; needsConfirmation?: boolean; imported?: number } };
  list_deliveries: { args: Record<string, any>; result: { ok: boolean; count: number; deliveries: any[]; summary: string } };
  mark_delivery: { args: Record<string, any>; result: { ok: boolean; deliveryId: string; status: string; summary: string } };
  get_proposal_status: { args: Record<string, any>; result: { ok: boolean; found: boolean; state: string; status?: string; summary: string; proposalId?: string; toolName?: string; title?: string } };
  manage_book: { args: Record<string, any>; result: Record<string, any> };
  settle_customer_payment: { args: Record<string, any>; result: Record<string, any> };
  transfer_between_books: { args: Record<string, any>; result: Record<string, any> };
  undo_book_transfer: { args: Record<string, any>; result: Record<string, any> };
  list_reminders: { args: Record<string, any>; result: { ok: boolean; count: number; reminders: any[]; summary: string } };
  get_year_end_forms: { args: Record<string, any>; result: Record<string, any> };
  calculate_payroll: { args: Record<string, any>; result: Record<string, any> };
  prepare_tax_return: { args: Record<string, any>; result: Record<string, any> };
  run_what_if: { args: Record<string, any>; result: Record<string, any> };
  reconcile_bank: { args: Record<string, any>; result: Record<string, any> };
  export_ledger: { args: Record<string, any>; result: Record<string, any> };
  propose_loan: { args: Record<string, any>; result: Record<string, any> };
  get_loan_status: { args: Record<string, any>; result: Record<string, any> };
  propose_loan_payment: { args: Record<string, any>; result: Record<string, any> };
  propose_credit_note: { args: Record<string, any>; result: Record<string, any> };
  propose_fx_journal: { args: Record<string, any>; result: Record<string, any> };
  draft_collection_message: { args: Record<string, any>; result: Record<string, any> };
  cross_book_report: { args: Record<string, any>; result: Record<string, any> };
  get_period_checklist: { args: { period_end?: string }; result: { ok: boolean; summary: string; checklist: Record<string, any> } };
  manage_merchant_rule: { args: { merchant: string; expense_account: string; payment_account?: string }; result: { rule: any } };
  manage_probe_alert: {
    args: {
      probe_id?: string;
      operation?: 'mute' | 'ignore_existing' | 'snooze' | 'set_threshold' | 'restore' | 'restore_all' | 'undo';
      threshold_amount?: string | number;
      snooze_days?: number;
      through_date?: string;
      as_of?: string;
      dry_run?: boolean;
      reason?: string;
      source_ref?: string;
    };
    result: {
      bookId: string;
      probeId: string;
      probeLabelZh?: string;
      operation: string;
      summaryZh: string;
      canUndo: boolean;
      remainingAlertsCount?: number;
    };
  };
  manage_workspace_preference: {
    args: {
      setting:
        | 'default_payment_account'
        | 'tax_reporting_period'
        | 'tax_method'
        | 'tax_registered'
        | 'owner_name'
        | 'colleague_name'
        | 'reopen_rejected_proposal';
      value?: string | boolean;
      dry_run?: boolean;
      reason?: string;
      source_ref?: string;
    };
    result: {
      bookId: string;
      setting: string;
      appliedValue: any;
      summaryZh: string;
      canUndo?: boolean;
      proposal?: ProposalCardItem;
    };
  };
  run_wheel_sandbox: { args: { wheel_kind?: 'readonly_sql' | 'formula_sheet'; sql?: string; max_rows?: number; spec?: Record<string, any>; overrides?: Record<string, any> }; result: Record<string, any> };
  propose_custom_journal: { args: Record<string, any>; result: { proposalId?: string; card: ProposalCardItem; diff: any } };
  resolve_proposal: { args: { proposal_id: string; decision: 'approve' | 'reject'; override?: Record<string, any>; reason?: string }; result: any };
}
