//! 用途：11 个核心 AI/MCP 语义工具的名称、信任分级（Tier 0/1/2）与 JSON Schema 定义。
//! Core semantic tool contracts (11 core tools; `propose_invoice` is the "+1" injected by
//! `mod-invoicing`'s tools.json). Descriptions are written for LLM tool selection.

use serde_json::{json, Value};

fn idem() -> Value {
    json!({ "type": "string", "description": "Stable unique key for this user intent. Retrying with the same key never creates a duplicate." })
}
fn dry() -> Value {
    json!({ "type": "boolean", "default": false, "description": "Simulate only: returns kernel-computed amounts and the exact ledger diff; writes nothing." })
}
fn reasoning() -> Value {
    json!({ "type": "string", "description": "Why: account attribution, matched rule, evidence. Shown on the owner's confirmation card." })
}
fn source_ref() -> Value {
    json!({ "type": "string", "description": "Evidence: receipt drive_file_id, or a short quote of what the owner said." })
}
fn confidence() -> Value {
    json!({ "type": "number", "minimum": 0, "maximum": 1, "description": "Your confidence in the extraction (0-1)." })
}
fn amount(desc: &str) -> Value {
    json!({ "type": ["string", "number"], "description": format!("{desc} In major currency units as a decimal string, e.g. \"113.00\". Never pre-compute tax; the kernel does.") })
}
fn date(desc: &str) -> Value {
    json!({ "type": "string", "format": "date", "description": format!("{desc} YYYY-MM-DD; resolve relative dates first. Default today.") })
}

fn tool(name: &str, tier: i64, read_only: bool, description: &str, schema: Value) -> Value {
    json!({
        "name": name,
        "tier": tier,
        "origin": "core",
        "description": description,
        "inputSchema": schema,
        "annotations": {
            "readOnlyHint": read_only,
            "destructiveHint": false,
            "idempotentHint": true,
            "openWorldHint": false
        }
    })
}

pub fn core_tool_definitions() -> Vec<Value> {
    let mut v = base_tool_definitions();
    v.extend(correction_tool_definitions());
    v.extend(lifecycle_tool_definitions());
    v.extend(analysis_tool_definitions());
    v.extend(outbound_tool_definitions());
    v
}

