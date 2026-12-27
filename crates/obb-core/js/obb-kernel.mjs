// 用途：WASM 确定性微内核跨端加载器（网页工作台、Cloudflare Worker 与 Node 测试共用）及三端统一 RPC/工具/错误码契约。

const enc = new TextEncoder();
const dec = new TextDecoder();

// --- AUTO-GENERATED FROM crates/obb-core (npm run contracts:sync) ---
/** 三端共用的内核 RPC 方法名（Rust rpc.rs/rpc_handlers.rs ↔ Web ↔ Cloud Worker）。 */
export const OBB_RPC = Object.freeze({
  CORE_INFO: 'core.info',
  TAXPACK_HOT_SWAP: 'taxpack.hotSwap',
  KEYPAD_EVALUATE: 'keypad.evaluate',
  ENTRY_COMPUTE_TAX: 'entry.computeTax',
  MIGRATE_JOSHMONEY: 'migrate.joshmoney',
  TAXPACK_VALIDATE_REGIONAL: 'taxpack.validateRegional',
  GOLDEN_EVAL: 'golden.eval',
  TAX_SALES_TAX: 'tax.salesTax',
  MILEAGE_CALCULATE: 'mileage.calculate',
  PAYROLL_CALCULATE: 'payroll.calculate',
  FX_SETTLEMENT_PREVIEW: 'fx.settlementPreview',
  ASSETS_DEPRECIATION_SCHEDULE: 'assets.depreciationSchedule',
  EVOLVE_LEARN_INTENT: 'evolve.learnIntent',
  EVOLVE_MATCH_INTENT: 'evolve.matchIntent',
  EVOLVE_LIST_INTENTS: 'evolve.listIntents',
  EVOLVE_DELETE_INTENT: 'evolve.deleteIntent',
  EVOLVE_RECORD_FRICTION: 'evolve.recordFriction',
  EVOLVE_INSPECT: 'evolve.inspect',
  EVOLVE_APPLY_ADAPTATION: 'evolve.applyAdaptation',
  EVOLVE_EXPORT_DIGEST: 'evolve.exportDigest',
  WHEEL_READONLY_SQL: 'wheel.readonlySql',
  WHEEL_EVAL_FORMULA: 'wheel.evalFormula',
  WHEEL_PROPOSE_JOURNAL: 'wheel.proposeJournal',
  WHEEL_SAVE: 'wheel.save',
  WHEEL_LIST: 'wheel.list',
  WHEEL_RUN: 'wheel.run',
  WHEEL_DELETE: 'wheel.delete',
  WHEEL_PREVIEW_TABLE: 'wheel.previewTable',
  WHEEL_STAGE_TABLE: 'wheel.stageTable',
  MIGRATE_UPGRADE_RECURRING: 'migrate.upgradeRecurring',
  MIGRATE_UPGRADE_MODULES: 'migrate.upgradeModules',
  MAP_CONTACT_PINS: 'map.contactPins',
  MAP_SAVE_GEOCODE: 'map.saveGeocode',
  PROJECTS_REPORT: 'projects.report',
  PROJECTS_TAG_TRANSACTION: 'projects.tagTransaction',
  CFO_CPA_EXPORT: 'cfo.cpaExport',
  CFO_WHAT_IF: 'cfo.whatIf',
  CFO_SAFE_TO_SPEND: 'cfo.safeToSpend',
  BANK_PREVIEW_CSV_IMPORT: 'bank.previewCsvImport',
  BANK_STAGE_CSV_IMPORT: 'bank.stageCsvImport',
  AUDIT_DISMISS: 'audit.dismiss',
  AUDIT_RESTORE: 'audit.restore',
  AUDIT_LIST_DISMISSED: 'audit.listDismissed',
  AUDIT_UPDATE_PROBE_POLICY: 'audit.updateProbePolicy',
  AUDIT_GET_PROBE_POLICIES: 'audit.getProbePolicies',
  PERIOD_CHECKLIST: 'period.checklist',
  PERIOD_CLOSE: 'period.close',
  PERIOD_REOPEN: 'period.reopen',
  PERIOD_ADJUST_ENTRY: 'period.adjustEntry',
  INDUSTRY_CATALOG: 'industry.catalog',
  INDUSTRY_PREVIEW: 'industry.preview',
  INDUSTRY_APPLY: 'industry.apply',
  PAYROLL_YEAR_END_SUMMARY: 'payroll.yearEndSummary',
  PERSONA_INSIGHTS: 'persona.insights',
  PERSONA_UPSERT_GOAL: 'persona.upsertGoal',
  PERSONA_DELETE_GOAL: 'persona.deleteGoal',
  PERSONA_MERCHANT_BASELINE: 'persona.merchantBaseline',
  PROPOSAL_REOPEN: 'proposal.reopen',
  MERCHANT_LIST_RULES: 'merchant.listRules',
  TOOLS_LIST: 'tools.list',
  TOOLS_CALL: 'tools.call',
  PROPOSAL_STAGE: 'proposal.stage',
  PROPOSAL_LIST: 'proposal.list',
  BOOK_GET: 'book.get',
  CONTACT_LIST: 'contact.list',
  LEDGER_ACCOUNT_BALANCES: 'ledger.accountBalances',
  LEDGER_INSPECT_DUPLICATES: 'ledger.inspectDuplicates',
  MERCHANT_MATCH_RULE: 'merchant.matchRule',
  MODULE_LIST: 'module.list',
  MODULE_ENABLED_TOOLS: 'module.enabledTools',
  MODULE_DOC_GET: 'moduleDoc.get',
  MODULE_DOC_LIST: 'moduleDoc.list',
  PROBES_EVALUATE: 'probes.evaluate',
  DRIVE_PLAN: 'drive.plan',
  DRIVE_LOOKUP_FILE_ID: 'drive.lookupFileId',
  BACKUP_SCOPE: 'backup.scope',
  DB_BOOTSTRAP: 'db.bootstrap',
  BOOK_CREATE: 'book.create',
  BOOK_UPDATE: 'book.update',
  BOOK_SET_ASIDE: 'book.setAside',
  BOOK_DELETE: 'book.delete',
  BACKUP_RESTORE_BOOK: 'backup.restoreBook',
  LEDGER_POST_JOURNAL: 'ledger.postJournal',
  LEDGER_AMEND_STANDALONE_JOURNAL: 'ledger.amendStandaloneJournal',
  LEDGER_VOID_JOURNAL: 'ledger.voidJournal',
  LEDGER_RESTORE_TRANSACTIONS: 'ledger.restoreTransactions',
  LEDGER_MERGE_DUPLICATES: 'ledger.mergeDuplicates',
  LEDGER_DISMISS_DUPLICATE_GROUP: 'ledger.dismissDuplicateGroup',
  LEDGER_ENSURE_CATALOG: 'ledger.ensureCatalog',
  LEDGER_UPSERT_ACCOUNT: 'ledger.upsertAccount',
  LEDGER_VERIFY_INVARIANTS: 'ledger.verifyInvariants',
  CONTACT_UPSERT: 'contact.upsert',
  MERCHANT_UPSERT_RULE: 'merchant.upsertRule',
  MERCHANT_DELETE_RULE: 'merchant.deleteRule',
  MODULE_INSTALL: 'module.install',
  MODULE_SET_ENABLED: 'module.setEnabled',
  MODULE_UNINSTALL: 'module.uninstall',
  MODULE_DOC_UPSERT: 'moduleDoc.upsert',
  MODULE_DOC_DELETE_DRAFT: 'moduleDoc.deleteDraft',
  MODULE_DOC_TRANSITION_STATUS: 'moduleDoc.transitionStatus',
  MODULE_DOC_MARK_PAID_EXISTING: 'moduleDoc.markPaidExisting',
  MODULE_DOC_RECORD_PAYMENT: 'moduleDoc.recordPayment',
  PROPOSAL_RESOLVE: 'proposal.resolve',
  SYNC_RECORD_MUTATION: 'sync.recordMutation',
  SYNC_PREPARE_PUSH: 'sync.preparePush',
  SYNC_MARK_PUSHED: 'sync.markPushed',
  SYNC_APPLY_PULL: 'sync.applyPull',
  SYNC_EXPORT_SNAPSHOT: 'sync.exportSnapshot',
  BACKUP_BOOK_SLICE: 'backup.bookSlice',
  DRIVE_RECORD_FILE_ID: 'drive.recordFileId',
  DRIVE_ATTACH_TRANSACTION: 'drive.attachTransaction',
  CAPSULE_VALIDATE_AND_DRY_RUN: 'capsule.validateAndDryRun',
});

