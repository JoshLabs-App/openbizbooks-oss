// 用途：Bibi 云端回复语言判定与双语文案（英文界面全英文回复、中文界面零回归、老客户端缺字段按输入推断）。

const CJK = /[㐀-鿿]/;
const LATIN_WORD = /[A-Za-z]{2,}/;

function langFromValue(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith("en") || s.includes("english")) return "en";
  if (s.startsWith("zh") || s.includes("chinese") || s.includes("中文")) return "zh";
  return null;
}

/**
 * 回复语言：显式字段优先（replyLanguage / uiLang / lang / language，含 activeViewContext 里的），
 * 缺失时按用户输入推断（有汉字→中文，纯英文词→英文），再缺失默认中文（老版本客户端行为不变）。
 */
export function resolveReplyLang(body, fallbackText = "") {
  const ctx = body && typeof body.activeViewContext === "object" ? body.activeViewContext : {};
  for (const v of [body?.replyLanguage, body?.uiLang, body?.lang, body?.language, ctx.replyLanguage, ctx.uiLang, ctx.lang]) {
    const lang = langFromValue(v);
    if (lang) return lang;
  }
  const text = String(fallbackText || "");
  if (CJK.test(text)) return "zh";
  if (LATIN_WORD.test(text)) return "en";
  return "zh";
}

/** 双语选择：lang==='en' 用英文，否则原中文（中文文案逐字不变）。 */
export function t(lang, zh, en) {
  return lang === "en" ? en : zh;
}

/** 塞进系统提示词的语言硬指令：只管面向用户的自然语言，结构化字段/工具名/JSON 键不翻译。 */
export function replyLangInstruction(lang) {
  return lang === "en"
    ? "REPLY LANGUAGE (hard rule): Write every owner-facing natural-language string (explanations, titles, labels, questions, prompts, options, boundary messages, memos you compose) in English (en-CA, Canadian small-business accounting context; keep GST/HST, T2125, T4 and other official names as-is). Do NOT translate JSON keys, tool names, enum values, account codes, ids, or text the owner typed (merchant/customer names stay verbatim)."
    : "回复语言：所有面向老板的自然语言（说明、标题、标签、反问、提示、选项、边界说明）使用简体中文，语气平实干练；JSON 键名、工具名、枚举值、科目代码、编号不翻译，老板输入的商户/客户名原样保留。";
}

/** AI 日额度用完的双语错误体（中文版与历史文案逐字一致）。 */
export function aiRateLimitedBody(lang) {
  return {
    error: t(lang,
      "今日 AI 额度已用完（daily AI limit reached）：我不会替你猜着记，请核对后手动记账，明天额度恢复再继续。",
      "Today's AI quota is used up (daily AI limit reached): I won't guess at your books — please check and enter it manually, or try again tomorrow when the quota resets."),
    code: "AI_RATE_LIMITED",
    recoveryHint: "Tell the owner today's AI quota is used up and ask them to confirm and enter it manually (or wait until tomorrow). Do not retry and do not guess.",
  };
}