fn base_tool_definitions() -> Vec<Value> {
    vec![
        tool(
            "get_system_manifest",
            0,
            true,
            "CALL FIRST. Returns the L0 context: book profile (country/region/currency/tax status), core cash/AR/tax snapshot, today's proactive CFO alerts (cfo_probes), enabled modules, installable modules, and the tools currently available. The tool list changes as modules are enabled.",
            json!({ "type": "object", "properties": {
                "as_of": date("Evaluate alerts as of this date."),
                "include_schemas": { "type": "boolean", "default": false, "description": "Include full input schemas of available tools." }
            }}),
        ),
        tool(
            "query_ledger",
            0,
            true,
            "Search and total the books. scope=transactions (posted journal entries) or documents (invoices, mileage claims and other module documents). Filter by date range, text (merchant/customer/memo), status, account code, module. Every item carries allowed_actions and locked_reason.",
            json!({ "type": "object", "properties": {
                "scope": { "type": "string", "enum": ["transactions", "documents"], "default": "transactions" },
                "date_from": date("Inclusive start."),
                "date_to": date("Inclusive end."),
                "text": { "type": "string", "description": "Case-insensitive match on memo / merchant / customer / document number." },
                "status": { "type": "string", "description": "transactions: posted|void. documents: draft|issued|sent|partial|paid|void|archived." },
                "entry_kind": { "type": "string", "description": "transactions only: expense|income|journal|mileage|..." },
                "account": { "type": "string", "description": "transactions only: account code, e.g. 8810." },
                "module_id": { "type": "string", "description": "documents only, e.g. mod-invoicing." },
                "doc_type": { "type": "string", "description": "documents only, e.g. invoice, mileage_claim." },
                "open_only": { "type": "boolean", "default": false, "description": "documents only: unpaid balance > 0." },
                "group_by": { "type": "string", "enum": ["month", "category", "counterparty"], "description": "transactions only: return income/expense totals (net of sales tax) per month, per account, or per customer/vendor instead of rows. Use for charts and 'where did the money go' questions." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 }
            }}),
        ),
        tool(
            "get_document_detail",
            0,
            true,
            "Full detail (L2 evidence) of one transaction, module document or proposal by id: journal lines with account codes, document payload and state, provenance, and the receipt's Google Drive drive_file_id.",
            json!({ "type": "object", "required": ["id"], "properties": {
                "id": { "type": "string", "description": "Transaction id, document id or proposal id." }
            }}),
        ),
        tool(
            "get_tax_and_cashflow_status",
            0,
            true,
            "Sales tax collected vs input tax credits and net payable for a period (default: current calendar quarter), mileage year-to-date (if mod-mileage is on), cash/credit-card/receivable/payable balances, receivables due in the next 30 days, a deterministic 30-day cash projection, the sales-tax filing due date, and profit & loss vs the previous period.",
            json!({ "type": "object", "properties": {
                "period": { "type": "string", "enum": ["month", "quarter", "year"], "default": "quarter", "description": "Profit & loss period to date (tax-return basis: non-operating items excluded, deductible/meals applied), compared with the same elapsed days of the previous period. A CA corporation's year is its fiscal year." },
                "year": { "type": "integer", "description": "Tax year for period=year (default: the just-closed fiscal year inside its filing window, else the current one)." },
                "include_series": { "type": "boolean", "default": false, "description": "Add cashSeries: weekly bank balance for the past 13 weeks and a 13-week projection with its low point." },
                "period_start": date("Tax period start."),
                "period_end": date("Tax period end."),
                "as_of": date("Cash-flow reference date.")
            }}),
        ),
        tool(
            "propose_expense",
            1,
            false,
            "Record a purchase/expense (receipt photo, spoken note). Matches merchant_rules for the account when expense_account is omitted; the kernel computes sales tax / ITC split. Stages a pending proposal card for the owner; supports dry_run.",
            json!({ "type": "object", "required": ["idempotency_key", "amount"], "properties": {
                "idempotency_key": idem(), "dry_run": dry(),
                "amount": amount("Amount paid."),
                "amount_is_gross": { "type": "boolean", "default": true, "description": "true if amount includes sales tax (receipt total)." },
                "date": date("Purchase date."),
                "merchant": { "type": "string" },
                "memo": { "type": "string" },
                "expense_account": { "type": "string", "description": "Account code; omit to use the merchant rule or 9270 Other Expenses." },
                "payment_account": { "type": "string", "description": "1000 bank (default), 1010 cash, or 2000 credit card." },
                "tax_rate": { "type": "number", "description": "Override tax rate as fraction (e.g. 0, 0.05, 0.12, 0.13, 0.14975, 0.15). Default: book's regional rate." },
                "tax_amount": amount("Optional exact sales tax amount printed on receipt (for mixed-rate or tip receipts)."),
                "book_kind": { "type": "string", "enum": ["operating", "asset", "loan", "equity"], "default": "operating" },
                "book": { "type": "string", "description": "Optional: record this expense in ANOTHER book (name or id; the owner in the app only, never an external token). Stages a card in the current book that says which book it writes to; nothing is written before the owner confirms. Omit for the current book." },
                "contact_id": { "type": "string" },
                "cost_invoice_id": { "type": "string", "description": "Optional invoice id to link this expense as an invoice cost." },
                "contract_id": { "type": "string", "description": "Optional contract id to link this expense as a contract cost." },
                "drive_file_id": { "type": "string", "description": "Google Drive file id of the receipt image." },
                "project_id": { "type": "string", "description": "Optional project id or PRJ-number (when mod-projects is enabled) to attribute this expense to a job/project." },
                "reasoning": reasoning(), "source_ref": source_ref(), "confidence": confidence()
            }}),
        ),
        tool(
            "propose_income_or_payment",
            1,
            false,
            "Record money received. If it settles an open invoice (pass invoice_id, or the kernel finds a unique open invoice of this customer with exactly this open balance) it stages a payment-settlement proposal (Tier 2 for >= 1,000.00); otherwise stages new income. Refuses to guess when several invoices could match.",
            json!({ "type": "object", "required": ["idempotency_key"], "properties": {
                "idempotency_key": idem(), "dry_run": dry(),
                "amount": amount("Amount received. Required unless 'fraction' is given."),
                "fraction": { "type": "string", "description": "Instead of amount: a share of ONE invoice's open balance ('1/2', '50%', 0.5, 'half'), e.g. 'Smith paid half of INV-2031'. Needs invoice_id (number like INV-2031 works). The kernel computes the amount from the open balance and the card states it; never compute it yourself. Do not pass amount together with fraction." },
                "date": date("Date received."),
                "customer": { "type": "string" },
                "invoice_id": { "type": "string", "description": "Invoice being paid (enables partial payments)." },
                "treat_as_new_income": { "type": "boolean", "default": false, "description": "Skip invoice matching even if the customer has open invoices." },
                "amount_is_gross": { "type": "boolean", "default": true },
                "memo": { "type": "string" },
                "revenue_account": { "type": "string", "description": "Default 4000." },
                "deposit_account": { "type": "string", "description": "Default 1000." },
                "tax_rate": { "type": "number" },
                "tax_amount": amount("Optional exact sales tax amount collected."),
                "book_kind": { "type": "string", "enum": ["operating", "asset", "loan", "equity"], "default": "operating" },
                "contact_id": { "type": "string" },
                "contract_id": { "type": "string" },
                "drive_file_id": { "type": "string" },
                "project_id": { "type": "string", "description": "Optional project id or PRJ-number (when mod-projects is enabled) to attribute this income to a job/project." },
                "reasoning": reasoning(), "source_ref": source_ref(), "confidence": confidence()
            }}),
        ),
        tool(
            "propose_document_transition",
            2,
            false,
            "Tier 2: propose a state change of a module document: issue, send, void, revert_to_draft or archive (e.g. issue an invoice, unlock a locked invoice for editing). Only actions in the document's allowed_actions are accepted. The owner must confirm in-app.",
            json!({ "type": "object", "required": ["idempotency_key", "doc_id", "action"], "properties": {
                "idempotency_key": idem(), "dry_run": dry(),
                "doc_id": { "type": "string" },
                "action": { "type": "string", "enum": ["issue", "send", "void", "revert_to_draft", "archive"] },
                "reasoning": reasoning(), "source_ref": source_ref()
            }}),
        ),
        tool(
            "manage_merchant_rule",
            1,
            false,
            "Remember how a merchant should be categorised (merchant_rules memory). Preference only; never touches the ledger. Called by an external AI it only stages a confirmation card (status=pending): nothing applies until the owner approves it in-app.",
            json!({ "type": "object", "required": ["merchant", "expense_account"], "properties": {
                "merchant": { "type": "string" },
                "expense_account": { "type": "string", "description": "Account code, e.g. 8811." },
                "payment_account": { "type": "string" },
                "default_tax_code": { "type": "string" }
            }}),
        ),
        tool(
            "manage_probe_alert",
            1,
            false,
            "External AI calls stage a confirmation card (owner approves in-app); owner calls apply at once. Mute, snooze, ignore existing legacy items, change threshold, restore, or undo proactive reminder cards (e.g. missing_receipt_audit, duplicate_expense_suspect, mileage_no_recent_trips). Syncs across devices; never alters ledger balances.",
            json!({ "type": "object", "properties": {
                "probe_id": { "type": "string", "description": "Probe id (missing_receipt_audit, duplicate_expense_suspect, mileage_no_recent_trips, overdue_invoices, sales_tax_filing_due, ca_gst_registration_threshold, draft_payroll_runs) or 'auto' for the top active alert." },
                "operation": { "type": "string", "enum": ["mute", "ignore_existing", "snooze", "set_threshold", "restore", "restore_all", "undo"], "default": "mute" },
                "threshold_amount": amount("New minimum threshold for missing_receipt_audit (e.g. '500.00')."),
                "snooze_days": { "type": "integer", "minimum": 1, "maximum": 365 },
                "through_date": date("Ignore items on or before this date (for ignore_existing)."),
                "as_of": date("Reference date."),
                "dry_run": dry(), "reason": reasoning(), "source_ref": source_ref()
            }}),
        ),
        tool(
            "manage_workspace_preference",
            1,
            false,
            "External AI calls stage a confirmation card (owner approves in-app); owner calls apply at once. Update book/workspace settings via natural language: default_payment_account (1000 bank / 2000 credit_card / 1010 cash), tax_reporting_period (monthly/quarterly/annual/auto), tax_method (regular/quick), tax_registered (bool), owner_name, colleague_name, or reopen_rejected_proposal ('last' or proposal_id). Never alters posted ledger balances.",
            json!({ "type": "object", "required": ["setting"], "properties": {
                "setting": { "type": "string", "enum": ["default_payment_account", "tax_reporting_period", "tax_method", "tax_registered", "owner_name", "colleague_name", "reopen_rejected_proposal"] },
                "value": { "type": ["string", "boolean"], "description": "Target setting value (e.g. '2000', 'monthly', 'quick', true, 'Josh', 'last')." },
                "dry_run": dry(), "reason": reasoning(), "source_ref": source_ref()
            }}),
        ),
        tool(
            "propose_module_toggle",
            1,
            false,
            "Propose installing, enabling, disabling or uninstalling a JoshBox capsule (e.g. when the owner mentions driving 80 km, propose installing mod-mileage). Disabling/uninstalling never alters posted history. The owner confirms in-app.",
            json!({ "type": "object", "required": ["idempotency_key", "module_id", "operation"], "properties": {
                "idempotency_key": idem(), "dry_run": dry(),
                "module_id": { "type": "string", "description": "See installable modules in get_system_manifest." },
                "operation": { "type": "string", "enum": ["install", "enable", "disable", "uninstall"] },
                "reasoning": reasoning(), "source_ref": source_ref()
            }}),
        ),
        tool(
            "list_pending_proposals",
            0,
            true,
            "List proposal cards waiting for the owner's decision, with kernel-computed amounts, colour roles and ledger diffs.",
            json!({ "type": "object", "properties": {} }),
        ),
        tool(
            "run_wheel_sandbox",
            0,
            true,
            "Self-solving deterministic sandbox when pre-built read/calculator tools do not cover an in-scope question: run a read-only SELECT/WITH SQL query (wheel_kind='readonly_sql', use :book_id) or evaluate an integer-cent/basis-point formula calculator sheet (wheel_kind='formula_sheet'). Zero ledger writes.",
            json!({ "type": "object", "properties": {
                "wheel_kind": { "type": "string", "enum": ["readonly_sql", "formula_sheet"] },
                "sql": { "type": "string", "description": "Single SELECT/WITH query scoped by WHERE book_id = :book_id." },
                "max_rows": { "type": "integer", "minimum": 1, "maximum": 200, "default": 100 },
                "spec": { "type": "object", "description": "Declarative formula_sheet spec {title, inputs, bindings, rows, journalTemplate}." },
                "overrides": { "type": "object", "description": "Optional live parameter overrides for formula_sheet." }
            }}),
        ),
        tool(
            "propose_custom_journal",
            1,
            false,
            "Stage any balanced multi-line double-entry accounting event not covered by propose_expense/propose_income_or_payment (owner draw/capital, multi-project % split, home-office allocation, prepaid amortization, security deposit, or reversing adjustment). Enforces sum(debit)==sum(credit) in a dry_run savepoint; requires owner confirmation.",
            json!({ "type": "object", "required": ["idempotency_key", "lines"], "properties": {
                "idempotency_key": idem(), "dry_run": dry(),
                "title": { "type": "string" },
                "memo": { "type": "string" },
                "date": date("Posting date."),
                "color_role": { "type": "string", "enum": ["income_green", "expense_red", "tax_blue", "neutral"], "default": "neutral" },
                "lines": {
                    "type": "array",
                    "minItems": 2,
                    "items": {
                        "type": "object",
                        "required": ["account"],
                        "properties": {
                            "account": { "type": "string", "description": "Account code or name (e.g. '3000', '1000', '8810')." },
                            "debit": amount("Debit amount (major units)."),
                            "credit": amount("Credit amount (major units)."),
                            "debit_cents": { "type": "integer", "minimum": 0 },
                            "credit_cents": { "type": "integer", "minimum": 0 },
                            "memo": { "type": "string" }
                        }
                    }
                },
                "reasoning": reasoning(), "source_ref": source_ref()
            }}),
        ),
        tool(
            "resolve_proposal",
            2,
            false,
            "IN-APP OWNER ONLY. Approve (optionally with an edited payload) or reject a pending proposal; approval commits it through the kernel into the ledger and OpLog. External MCP callers are always refused.",
            json!({ "type": "object", "required": ["proposal_id", "decision"], "properties": {
                "proposal_id": { "type": "string" },
                "decision": { "type": "string", "enum": ["approve", "reject"] },
                "override": { "type": "object", "description": "Fields to override on approval, e.g. {\"amountCents\": 12000}." },
                "reason": { "type": "string" }
            }}),
        ),
    ]
}