// 三端共用的语义工具分组（Rust tools/defs.rs + modules/<id>/tools.json ↔ Web ↔ Cloud Worker）。
export const OBB_TOOLS = Object.freeze({
  READ: Object.freeze(['get_system_manifest', 'query_ledger', 'get_document_detail', 'get_tax_and_cashflow_status', 'list_pending_proposals', 'run_wheel_sandbox', 'get_period_checklist', 'list_reminders', 'get_proposal_status', 'get_year_end_forms', 'calculate_payroll', 'prepare_tax_return', 'run_what_if', 'reconcile_bank', 'export_ledger', 'get_loan_status', 'draft_collection_message', 'cross_book_report', 'list_deliveries', 'calculate_asset_depreciation', 'list_client_map_pins', 'query_progress_claims', 'get_project_profitability']),
  QUEUE: Object.freeze(['propose_expense', 'propose_income_or_payment', 'propose_document_transition', 'manage_merchant_rule', 'manage_probe_alert', 'manage_workspace_preference', 'propose_module_toggle', 'propose_custom_journal', 'void_entry', 'restore_entry', 'amend_entry', 'bulk_recategorize', 'manage_contact', 'propose_plan', 'create_reminder', 'manage_book', 'settle_customer_payment', 'transfer_between_books', 'undo_book_transfer', 'close_period', 'merge_duplicates', 'attach_receipt', 'set_goal', 'propose_loan', 'propose_loan_payment', 'propose_credit_note', 'propose_fx_journal', 'deliver_document', 'create_cpa_link', 'export_cpa_pack', 'amend_document', 'import_bank_statement', 'propose_fixed_asset', 'save_client_geocode', 'propose_contract', 'convert_contract_to_invoice', 'propose_progress_claim', 'propose_invoice', 'propose_mileage_trip', 'propose_employee', 'propose_pay_run', 'propose_project', 'propose_recurring_or_bill', 'propose_pay_bill']),
  OWNER_ONLY: Object.freeze(['resolve_proposal', 'mark_delivery']),
});

