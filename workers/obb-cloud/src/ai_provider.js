// 用途：云端统一 AI 模型调用底座（默认 Cloudflare Workers AI，支持环境变量无缝切换外部强模型 OpenAI/Gemini 兼容网关）。

export function extractAiText(r) {
  if (typeof r === "string") return r;
  if (r?.choices?.[0]?.message?.content != null) {
    const c = r.choices[0].message.content;
    return typeof c === "string" ? c : JSON.stringify(c);
  }
  if (typeof r?.output_text === "string") return r.output_text;
  if (r?.response != null) {
    return typeof r.response === "string" ? r.response : JSON.stringify(r.response);
  }
  return JSON.stringify(r);
}

/**
 * Runs a chat completion against either an optional external OpenAI-compatible strong model
 * (`EXTERNAL_AI_URL` + `EXTERNAL_AI_KEY`) or Cloudflare Workers AI (`env.AI.run`).
 */
export async function runChatModel(env, { model, messages, maxTokens = 400, temperature = 0, tier = "L1" }) {
  const extUrl = String(env.EXTERNAL_AI_URL || "").trim();
  const extKey = String(env.EXTERNAL_AI_KEY || "").trim();
  const extModel = tier === "L2"
    ? String(env.EXTERNAL_AI_MODEL_L2 || env.EXTERNAL_AI_MODEL || "").trim()
    : String(env.EXTERNAL_AI_MODEL || "").trim();

  if (extUrl && extKey && extModel) {
    const doFetch = env.AI_FETCH || fetch;
    const res = await doFetch(extUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${extKey}`,
      },
      body: JSON.stringify({
        model: extModel,
        messages,
        max_tokens: maxTokens,
        temperature,
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`external AI HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    const data = await res.json();
    return { text: extractAiText(data), model: extModel, provider: "external" };
  }

  if (!env.AI) {
    throw new Error("AI gateway not configured");
  }
  const r = await env.AI.run(model, { messages, max_tokens: maxTokens, temperature });
  return { text: extractAiText(r), model, provider: "workers-ai" };
}

/** Extracts the first JSON object from model output (tolerates markdown fences). */
export function parseJsonObject(raw) {
  const cleaned = String(raw || "").replace(/```(?:json)?\s*/gi, "").replace(/```/g, "").trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(match ? match[0] : cleaned);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("model did not return a JSON object");
  }
  return parsed;
}