// ---- 改账类意图工具（D-316）：作废 / 恢复 / 改一笔 / 批量改分类 / 联系人 / 关账清单 ----
fn reason_note() -> Value {
    json!({ "type": "string", "description": "Why the owner wants this change (shown on the confirmation card)." })
}
fn tx_id() -> Value {
    json!({ "type": "string", "description": "Transaction id from query_ledger (scope=transactions)." })
}

fn correction_tool_definitions() -> Vec<Value> {
    vec![
        tool("void_entry", 1, false,
            "Void (cancel) one posted standalone entry the owner says is wrong or duplicated. Stages a confirmation card; the ledger changes only after the owner approves in-app, and a voided entry can be brought back with restore_entry. Entries that belong to an invoice/bill/pay run cannot be voided here: change the document instead (propose_document_transition). Closed periods are rejected.",
            json!({ "type": "object", "required": ["idempotency_key", "tx_id"], "properties": { "idempotency_key": idem(), "tx_id": tx_id(), "reason": reason_note(), "dry_run": dry() } })),
        tool("restore_entry", 1, false,
            "Bring a voided standalone entry back to posted (undo of void_entry). Stages a confirmation card; closed periods are rejected.",
            json!({ "type": "object", "required": ["idempotency_key", "tx_id"], "properties": { "idempotency_key": idem(), "tx_id": tx_id(), "reason": reason_note(), "dry_run": dry() } })),
        tool("amend_entry", 1, false,
            "Correct one posted standalone expense/income entry: amount (major units; the kernel recomputes tax and balances), date, memo, category (expense_account / revenue_account), payment_account, entry_kind. The real change is rehearsed in a rolled-back sandbox first, so locked periods, unknown accounts and bad amounts fail now; the card shows before/after. Prefer this over void + re-enter.",
            json!({ "type": "object", "required": ["idempotency_key", "tx_id"], "properties": {
                "idempotency_key": idem(), "tx_id": tx_id(), "reason": reason_note(), "dry_run": dry(),
                "amount": { "type": ["string", "number"], "description": "New total in major units, e.g. \"113.00\"." },
                "amount_is_gross": { "type": "boolean", "description": "true when the new amount already includes sales tax." },
                "date": { "type": "string", "format": "date" },
                "memo": { "type": "string" },
                "expense_account": { "type": "string", "description": "New expense account code, e.g. 8810." },
                "revenue_account": { "type": "string", "description": "New revenue account code (income entries)." },
                "payment_account": { "type": "string", "description": "Account the money moved through (bank / credit card)." },
                "entry_kind": { "type": "string", "enum": ["expense", "income"] },
                "tax_rate": { "type": "number", "description": "Sales-tax rate as a fraction, e.g. 0.13." }
            } })),
        tool("bulk_recategorize", 1, false,
            "Move many posted standalone entries to another category in one confirmation (e.g. every 'Uber' charge to the travel account). filter needs text (merchant/memo) and/or from_account and/or date_from. At most 100 entries; the card lists the exact transaction ids so approval never changes more than the preview. Always call with dry_run=true first and show the owner the count and sample.",
            json!({ "type": "object", "required": ["idempotency_key", "filter", "to_account"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "filter": { "type": "object", "properties": {
                    "text": { "type": "string", "description": "Case-insensitive match on memo / merchant." },
                    "from_account": { "type": "string", "description": "Only entries currently in this account code." },
                    "date_from": { "type": "string", "format": "date" }, "date_to": { "type": "string", "format": "date" }
                } },
                "to_account": { "type": "string", "description": "Target account code (expense for expenses, revenue for income entries)." }
            } })),
        tool("manage_contact", 1, false,
            "Create or update a customer / vendor / contractor contact (same name = update, never a duplicate). Stages a confirmation card.",
            json!({ "type": "object", "required": ["idempotency_key", "name"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "name": { "type": "string" }, "id": { "type": "string", "description": "Existing contact id to update (optional)." },
                "role": { "type": "string", "enum": ["customer", "vendor", "contractor", "employee", "contact"] },
                "email": { "type": "string" }, "phone": { "type": "string" }, "address": { "type": "string" }, "region": { "type": "string" }, "tax_id": { "type": "string" }
            } })),
        tool("propose_plan", 1, false,
            "Do several things in ONE confirmation (e.g. record a customer, invoice them, mark it sent, then read cash). steps are ordered {tool, args}; a later step can reference an earlier result with a whole-string ref such as \"$1.documentId\" (fields: entityId, documentId, transactionId, proposalId). The whole plan is rehearsed in a rolled-back sandbox before the card exists, so a bad step is reported now with its number and nothing is staged; on approval the steps run in order and are all-or-nothing. 2 to 8 steps; read tools may be included (their result comes back in the receipt). Do not use for one action.",
            json!({ "type": "object", "required": ["idempotency_key", "steps"], "properties": {
                "idempotency_key": idem(), "title": { "type": "string", "description": "Short name for the plan." }, "reason": reason_note(), "dry_run": dry(),
                "steps": { "type": "array", "minItems": 2, "maxItems": 8, "items": { "type": "object", "required": ["tool"], "properties": {
                    "tool": { "type": "string", "description": "Any tool except resolve_proposal / propose_plan / run_wheel_sandbox / mark_delivery / deliver_document / create_cpa_link / export_cpa_pack." },
                    "args": { "type": "object", "description": "That tool's arguments; idempotency_key is added for you." }
                } } }
            } })),
        tool("get_period_checklist", 0, true,
            "Month-end close checklist through period_end (default: last day of last month): pending cards, unbalanced books, uncategorized or duplicate entries, with which checks are hard gates. Read-only; closing a period itself is done by the owner in-app.",
            json!({ "type": "object", "properties": { "period_end": { "type": "string", "format": "date" } } })),
    ]
}


