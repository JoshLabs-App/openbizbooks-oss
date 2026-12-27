// 用途：云端短语音转文字网关（@cf/openai/whisper-large-v3-turbo，纯内存转完即焚、256KB 时长上限与单账号日配额硬卡）。

import { resolveReplyLang, t } from "./reply_lang.js";

const DEFAULT_STT_MODEL = "@cf/openai/whisper-large-v3-turbo";
const MAX_AUDIO_BYTES = 262_144; // 256 KB (~15-18s Opus short voice command)
const DEFAULT_STT_DAILY_LIMIT = 120;

const BOOKKEEPING_PROMPT =
  "OpenBizBooks 记账与查账指令：Bibi, Home Depot, Costco, Tim Hortons, Starbucks, Walmart, Canadian Tire, Uber, Amazon, GST, HST, 含税, 免税, 发票, 收款, 支出, 里程, 报税。";

const SILENCE_HALLUCINATION_RE =
  /^(?:谢谢观看|感谢观看|字幕由.*|请不吝点赞.*|Thank you for watching\.?|Subtitles by .*|\.+|\s+)$/i;

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const clean = String(b64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!clean) return new Uint8Array(0);
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function normalizeLangHint(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "auto") return null;
  if (s.startsWith("zh")) return "zh";
  if (s.startsWith("en")) return "en";
  return null;
}

function sanitizeVocabHint(raw) {
  if (!raw) return "";
  const terms = String(raw)
    .replace(/[\r\n\t<>`]/g, " ")
    .split(/[,，、|;；]+/)
    .map((x) =>
      x
        .replace(/[^\s,]+@[^\s,]+/g, "")
        .replace(/\+?\d[\d\s().-]{5,}/g, "")
        .trim()
        .slice(0, 24)
    )
    .filter((x) => x.length >= 2 && !/^\d+$/.test(x))
    .slice(0, 20);
  if (!terms.length) return "";
  return terms.join(", ").slice(0, 240);
}

async function bumpSttUsage(env, userId) {
  const dayKey = `${new Date().toISOString().slice(0, 10)}:stt`;
  await env.DB.prepare(
    "INSERT INTO ai_usage (user_id, day, calls) VALUES (?, ?, 1) ON CONFLICT(user_id, day) DO UPDATE SET calls = calls + 1"
  )
    .bind(userId, dayKey)
    .run();
  const row = await env.DB.prepare("SELECT calls FROM ai_usage WHERE user_id = ? AND day = ?")
    .bind(userId, dayKey)
    .first();
  return row?.calls ?? 0;
}

export async function handleAiStt(request, env, session, { json }) {
  if (!env.AI) {
    return json({ error: "AI speech gateway not configured", code: "AI_UNAVAILABLE" }, 503);
  }

  const ct = (request.headers.get("Content-Type") || "").toLowerCase();
  const url = new URL(request.url);
  let bytes;
  let audioBase64 = "";
  let langRaw = url.searchParams.get("lang") || "";
  let vocabRaw = url.searchParams.get("vocab") || "";

  if (ct.includes("application/json")) {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.audioBase64 !== "string") {
      return json({ error: "audioBase64 is required", code: "EMPTY_AUDIO" }, 400);
    }
    langRaw = body.lang || langRaw;
    vocabRaw = body.vocab || vocabRaw;
    try {
      bytes = base64ToBytes(body.audioBase64);
    } catch {
      return json({ error: "invalid base64 audio payload", code: "BAD_AUDIO" }, 400);
    }
    if (bytes.length > 0 && bytes.length <= MAX_AUDIO_BYTES) {
      audioBase64 = body.audioBase64.replace(/^data:[^;]+;base64,/, "").trim();
    }
  } else {
    bytes = new Uint8Array(await request.arrayBuffer());
  }

  const lang0 = resolveReplyLang({ lang: langRaw });
  if (!bytes || bytes.length === 0) {
    return json({ error: t(lang0, "录音为空，请按住说一句再试", "The recording is empty. Hold and say one sentence, then try again."), code: "EMPTY_AUDIO" }, 400);
  }
  if (bytes.length > MAX_AUDIO_BYTES) {
    return json(
      {
        error: t(lang0, "单条语音请控制在 15 秒以内（≤ 256KB）", "Please keep each voice note within 15 seconds (\u2264 256KB)."),
        code: "AUDIO_TOO_LARGE",
        maxBytes: MAX_AUDIO_BYTES,
      },
      413
    );
  }

  const dailyLimit = Number(env.STT_DAILY_LIMIT || DEFAULT_STT_DAILY_LIMIT);
  const used = await bumpSttUsage(env, session.user_id);
  if (used > dailyLimit) {
    return json(
      {
        error: t(lang0, `今日云端语音识别次数已达上限（${dailyLimit} 次），请使用本机离线语音或明天再试`, `Today\u2019s cloud voice-recognition limit (${dailyLimit}) is reached. Use on-device voice or try again tomorrow.`),
        code: "STT_RATE_LIMITED",
      },
      429
    );
  }

  if (!audioBase64) audioBase64 = bytesToBase64(bytes);
  const model = env.STT_MODEL || DEFAULT_STT_MODEL;
  const lang = normalizeLangHint(langRaw);
  const vocab = sanitizeVocabHint(vocabRaw);
  const bookkeepingPrompt = lang === "en"
    ? "OpenBizBooks bookkeeping and lookup commands: Bibi, Home Depot, Costco, Tim Hortons, Starbucks, Walmart, Canadian Tire, Uber, Amazon, GST, HST, tax included, tax free, invoice, payment received, expense, mileage, taxes."
    : BOOKKEEPING_PROMPT;
  const input = {
    audio: audioBase64,
    initial_prompt: vocab ? `${bookkeepingPrompt} ${lang === "en" ? "Frequent customers and vendors in this book" : "本账本常用客户与商户"}: ${vocab}.` : bookkeepingPrompt,
    ...(lang ? { language: lang } : {}),
  };

  let rawOut;
  try {
    rawOut = await env.AI.run(model, input);
  } catch (firstErr) {
    // Fallback for legacy @cf/openai/whisper wrapper expecting Uint8 integer array
    if (/array|uint8|audio/i.test(String(firstErr?.message || ""))) {
      try {
        rawOut = await env.AI.run(model, { audio: [...bytes] });
      } catch (retryErr) {
        return json({ error: t(lang0, `语音转写失败：${retryErr.message}`, `Voice transcription failed: ${retryErr.message}`), code: "AI_UPSTREAM" }, 502);
      }
    } else {
      return json({ error: t(lang0, `语音转写失败：${firstErr.message}`, `Voice transcription failed: ${firstErr.message}`), code: "AI_UPSTREAM" }, 502);
    }
  }

  const rawText = typeof rawOut === "string" ? rawOut : String(rawOut?.text || "").trim();
  const cleaned = SILENCE_HALLUCINATION_RE.test(rawText) ? "" : rawText.trim();

  return json({
    text: cleaned,
    model,
    bytes: bytes.length,
    remainingToday: Math.max(0, dailyLimit - used),
  });
}