/** 三端共用的结构化错误码（Rust errors.rs ↔ Web 提示 ↔ Cloud Worker）。 */
export const OBB_ERRORS = Object.freeze({
  ISSUED_DOCUMENT_LOCKED: 'ISSUED_DOCUMENT_LOCKED',
  UNBALANCED_JOURNAL_ENTRY: 'UNBALANCED_JOURNAL_ENTRY',
  MCP_CALLER_FORBIDDEN: 'MCP_CALLER_FORBIDDEN',
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  TAXPACK_INVALID: 'TAXPACK_INVALID',
  TAXPACK_SIGNATURE_INVALID: 'TAXPACK_SIGNATURE_INVALID',
  DIRECT_RPC_FORBIDDEN: 'DIRECT_RPC_FORBIDDEN',
  CAPSULE_INVALID: 'CAPSULE_INVALID',
  CURRENCY_LOCKED: 'CURRENCY_LOCKED',
  INVOICE_MATCH_REQUIRED: 'INVOICE_MATCH_REQUIRED',
  AMBIGUOUS_INVOICE_MATCH: 'AMBIGUOUS_INVOICE_MATCH',
  OVERPAYMENT: 'OVERPAYMENT',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  INVALID_INPUT: 'INVALID_INPUT',
  BOOK_NOT_FOUND: 'BOOK_NOT_FOUND',
  ACCOUNT_NOT_FOUND: 'ACCOUNT_NOT_FOUND',
  DOCUMENT_NOT_FOUND: 'DOCUMENT_NOT_FOUND',
  TRANSACTION_NOT_FOUND: 'TRANSACTION_NOT_FOUND',
  PROPOSAL_NOT_FOUND: 'PROPOSAL_NOT_FOUND',
  PROPOSAL_ALREADY_RESOLVED: 'PROPOSAL_ALREADY_RESOLVED',
  SANDBOX_SQL_FORBIDDEN: 'SANDBOX_SQL_FORBIDDEN',
  WHEEL_EXPR_INVALID: 'WHEEL_EXPR_INVALID',
  SQLITE_ERROR: 'SQLITE_ERROR',
  NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED: 'NON_OFFICIAL_TAXPACK_PAYROLL_BLOCKED',
  CONTRACT_OVERBILLED: 'CONTRACT_OVERBILLED',
  UNKNOWN_SALES_TAX_REGION: 'UNKNOWN_SALES_TAX_REGION',
  NO_CLOUD_BACKUP: 'NO_CLOUD_BACKUP',
  DRIVE_NOT_CONNECTED: 'DRIVE_NOT_CONNECTED',
  DRIVE_AUTH_EXPIRED: 'DRIVE_AUTH_EXPIRED',
  SCOPE_DENIED: 'SCOPE_DENIED',
});
// --- END AUTO-GENERATED ---

export class ObbKernel {
  /**
   * P0-6 宿主身份绑定：`identity` 是宿主注入的 callerOrigin，参数自报不能升级。
   * - 老板本机宿主（Web 工作台）传 owner（缺省）：参数可降级标注外部来源
   *   （本机替外部 AI 出卡），缺省注入 owner，直写 RPC 照常。
   * - 外部宿主（Worker 的 MCP / CPA / 校验内核）必须传 external_mcp：
   *   内核绑定为天花板，参数自报 owner 一律降回外部，直写 RPC 被内核拒绝。
   */
  static async load(source, { dbPath = 'obb.sqlite', identity = { type: 'in_app_owner', actor_id: 'local-host' } } = {}) {
    let instance;
    if (source instanceof WebAssembly.Module) {
      instance = await WebAssembly.instantiate(source, {});
    } else {
      ({ instance } = await WebAssembly.instantiate(source, {}));
    }
    const kernel = new ObbKernel(instance.exports, dbPath, identity);
    kernel.#bindHostIdentity();
    return kernel;
  }