fn lifecycle_tool_definitions() -> Vec<Value> {
    let date_p = |d: &str| json!({ "type": "string", "format": "date", "description": d });
    vec![
        tool("create_reminder", 1, false,
            "Remind the owner about something on a date (e.g. chase Smith's invoice next Friday). action=create (default) needs title and due_date; action=done|dismiss with reminder_id closes one. Stages a confirmation card; list them with list_reminders. Due reminders show up in get_system_manifest.suggestedActions.",
            json!({ "type": "object", "required": ["idempotency_key"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "action": { "type": "string", "enum": ["create", "done", "dismiss"], "default": "create" },
                "title": { "type": "string" }, "due_date": date_p("Absolute date; resolve \"next Friday\" first."),
                "note": { "type": "string" }, "related_ref": { "type": "string", "description": "Optional document / transaction id the reminder is about." },
                "reminder_id": { "type": "string", "description": "For done / dismiss." }
            } })),
        tool("list_reminders", 0, true,
            "List the owner's reminders (default: open ones), soonest first, with an overdue flag.",
            json!({ "type": "object", "properties": { "status": { "type": "string", "enum": ["open", "done", "dismissed", "all"], "default": "open" }, "due_on_or_before": date_p("Only reminders due by this date.") } })),
        tool("manage_book", 1, false,
            "Books (separate sets of accounts, e.g. a second company). action=list (default, read-only) shows the books; action=switch (book_id or name) returns switchTo so the app can change the active book, it changes no data; action=create stages a confirmation card for a new empty book (defaults copied from the current book). Writing into another book is done after switching: repeat the next call against that book.",
            json!({ "type": "object", "properties": {
                "idempotency_key": idem(), "dry_run": dry(),
                "action": { "type": "string", "enum": ["list", "switch", "create"], "default": "list" },
                "book_id": { "type": "string" }, "name": { "type": "string" }, "country": { "type": "string" }, "region": { "type": "string" }, "currency": { "type": "string" }, "tax_registered": { "type": "boolean" }
            } })),
        tool("settle_customer_payment", 1, false,
            "A customer paid an amount that may cover several invoices: the kernel settles that customer's open invoices OLDEST FIRST and puts any remainder into customer prepayments (a liability, account 2150). The card lists, invoice by invoice, how much is settled and how much goes to prepayment; the kernel does the allocation (never compute it yourself). Rehearsed first (dry_run), then the owner confirms (Tier 2 from 1,000.00). Use propose_income_or_payment instead when ONE named invoice is being paid.",
            json!({ "type": "object", "required": ["idempotency_key", "customer", "amount"], "properties": {
                "idempotency_key": idem(), "dry_run": dry(), "reasoning": reasoning(), "source_ref": source_ref(),
                "customer": { "type": "string", "description": "Customer name as on the invoices." },
                "amount": amount("Total amount the customer paid."),
                "date": date("Date received."),
                "deposit_account": { "type": "string", "description": "Default 1000." },
                "memo": { "type": "string" }
            } })),
        tool("transfer_between_books", 1, false,
            "Move money between two of the owner's books (e.g. personal <-> company). The owner in the app only; external AI tokens cannot see or call it. It is booked as a SHAREHOLDER CURRENT ACCOUNT in both books (owner_advance = the owner lends own money to the company; company_loan = the company lends money to the owner), never as an expense. The current book pays out, to_book receives. Stages a confirmation card showing both sides' entries (Tier 2 from 1,000.00 = one more confirmation); both books keep an entry; undo_book_transfer reverses both. Ask the owner which kind if unclear.",
            json!({ "type": "object", "required": ["idempotency_key", "to_book", "kind"], "properties": {
                "idempotency_key": idem(), "dry_run": dry(), "reasoning": reasoning(), "source_ref": source_ref(),
                "to_book": { "type": "string", "description": "Name or id of the receiving book (manage_book action=list). 'the other book' works when the owner has exactly two books." },
                "from_book": { "type": "string", "description": "Optional: the paying book the owner named. Must be the CURRENT book; otherwise the call fails and asks to switch first." },
                "kind": { "type": "string", "enum": ["owner_advance", "company_loan"], "description": "owner_advance: owner's own money to the company (current book = personal). company_loan: company's money to the owner (current book = company)." },
                "amount": amount("Amount to move. Required unless source_tx_id is given."),
                "source_tx_id": { "type": "string", "description": "Optional: take amount and date from this existing entry of the current book (the entry itself is not changed); 'last' = the most recent entry ('this one')." },
                "date": date("Transfer date."),
                "memo": { "type": "string" },
                "payment_account": { "type": "string", "description": "Paying account in the current book (default 1000)." },
                "to_payment_account": { "type": "string", "description": "Receiving account in to_book (default 1000)." }
            } })),
        tool("undo_book_transfer", 1, false,
            "Undo a completed transfer_between_books: voids the entry in both books together (owner in the app only; stages a confirmation card). Use the transfer_key from the original receipt.",
            json!({ "type": "object", "required": ["idempotency_key", "transfer_key"], "properties": {
                "idempotency_key": idem(), "dry_run": dry(), "reasoning": reasoning(), "source_ref": source_ref(),
                "transfer_key": { "type": "string" }
            } })),
        tool("close_period", 1, false,
            "Close (lock) the books through lock_date, a finished period end (e.g. 2026-11-30): no entry on or before it can be added or changed afterwards. Rehearsed first: pending cards dated inside the period or an unbalanced trial balance block it (hard gates; clear them first), other checklist warnings need force=true. Stages a confirmation card; the owner reopens a period in-app with a reason.",
            json!({ "type": "object", "required": ["idempotency_key", "lock_date"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "lock_date": date_p("Last day of the period to close; must be in the past."),
                "force": { "type": "boolean", "default": false, "description": "Close despite non-blocking checklist warnings." }
            } })),
        tool("merge_duplicates", 1, false,
            "Duplicate entries. Call with no ids to list suspected duplicate groups (same date, amount and memo). To merge, pass keep_tx_id and duplicate_tx_ids (same date and amount as the one kept): stages a confirmation card that voids the extras. Entries tied to invoices cannot be merged this way.",
            json!({ "type": "object", "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "keep_tx_id": { "type": "string" }, "duplicate_tx_ids": { "type": "array", "items": { "type": "string" }, "maxItems": 20 }
            } })),
        tool("attach_receipt", 1, false,
            "Link a stored receipt (drive_file_id from the app's receipt storage) to an existing entry, e.g. yesterday's Home Depot purchase. Stages a confirmation card; shows the previous receipt if one is replaced.",
            json!({ "type": "object", "required": ["idempotency_key", "tx_id", "drive_file_id"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "tx_id": { "type": "string" }, "drive_file_id": { "type": "string" }
            } })),
        tool("set_goal", 1, false,
            "Set an owner goal the colleague keeps watching: annual_profit, monthly_revenue or monthly_expense_cap, with a target amount in dollars. Stages a confirmation card.",
            json!({ "type": "object", "required": ["idempotency_key", "target_amount"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "kind": { "type": "string", "enum": ["annual_profit", "monthly_revenue", "monthly_expense_cap"], "default": "annual_profit" },
                "target_amount": { "type": ["string", "number"], "description": "Dollars, e.g. \"100000\"." }, "title": { "type": "string" }
            } })),
    ]
}


