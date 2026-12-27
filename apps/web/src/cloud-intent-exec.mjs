// 用途：云端意图结果的通用落地——云端按完整工具目录选出的任意工具（改账、关账、提醒、发送、多步计划、各类只读查询）都在这里走同一条路：
// 写类一律由内核生成待确认卡（老板点确认才生效），只读类直接给结果摘要；云端反问/拒绝的话原样显示，不再悄悄退回求解器乱猜。
import { appendChatExchange } from './chat-history.mjs';
import { wb, OWNER, uid, rpc, act, persist, switchTab } from './wb-state.mjs';

// 这几个工具在 ai-chat 里有专门的界面路径（探针/偏好面板、问答卡片），不走通用落地
export const SPECIAL_INTENT_TOOLS = new Set(['manage_probe_alert', 'manage_workspace_preference', 'query_ledger', 'get_tax_and_cashflow_status']);

// P0-6：老板专用工具永不走云端意图落地——确认/拒绝卡片只能由老板在界面上点，
// 云端 AI 就算返回 resolve_proposal 也不能借本机 owner 身份执行。
export const OWNER_ONLY_INTENT_TOOLS = new Set(['resolve_proposal', 'mark_delivery']);

export function isGenericIntentTool(name) {
  return !!name && !SPECIAL_INTENT_TOOLS.has(name) && !OWNER_ONLY_INTENT_TOOLS.has(name)
    && (!name.startsWith('propose_') || name === 'propose_plan');
}

const ASK_FOR = {
  tx_id: '是哪一笔？告诉我日期、金额或商家，我去账里找。',
  doc_id: '是哪张单据？告诉我单号（比如 INV-001）。',
  drive_file_id: '请先在小票页拍一张或选一张小票，再告诉我附到哪一笔。',
  invoice_id: '是哪张发票？告诉我单号（比如 INV-2031），我按它的剩余金额算。',
  to_book: '挪到哪一本账本？告诉我账本名字。',
  kind: '是老板自己的钱垫给公司，还是公司的钱借给老板？说一下方向，我记成股东往来。',
  transfer_key: '要撤销哪一次挪账？告诉我是哪一笔，我去找。',
  rows: '请先导入银行流水文件（CSV），我再逐条核对。',
  purpose: '这趟是去做什么的（比如见客户、送货）？说一句，我再记。',
  gross_pay: '每期工资（税前）是多少？告诉我数字，我再建档。',
  title: '这条要叫什么？说个名字就行。',
};

const defaultEnv = () => ({
  bookId: wb.book,
  say: (userText, aiText, extra = {}) => { appendChatExchange({ bookId: wb.book, userText, aiText, kind: 'system_reply', ...extra }); },
  refresh: () => { wb.onRenderAll?.(); switchTab('colleague'); },
  callTool: (name, args) => {
    wb.ensureToolCapsuleReady?.(name);
    return rpc('tools.call', { bookId: wb.book, name, arguments: args, callerOrigin: OWNER, capsules: wb.capsules, now: new Date().toISOString(), deviceId: 'web' });
  },
  act, persist, uid,
});

/** 云端没选工具、而是反问或拒绝：把话原样放进对话，不再去问求解器。 */
export function showCloudQuestion(raw, intent, env = defaultEnv()) {
  const q = String(intent?.question || '').trim();
  if (!q) return false;
  env.say(raw, q);
  env.refresh();
  return true;
}

/** 云端认出了做什么、但还缺必填项：先反问老板，问清之前不调用任何写入工具。返回 true 表示已反问。 */
export function askMissingFirst(intent, raw, env = defaultEnv()) {
  const missing = intent?.missing || [];
  if (!missing.length) return false;
  env.say(raw, ASK_FOR[missing[0]] || `还差一点信息：${missing.join('、')}。补充一下我再办。`);
  env.refresh();
  return true;
}

function summaryOf(res) {
  if (!res || typeof res !== 'object') return String(res ?? '');
  if (res.summary) return String(res.summary);
  if (res.message) return String(res.message);
  try { return JSON.stringify(res).slice(0, 600); } catch { return ''; }
}

/** 通用落地：写类 -> 待确认卡（老板点确认才生效）；只读 -> 摘要。返回 true 表示已处理。 */
export function runGenericIntent(intent, raw, env = defaultEnv()) {
  if (askMissingFirst(intent, raw, env)) return true;
  return !!env.act(() => {
    const res = env.callTool(intent.tool, { idempotency_key: env.uid(), source_ref: raw, reasoning: `按你的输入「${raw}」生成`, ...(intent.args || {}) });
    const staged = !!res?.proposalId;
    env.say(raw, staged ? `已为你生成待确认卡片，核对无误点「确认」才会生效 ✓${intent.note ? `\n${intent.note}` : ''}` : summaryOf(res), staged ? { kind: 'proposal_staged', proposalId: res.proposalId } : {});
    env.persist();
    env.refresh();
    return true;
  }, '好了，已处理。');
}
