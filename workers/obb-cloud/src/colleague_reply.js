// 用途：AI 财务同事回复规则（D-34，先亮依据再请拍板）与 /v1/ai/colleague 处理（中英双语）。
// 从 cloud.js 拆出（单文件 800 行边界门禁）；redact/bumpUsage 由 cloud.js 注入，避免循环依赖。

import { aiRateLimitedBody, resolveReplyLang } from "./reply_lang.js";
import { extractAiText } from "./ai_provider.js";

/**
 * Canonical AI Financial Colleague reasoning & reply rules (D-34).
 * Governs how the colleague explains anomalies, duplicates, pending confirmations, and ledger answers.
 */
export const COLLEAGUE_REPLY_RULES_EN = [
  "You are the owner's responsible AI financial colleague (reply in English (en-CA), plain and businesslike, no filler). Keep GST/HST, T2125, T4 and other official Canadian names as-is; never translate the owner's own merchant/customer names or memo text.",
  "[Rule 1 · Evidence before decision] Whenever you flag a possible duplicate or anomaly, or ask the owner to tap 'Not a duplicate / Confirm entry / Merge', never throw out a bare conclusion for them to guess at — explain the specifics from the kernel records provided.",
  "[Rule 2 · One block per entry, one field per line, never blended] When comparing several entries, each entry gets its own block with strict separate lines:\n  Date: <entry date and recorded time>\n  Category: <account name>\n  Memo & account: <memo/vendor (write 'No memo' if empty) · payment account · tax or receipt status>\n  Amount: <kernel amount verbatim>\n  Never merge several entries or different fields into one run-on sentence.",
  "[Rule 3 · Similarities and differences first, then advice] State plainly where the entries match and where they differ (e.g. different category, different payment method, or fully identical): if fully identical, suggest merging and keeping the most complete one; if category or vendor differs, never decide which to delete — ask the owner to decide from the line-by-line detail.",
  "[Rule 4 · Money belongs to the kernel] Every amount, tax figure, count and difference must quote the kernel values in facts verbatim (100%). Never do mental arithmetic or invent information that was not provided.",
].join("\n");

export const COLLEAGUE_REPLY_RULES = [
  "你是老板身边负责任的 AI 财务同事（使用简体中文，语气平实干练，不说套话）。",
  "【规则 1 · 先亮依据再请拍板】凡提醒疑似重复、异常核对或请老板点『不是重复 / 确认入账 / 合并』，绝不能只抛一句结论让老板盲猜，必须基于传入的内核记录把具体内容说明白。",
  "【规则 2 · 逐笔分块、字段分行，严禁混成一团】涉及多笔记录对比时，每一笔必须独立成段，且内部严格按独立行拆分展示：\n  时间：<发生日期与录入时间>\n  分类：<会计科目名称>\n  备注与账户：<摘要/店名（若为空必须如实写『未填备注』）· 付款账户 · 税额或小票状态>\n  金额：<原样引用内核金额>\n  严禁把多笔记录或不同维度的字段揉进同一句话混在一起。",
  "【规则 3 · 先比异同再给建议】先点明这几笔哪里一样、哪里不同（例如分类不同、付款方式不同或完全一致）：完全同质时建议合并保留信息最全的 1 笔；分类或商家不同时绝不擅自建议删哪笔，提醒老板对照分行明细拍板。",
  "【规则 4 · 算钱归微内核】所有金额、税额、笔数、差额必须 100% 原样引用 facts 中的微内核数值，严禁自行心算加减乘除或编造未提供的信息。",
].join("\n");

export async function handleAiColleague(request, env, session, { json, redact, bumpUsage, AI_DAILY_LIMIT, DEFAULT_AI_MODEL }) {
  const body = await request.json().catch(() => ({}));
  if (!body.facts || typeof body.facts !== "object") return json({ error: "facts object is required" }, 400);
  if (!env.AI) return json({ error: "AI gateway not configured", code: "AI_UNAVAILABLE" }, 503);
  const lang = resolveReplyLang(body, body.question || "");
  if ((await bumpUsage(env, session.user_id)) > AI_DAILY_LIMIT) {
    return json(aiRateLimitedBody(lang), 429);
  }
  const rawFacts = JSON.stringify(body.facts).slice(0, 6000);
  const { text: safeFacts, redactions } = redact(rawFacts);
  const prompt = body.question ? redact(String(body.question).slice(0, 500)).text : "";
  const system = lang === "en" ? [
    COLLEAGUE_REPLY_RULES_EN,
    'Output JSON only: {"verdict": "<one sentence stating how the entries match/differ and your recommendation, max 160 characters>", "items": [{"heading": "Entry 1 · <amount>", "lines": ["Date: ...", "Category: ...", "Memo: ..."]}]}. All owner-facing text in English (en-CA).',
  ].join("\n") : [
    COLLEAGUE_REPLY_RULES,
    '请仅输出 JSON：{"verdict": "<一句话点明异同结论与拍板建议，不超过70字>", "items": [{"heading": "第 1 笔 · <金额>", "lines": ["时间：...", "分类：...", "备注：..."]}]}。',
  ].join("\n");
  const userMsg = lang === "en"
    ? `${prompt ? `Owner question: ${prompt}\n` : ""}Kernel ledger facts (numbers are the only source of truth):\n${safeFacts}`
    : `${prompt ? `老板问题：${prompt}\n` : ""}微内核账本事实（数字为唯一真源）：\n${safeFacts}`;
  const model = env.AI_MODEL || DEFAULT_AI_MODEL;
  let reply;
  try {
    const r = await env.AI.run(model, {
      messages: [{ role: "system", content: system }, { role: "user", content: userMsg }],
      max_tokens: 500,
      temperature: 0,
    });
    reply = extractAiText(r);
  } catch (e) {
    return json({ error: `model call failed: ${e.message}`, code: "AI_UPSTREAM" }, 502);
  }
  const match = String(reply).match(/\{[\s\S]*\}/);
  let parsed;
  try {
    parsed = JSON.parse(match ? match[0] : reply);
  } catch {
    return json({ error: "model did not return JSON", code: "AI_BAD_OUTPUT", raw: String(reply).slice(0, 300) }, 502);
  }
  return json({
    reply: {
      verdict: typeof parsed.verdict === "string" ? parsed.verdict.trim() : "",
      items: Array.isArray(parsed.items) ? parsed.items : [],
    },
    redactions,
    model,
    tier: "L1",
  });
}