fn analysis_tool_definitions() -> Vec<Value> {
    let d = |t: &str| json!({ "type": "string", "format": "date", "description": t });
    vec![
        tool("get_proposal_status", 0, true,
            "Execution receipt for a write you submitted: look up the card by the idempotency_key you sent (or proposal_id) and learn whether it is waiting for the owner, approved (done), rejected, expired or failed. found=false means it has not reached the owner's device yet (still queued in the cloud, or never submitted). Never resend with a new key; ask again later.",
            json!({ "type": "object", "properties": { "idempotency_key": { "type": "string" }, "proposal_id": { "type": "string" } } })),
        tool("get_year_end_forms", 0, true,
            "Year-end payroll form totals (T4 for Canada, W-2 for US) per employee from the year's issued pay runs: gross, pension/insurance contributions, income tax withheld, net pay. Default year: last year in Jan-Mar, else this year. Read-only; does not file or send anything.",
            json!({ "type": "object", "properties": { "year": { "type": "integer" } } })),
        tool("calculate_payroll", 0, true,
            "Pay calculation preview for employees (same inputs as propose_pay_run: employee_ids / items, pay_date, optional gross overrides): returns the kernel's statutory deductions and net pay without creating a pay run. Use before telling the owner what someone takes home.",
            json!({ "type": "object", "properties": { "pay_date": d("Pay date."), "employee_ids": { "type": "array", "items": { "type": "string" } }, "items": { "type": "array", "items": { "type": "object" } } } })),
        tool("prepare_tax_return", 0, true,
            "Sales-tax (GST/HST or state sales tax) return worksheet for the filing period from the ledger: revenue, tax collected, input tax credits, net owing, due date. Defaults to the book's current filing period; pass period_start / period_end for another. Read-only; filing is done by the owner or accountant.",
            json!({ "type": "object", "properties": { "period_start": d("Period start."), "period_end": d("Period end."), "as_of": d("Reference date.") } })),
        tool("run_what_if", 0, true,
            "What-if on the owner's numbers without writing anything: kind=purchase (buy something for amount), revenue (extra sales) or hire (extra payroll cost). Returns cash and year-to-date profit before/after plus the sales-tax credit; does not estimate income tax, it says why.",
            json!({ "type": "object", "required": ["amount"], "properties": { "kind": { "type": "string", "enum": ["purchase", "revenue", "hire"], "default": "purchase" }, "amount": { "type": ["string", "number"], "description": "Dollars." } } })),
        tool("reconcile_bank", 0, true,
            "Compare the ledger bank balance (account 1000) with the bank statement. Pass statement_balance (and as_of) for the difference; pass lines [{date, amount (deposit +, payment -), description}] to match each against recorded entries (same amount within 3 days) and open invoices. Returns matched and unmatched with the tool to record each unmatched line. Read-only.",
            json!({ "type": "object", "properties": { "statement_balance": { "type": ["string", "number"] }, "as_of": d("Statement date."), "lines": { "type": "array", "maxItems": 200, "items": { "type": "object", "properties": { "date": { "type": "string" }, "amount": { "type": ["string", "number"] }, "description": { "type": "string" } } } } } })),
        tool("export_ledger", 0, true,
            "Ledger export for a date range. Default: entry CSV (date, id, kind, status, memo, total, tax), at most 2000 rows. format=journal_csv|journal_json: full journal lines incl. void entries and provenance, account code/name, debit/credit per line, up to 100000 lines (truncated flag if more). Read-only text; emailing or sharing it is a separate confirmed step (export_cpa_pack).",
            json!({ "type": "object", "properties": { "date_from": d("From."), "date_to": d("To."), "format": { "type": "string", "enum": ["csv", "journal_csv", "journal_json"], "default": "csv" } } })),
        tool("propose_loan", 1, false,
            "Create a loan ledger record with kernel amortization schedule (principal, annual rate, term months, optional monthly payment). Stages a confirmation card; record the borrowing itself separately as income book_kind=loan if not yet booked.",
            json!({ "type": "object", "required": ["idempotency_key", "name", "principal", "term_months"], "properties": { "idempotency_key": idem(), "dry_run": dry(), "name": { "type": "string" }, "lender": { "type": "string" }, "principal": amount("Principal."), "annual_rate_percent": { "type": "number" }, "annual_rate_bps": { "type": "integer" }, "term_months": { "type": "integer" }, "monthly_payment": amount("Optional; kernel computes if omitted."), "start_date": date("Start."), "reasoning": reasoning(), "source_ref": source_ref() } })),
        tool("get_loan_status", 0, true,
            "Loan ledger status: balance after posted principal payments, next payment principal/interest split, full schedule. Read-only.",
            json!({ "type": "object", "properties": { "loan_id": { "type": "string" } } })),
        tool("propose_loan_payment", 1, false,
            "Stage a loan payment card split by kernel into principal (Dr 2400) and interest (Dr 8710), credit bank. Amount defaults to the scheduled monthly payment.",
            json!({ "type": "object", "required": ["idempotency_key", "loan_id"], "properties": { "idempotency_key": idem(), "dry_run": dry(), "loan_id": { "type": "string" }, "amount": amount("Payment amount; default scheduled."), "date": date("Payment date."), "payment_account": { "type": "string" }, "reasoning": reasoning(), "source_ref": source_ref() } })),
        tool("propose_credit_note", 1, false,
            "Stage a credit note against an issued invoice: reverses revenue and sales tax proportionally, credits AR (or bank if refund_to_bank). Approval reduces the invoice open balance. Amount is gross (tax included).",
            json!({ "type": "object", "required": ["idempotency_key", "invoice_id", "amount"], "properties": { "idempotency_key": idem(), "dry_run": dry(), "invoice_id": { "type": "string" }, "amount": amount("Gross credit amount."), "tax_amount": amount("Optional explicit tax portion."), "date": date("Credit date."), "memo": { "type": "string" }, "refund_to_bank": { "type": "boolean" }, "reasoning": reasoning(), "source_ref": source_ref() } })),
        tool("propose_fx_journal", 1, false,
            "Stage a foreign-currency journal: lines in foreign cents converted by kernel at fx_rate (home per 1 foreign), rounding diff (<= $1) to FX gain/loss, original lines kept in provenance.",
            json!({ "type": "object", "required": ["idempotency_key", "currency", "fx_rate", "lines"], "properties": { "idempotency_key": idem(), "dry_run": dry(), "currency": { "type": "string" }, "fx_rate": { "type": "number" }, "date": date("Posting date."), "memo": { "type": "string" }, "lines": { "type": "array", "minItems": 2, "items": { "type": "object", "required": ["account"], "properties": { "account": { "type": "string" }, "debit_cents": { "type": "integer" }, "credit_cents": { "type": "integer" } } } }, "reasoning": reasoning(), "source_ref": source_ref() } })),
        tool("draft_collection_message", 0, true,
            "Draft a payment-reminder message (Chinese and English) for overdue unpaid invoices, optionally for one customer. Numbers come from the ledger. A draft only; nothing is sent (sending is deliver_document, owner confirms).",
            json!({ "type": "object", "properties": { "customer": { "type": "string", "description": "Customer name (partial match)." } } })),
        tool("cross_book_report", 0, true,
            "Revenue, expense and profit side by side for every book in this ledger file for a date range (default year to date). Different currencies are not added together. An external AI connection is bound to one book, so it sees only that one.",
            json!({ "type": "object", "properties": { "date_from": d("From."), "date_to": d("To.") } })),
    ]
}

