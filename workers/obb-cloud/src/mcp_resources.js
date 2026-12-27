// 用途：MCP resources/prompts（P1-2 后半）：账本概览/科目表/税期日历只读资源 + 常用任务提示词。
// 资源内容由内核工具现算（不算钱、不编造），带新鲜度戳；只读 scope 即可。

export const MCP_RESOURCES = [
  { uri: "obb://book/overview", name: "Book overview", description: "Book profile, balances snapshot and freshness (kernel-computed).", mimeType: "application/json" },
  { uri: "obb://book/chart-of-accounts", name: "Chart of accounts", description: "Accounts in use with income/expense totals by category (kernel-computed).", mimeType: "application/json" },
  { uri: "obb://book/tax-calendar", name: "Tax calendar", description: "Sales-tax and payroll filing status/deadlines from the kernel.", mimeType: "application/json" },
];

export const MCP_PROMPTS = [
  { name: "month_end_check", description: "Month-end check: unreconciled lines, open invoices, tax set-aside.", arguments: [{ name: "month", description: "YYYY-MM (optional)", required: false }] },
  { name: "tax_prep", description: "Prepare a tax filing worksheet and list what is missing.", arguments: [{ name: "period", description: "e.g. 2026-Q4 (optional)", required: false }] },
  { name: "record_receipt", description: "Record a receipt photo/PDF via file intake, never by transcribing amounts.", arguments: [] },
];

const PROMPT_TEXT = {
  month_end_check: (a) => `Run a month-end check${a.month ? ` for ${a.month}` : ""} on this OpenBizBooks book: 1) read obb://book/overview and state the data freshness (backup_at/pending_ops) first; 2) list unreconciled bank lines and open/overdue invoices with kernel figures verbatim; 3) check the sales-tax set-aside for the period; 4) propose (never post directly) any missing entries as confirmation cards and report proposalIds. Do not compute money yourself.`,
  tax_prep: (a) => `Prepare tax filing${a.period ? ` for ${a.period}` : ""}: read obb://book/tax-calendar, call the kernel tax tools, present the worksheet lines verbatim with the data-as-of time, and list exactly which receipts/records are still missing. Nothing is filed or paid by OpenBizBooks — say so.`,
  record_receipt: () => "The owner will provide a receipt photo, PDF or bank CSV. Send it with upload_file (base64) or request_file_upload + PUT — do not transcribe amounts yourself; the scan plus kernel compute the confirmation card. Then report the file_id/state and check get_file_status / get_proposal_status. Queued is not posted until the owner confirms.",
};

export function promptMessages(name, args = {}) {
  const make = PROMPT_TEXT[name];
  if (!make) return null;
  return [{ role: "user", content: { type: "text", text: make(args || {}) } }];
}

/** 用内核读工具现算资源内容；kernel 为已加载的外部身份内核。 */
export function readResource(kernel, bookId, uri, base) {
  const call = (name, args = {}) => kernel.call("tools.call", { ...base, name, arguments: args });
  switch (uri) {
    case "obb://book/overview":
      return { uri, mimeType: "application/json", text: JSON.stringify(call("get_system_manifest")) };
    case "obb://book/chart-of-accounts":
      return { uri, mimeType: "application/json", text: JSON.stringify(call("query_ledger", { scope: "transactions", group_by: "category" })) };
    case "obb://book/tax-calendar":
      return { uri, mimeType: "application/json", text: JSON.stringify(call("get_tax_and_cashflow_status", {})) };
    default:
      return null;
  }
}

/** resources/read + prompts/get 的协议处理（cloud.js 只留一行分发，守 800 行边界）。 */
export async function handleResourcePrompt(m, ctx, helpers) {
  const { rpcOk, rpcErr, kernelFor, freshnessFor, mcpCaller, bookLocalDate, NO_BACKUP } = helpers;
  const id = m.id, params = m.params || {};
  if (m.method === "prompts/get") {
    const messages = promptMessages(params.name, params.arguments || {});
    if (!messages) return rpcErr(id, -32602, `prompt not found: ${params.name}`, { code: "PROMPT_NOT_FOUND" });
    return rpcOk(id, { description: MCP_PROMPTS.find((x) => x.name === params.name)?.description || "", messages });
  }
  if (!(ctx.session.scopes || []).includes("read")) return rpcErr(id, -32003, "INSUFFICIENT_SCOPE: resources need the read scope", { code: "INSUFFICIENT_SCOPE" });
  const k = await kernelFor(ctx);
  if (!k) return rpcErr(id, -32001, `${NO_BACKUP.code}: ${NO_BACKUP.message}`, { ...NO_BACKUP, bookId: ctx.bookId });
  const base = { bookId: ctx.bookId, callerOrigin: mcpCaller(ctx), capsules: ctx.env.OBB_CAPSULES || [], now: new Date().toISOString(), deviceId: "cloud", localDate: bookLocalDate(k, ctx.bookId) };
  try {
    const content = readResource(k, ctx.bookId, params.uri, base);
    if (!content) return rpcErr(id, -32002, `resource not found: ${params.uri}`, { code: "RESOURCE_NOT_FOUND" });
    return rpcOk(id, { contents: [content], _freshness: await freshnessFor(ctx) });
  } catch (e) { return rpcErr(id, -32603, e.message || "resource read failed", { code: e.code || "KERNEL_ERROR" }); }
}
