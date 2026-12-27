// Bibi 云端回复语言：英文界面全英文、中文零回归、老客户端缺字段按输入推断。
import { test } from "node:test";
import assert from "node:assert/strict";
import { aiRateLimitedBody, replyLangInstruction, resolveReplyLang } from "../src/reply_lang.js";
import { badOutputRetryMessage, preRouteGuard, sanitizeIntentOutput } from "../src/intent_router.js";
import { handleAiSolve, solverSystemRules, SOLVER_SYSTEM_RULES } from "../src/ai_solver.js";

const CJK = /[㐀-鿿]/;

test("语言判定：显式字段优先，缺失按输入推断，再缺失默认中文", () => {
  assert.equal(resolveReplyLang({ replyLanguage: "English (en-CA)" }, "买了咖啡"), "en");
  assert.equal(resolveReplyLang({ uiLang: "en" }), "en");
  assert.equal(resolveReplyLang({ uiLang: "zh" }, "coffee 5"), "zh");
  assert.equal(resolveReplyLang({ activeViewContext: { uiLang: "en", replyLanguage: "English (en-CA)" } }), "en");
  assert.equal(resolveReplyLang({}, "Home Depot 88"), "en");
  assert.equal(resolveReplyLang({}, "加油 72.35"), "zh");
  assert.equal(resolveReplyLang({}, ""), "zh");
  assert.equal(resolveReplyLang(null, "show my unpaid invoices"), "en");
  assert.equal(resolveReplyLang(undefined), "zh");
});

test("护栏反问：英文输入英文答，中文逐字不变", () => {
  const en = preRouteGuard("delete all my books", "en");
  assert.ok(en && !CJK.test(en.question), en.question);
  const zh = preRouteGuard("删除所有账本");
  assert.match(zh.question, /批量删除/);
  const neg = preRouteGuard("refund -50", "en");
  assert.ok(neg && !CJK.test(neg.question), neg.question);
});

test("意图消毒反问：英文模式无中文残留，中文模式不变", () => {
  const allow = new Set(["propose_expense", "propose_invoice"]);
  const en = sanitizeIntentOutput({ tool: "propose_expense", args: {} }, allow, "I bought some stuff", "2026-12-26", "en");
  assert.equal(en.tool, null);
  assert.ok(!CJK.test(en.question), en.question);
  const zh = sanitizeIntentOutput({ tool: "propose_expense", args: {} }, allow, "买了点东西", "2026-12-26");
  assert.equal(zh.question, "这笔金额是多少？");
  const enNull = sanitizeIntentOutput({ tool: null, args: {} }, allow, "hello there", "2026-12-26", "en");
  assert.ok(!CJK.test(enNull.question), enNull.question);
});

test("求解器提示词：英文版无中文文案占位，中文版逐字不变", () => {
  assert.equal(solverSystemRules("zh"), SOLVER_SYSTEM_RULES);
  const en = solverSystemRules("en");
  assert.match(en, /REPLY LANGUAGE \(hard rule\)/);
  assert.ok(!en.includes("简短中文"), "no Chinese explanation placeholder");
  assert.ok(!en.includes("中文标题") && !en.includes("中文边界") && !en.includes("暂不支持"));
  assert.match(en, /English \(en-CA/);
  assert.match(replyLangInstruction("en"), /GST\/HST, T2125, T4/);
  assert.ok(!CJK.test(badOutputRetryMessage("en")));
  assert.match(badOutputRetryMessage("zh"), /不是合法 JSON/);
  assert.ok(!CJK.test(aiRateLimitedBody("en").error));
  assert.match(aiRateLimitedBody("zh").error, /今日 AI 额度已用完/);
});

test("求解器端到端模拟：英文请求进模型的是英文指令，中文请求保持中文", async () => {
  const mk = () => {
    const calls = [];
    return {
      calls,
      env: {
        AI: {
          async run(model, input) {
            calls.push(input);
            return { response: JSON.stringify({ mode: "out_of_scope", boundary: "x" }) };
          },
        },
      },
      helpers: {
        redact: (s) => ({ text: String(s), redactions: [] }),
        bumpUsage: async () => 1,
        json: (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
      },
    };
  };
  const req = (body) => new Request("https://cloud.openbizbooks.com/v1/ai/solve", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  const en = mk();
  const rEn = await handleAiSolve(req({ text: "write me a poem", activeViewContext: { uiLang: "en", replyLanguage: "English (en-CA)" } }), en.env, { user_id: "u1" }, en.helpers);
  assert.equal(rEn.status, 200);
  const enSystem = en.calls[0].messages[0].content;
  assert.match(enSystem, /REPLY LANGUAGE \(hard rule\)/);
  assert.ok(!enSystem.includes("简短中文"));

  const zh = mk();
  const rZh = await handleAiSolve(req({ text: "帮我写首诗" }), zh.env, { user_id: "u1" }, zh.helpers);
  assert.equal(rZh.status, 200);
  assert.ok(zh.calls[0].messages[0].content.includes("简短中文说明"));
});