/// Module tool handlers implemented by the kernel. A capsule's tools.json can only expose
/// a tool whose `handler` is listed here (declarative capsules never ship executable code).
pub const MODULE_TOOL_HANDLERS: &[(&str, &str)] = &[
    ("propose_invoice", "invoicing.propose_invoice"),
    ("propose_contract", "contracts.propose_contract"),
    ("convert_contract_to_invoice", "contracts.convert_to_invoice"),
    ("propose_mileage_trip", "mileage.propose_trip"),
    ("propose_recurring_or_bill", "recurring.propose_recurring_or_bill"),
    ("propose_pay_bill", "recurring.propose_pay_bill"),
    ("propose_employee", "payroll.propose_employee"),
    ("propose_pay_run", "payroll.propose_pay_run"),
    ("list_client_map_pins", "clients_map.list_pins"),
    ("save_client_geocode", "clients_map.save_geocode"),
    ("propose_project", "projects.propose_project"),
    ("get_project_profitability", "projects.get_profitability"),
    ("calculate_asset_depreciation", "assets.calculate_depreciation"),
    ("propose_fixed_asset", "assets.propose_fixed_asset"),
];

pub fn module_handler_known(name: &str, handler: &str) -> bool {
    if !name.trim().is_empty() && crate::capsule_vm::is_declarative_handler(handler) {
        return true;
    }
    MODULE_TOOL_HANDLERS
        .iter()
        .any(|(n, h)| *n == name && *h == handler)
}