  constructor(exports, dbPath, identity = { type: 'in_app_owner', actor_id: 'local-host' }) {
    this.x = exports;
    this.dbPath = dbPath;
    this.identity = identity;
  }

  /** 单调收紧宿主身份（owner → external_mcp）：云端物化读先以 owner 应用老板
   *  自己已同步的 OpLog，随后收紧为外部天花板再对外服务。只允许收紧，永不放宽。 */
  tightenIdentity(identity) {
    if (this.identity?.type === 'external_mcp') return; // 已是天花板
    if (identity?.type !== 'external_mcp') throw new Error('tightenIdentity only allows tightening to external_mcp');
    this.identity = identity;
    this.#bindHostIdentity();
  }

  #bindHostIdentity() {
    if (typeof this.x.obb_wasm_set_host_identity !== 'function') return;
    const bytes = enc.encode(JSON.stringify(this.identity));
    const ptr = this.#put(bytes);
    this.x.obb_wasm_set_host_identity(ptr, bytes.length);
    this.x.obb_wasm_dealloc(ptr, bytes.length);
  }

  /** callerOrigin 由宿主注入：外部宿主强制外部身份（保留参数如实标注的
   *  client_id），owner 宿主缺省注入 owner、允许参数降级标注外部来源。 */
  #withCallerOrigin(params) {
    const claimed = params?.callerOrigin;
    if (this.identity?.type === 'external_mcp') {
      const clientId = claimed?.type === 'external_mcp' && claimed.client_id
        ? claimed.client_id
        : this.identity.client_id;
      return { ...params, callerOrigin: { type: 'external_mcp', client_id: clientId } };
    }
    return claimed ? params : { ...params, callerOrigin: this.identity };
  }

  #put(bytes) {
    const ptr = this.x.obb_wasm_alloc(bytes.length);
    new Uint8Array(this.x.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  #take(ptr, len) {
    const out = new Uint8Array(this.x.memory.buffer, ptr, len).slice();
    this.x.obb_wasm_dealloc(ptr, len);
    return out;
  }

  #lenSlot() {
    return this.x.obb_wasm_alloc(8);
  }

  #readLen(slot) {
    const len = new DataView(this.x.memory.buffer).getUint32(slot, true);
    this.x.obb_wasm_dealloc(slot, 8);
    return len;
  }

  #syncClock() {
    this.x.obb_wasm_set_clock_ms(BigInt(Date.now()));
  }

  /** Raw RPC: returns `{ ok, data }` or `{ ok:false, error, errorDetail }`. */
  invoke(method, params = {}) {
    this.#syncClock();
    const db = enc.encode(this.dbPath);
    const req = enc.encode(JSON.stringify({ method, params: this.#withCallerOrigin(params) }));
    const dbPtr = this.#put(db);
    const reqPtr = this.#put(req);
    const slot = this.#lenSlot();
    const outPtr = this.x.obb_wasm_invoke(dbPtr, db.length, reqPtr, req.length, slot);
    const outLen = this.#readLen(slot);
    this.x.obb_wasm_dealloc(dbPtr, db.length);
    this.x.obb_wasm_dealloc(reqPtr, req.length);
    return JSON.parse(dec.decode(this.#take(outPtr, outLen)));
  }

  /** RPC that throws a structured error (code / recoveryHint / suggestedTool) on failure. */
  call(method, params = {}) {
    const r = this.invoke(method, params);
    if (!r.ok) {
      const e = new Error(r.error);
      Object.assign(e, r.errorDetail || {});
      throw e;
    }
    return r.data;
  }

  exportDb() {
    this.#syncClock();
    const db = enc.encode(this.dbPath);
    const dbPtr = this.#put(db);
    const slot = this.#lenSlot();
    const ptr = this.x.obb_wasm_export_db(dbPtr, db.length, slot);
    const len = this.#readLen(slot);
    this.x.obb_wasm_dealloc(dbPtr, db.length);
    if (len === 0) throw new Error('export failed');
    return this.#take(ptr, len);
  }

  importDb(bytes) {
    const db = enc.encode(this.dbPath);
    const dbPtr = this.#put(db);
    const dataPtr = this.#put(bytes);
    const rc = this.x.obb_wasm_import_db(dbPtr, db.length, dataPtr, bytes.length);
    this.x.obb_wasm_dealloc(dbPtr, db.length);
    this.x.obb_wasm_dealloc(dataPtr, bytes.length);
    if (rc !== 0) throw new Error('import failed: not a valid OpenBizBooks database');
  }
}