fn outbound_tool_definitions() -> Vec<Value> {
    vec![
        tool("deliver_document", 2, false,
            "Send an issued invoice/document to the customer by email. ALWAYS stages a confirmation card showing who it goes to; nothing is sent before the owner approves, and there is no auto-confirm path. After approval it is queued for delivery (see list_deliveries). Drafts and voided documents are refused; issue the document first.",
            json!({ "type": "object", "required": ["idempotency_key", "doc_id"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "doc_id": { "type": "string" }, "to_email": { "type": "string", "description": "Defaults to the customer's email on the document / contact." }, "message": { "type": "string", "description": "Optional cover note, max 1000 chars." }
            } })),
        tool("create_cpa_link", 2, false,
            "Create a read-only link so the owner's accountant can view the books (1-90 days). ALWAYS stages a confirmation card; the link is created and (optionally) emailed only after the owner approves. Never gives edit access.",
            json!({ "type": "object", "required": ["idempotency_key"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "accountant_name": { "type": "string" }, "email": { "type": "string" }, "expires_days": { "type": "integer", "minimum": 1, "maximum": 90, "default": 30 }
            } })),
        tool("export_cpa_pack", 2, false,
            "Prepare the year's accountant pack (entries, statements, invoice list) and optionally email it. ALWAYS stages a confirmation card; nothing leaves the device before the owner approves. Default year: last year in Jan-Mar, else this year.",
            json!({ "type": "object", "required": ["idempotency_key"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "year": { "type": "integer" }, "to_email": { "type": "string" }
            } })),
        tool("list_deliveries", 0, true,
            "List what the owner approved to send (invoice emails, accountant links/packs) and where each stands: queued (approved, waiting for the owner to hand it to the phone's share sheet / email draft), handed_off (given to the system; the owner still has to tap send himself), sent (cloud email accepted by the provider after the owner confirmed in-app), cancelled, failed. NEVER claim something was sent unless status is sent.",
            json!({ "type": "object", "properties": { "status": { "type": "string", "enum": ["queued", "sent", "failed", "cancelled", "all"], "default": "all" } } })),
        tool("mark_delivery", 1, false,
            "Owner-only (in-app): record what happened to an approved send: handed_off (given to the system share sheet / email draft), sent (only with method=email_cloud and provider evidence in note), cancelled, failed, or queued (retry). Not available to external AI.",
            json!({ "type": "object", "required": ["delivery_id", "status"], "properties": {
                "delivery_id": { "type": "string" }, "status": { "type": "string", "enum": ["handed_off", "sent", "cancelled", "failed", "queued"] },
                "method": { "type": "string", "description": "share | mailto | download | email_cloud" }, "note": { "type": "string" }
            } })),
        tool("amend_document", 1, false,
            "Change an invoice that is already issued or sent (wrong price, quantity, customer, terms or notes) in ONE confirmation card: it is taken back to draft, edited, and re-issued (and re-marked sent if it was sent), all-or-nothing. Pass the full corrected lines if you change them. Invoices with payments recorded are refused. A draft invoice is edited directly.",
            json!({ "type": "object", "required": ["idempotency_key", "doc_id"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "doc_id": { "type": "string" }, "customer": { "type": "string" }, "terms_days": { "type": "integer" }, "notes": { "type": "string" },
                "lines": { "type": "array", "items": { "type": "object", "properties": { "description": { "type": "string" }, "quantity": { "type": "number" }, "unit_price": { "type": ["string", "number"] }, "tax_rate": { "type": "number" } } }, "description": "The complete corrected line list (replaces the old one)." }
            } })),
        tool("import_bank_statement", 1, false,
            "Import many bank-statement lines at once (up to 100) as ONE confirmation card: payments become expenses, deposits become income or settle an open invoice of exactly that amount. Lines whose date and amount already exist in the books are skipped and reported. Parse the statement into rows first (deposit amount positive, payment negative).",
            json!({ "type": "object", "required": ["idempotency_key", "rows"], "properties": {
                "idempotency_key": idem(), "reason": reason_note(), "dry_run": dry(),
                "rows": { "type": "array", "maxItems": 100, "items": { "type": "object", "required": ["date", "amount"], "properties": { "date": { "type": "string", "format": "date" }, "description": { "type": "string" }, "amount": { "type": ["string", "number"], "description": "Positive = money in, negative = money out." } } } }
            } })),
    ]
}
