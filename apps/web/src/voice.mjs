// 用途：Bibi 五端混合语音引擎（端侧 $0 优先 + 云端 Whisper 词表偏置与静音自停 + 0.9 秒气口合并自动提交 + 只读语音秒答 + 免提语音交班对讲）。

import { setBibiState, syncComposerPillState } from './muse-shell.mjs';
import { normalizeSpokenNumbers, parseCommand, parseCommandBatch } from './quick-parse.mjs';
import { wb, NATIVE, icons, $, esc, today, toast, autoGrow, rpc } from './wb-state.mjs';

export const VOICE_FINAL_DEBOUNCE_MS = 900;

const MAX_RECORD_SEC = 15;
const VAD_RMS_THRESHOLD = 0.018;
const VAD_SILENCE_STOP_MS = 1250;
const LANG_CYCLE = ['auto', 'zh-CN', 'en-CA'];
const LANG_LABEL = { auto: '自动', 'zh-CN': '中文', 'en-CA': 'EN' };
const READ_ONLY_VOICE_TOOLS = new Set(['get_tax_and_cashflow_status', 'query_ledger', 'run_what_if']);
const HANGUP_RE = /^(?:挂断|结束(?:通话|对讲)?|好了|没了|没有了|就这些|谢谢(?:你|啦)?|拜拜|再见|不说了|先这样|stop|hang\s*up|done|bye)[。.!！?？~～]*$/i;
const UNCLEAR_VOICE_RE = /^[嗯啊哦呃额哈嘿喂嘛呢吧呀啦哇嗯嗯啊啊uhumhmm\s,，.。!！?？~～]+$/i;

let recog = null;
let mediaRec = null;
let mediaStream = null;
let vadCtx = null;
let vadTimer = null;
let recChunks = [];
let recTimer = null;
let recSec = 0;
let recCancelled = false;
let sttMode = 'idle'; // 'idle' | 'native' | 'webspeech' | 'recording' | 'transcribing' | 'ready'
let voiceAutoTimer = null;
let voicePendingText = '';

let morningSpeechText = '';
const answerSpeechMap = new Map();
let latestAnswerSpeech = { id: '', text: '' };
let speakingKey = null;
let handsFreeActive = false;

export function bindVoiceCommandRunner(fn) {
  wb.onVoiceSubmitText = fn;
}

export function isHandsFreeActive() {
  return handsFreeActive;
}

export function isVoiceUtteranceSubmitReady(text) {
  const s = String(text || '').trim();
  if (s.length < 2) return false;
  if (UNCLEAR_VOICE_RE.test(s)) return false;
  return true;
}

export function cancelVoiceAutoSubmit() {
  if (voiceAutoTimer) {
    clearTimeout(voiceAutoTimer);
    voiceAutoTimer = null;
  }
  voicePendingText = '';
}

function scheduleVoiceAutoSubmit(trimmed, delayMs = VOICE_FINAL_DEBOUNCE_MS) {
  cancelVoiceAutoSubmit();
  voicePendingText = trimmed;
  voiceAutoTimer = setTimeout(() => {
    const pending = voicePendingText;
    voiceAutoTimer = null;
    voicePendingText = '';
    if (handsFreeActive || sttMode === 'recording' || sttMode === 'transcribing') return;
    const ci = $('wb-command-input');
    const finalText = (ci?.value?.trim() || pending || '').trim();
    if (!isVoiceUtteranceSubmitReady(finalText)) return;
    dismissSTT();
    if (ci) {
      ci.value = '';
      autoGrow(ci);
      syncComposerPillState();
    }
    wb.onVoiceSubmitText?.(finalText);
  }, Math.max(0, Number(delayMs) || VOICE_FINAL_DEBOUNCE_MS));
  voiceAutoTimer?.unref?.();
}

export function loadSttLang() {
  try {
    const v = localStorage.getItem('obb_stt_lang');
    return LANG_CYCLE.includes(v) ? v : 'auto';
  } catch {
    return 'auto';
  }
}

function saveSttLang(v) {
  try { localStorage.setItem('obb_stt_lang', v); } catch { /* private mode */ }
}

function effectiveSpeechLocale() {
  const pref = loadSttLang();
  if (pref !== 'auto') return pref;
  return typeof navigator !== 'undefined' && navigator.language?.startsWith('en') ? 'en-CA' : 'zh-CN';
}

function canRecordAudio() {
  return typeof MediaRecorder !== 'undefined' && Boolean(navigator?.mediaDevices?.getUserMedia);
}

function pickRecorderMime() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

/** Extract up to 18 clean contact/merchant names from local ledger (zero amounts/emails/phones) to bias Whisper. */
export function extractBookVocab() {
  try {
    const list = rpc('contact.list', { bookId: wb.book })?.contacts || [];
    const seen = new Set();
    const out = [];
    for (const c of list) {
      const name = String(c?.name || c?.displayName || '').trim();
      if (name.length < 2 || name.length > 24 || /@|\d{5,}/.test(name)) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(name);
      if (out.length >= 18) break;
    }
    return out.join(', ');
  } catch {
    return '';
  }
}

function syncCallBtnUi() {
  const btn = $('btn-muse-call');
  if (!btn) return;
  btn.classList.toggle('is-calling', handsFreeActive);
  btn.setAttribute('aria-pressed', handsFreeActive ? 'true' : 'false');
  const label = handsFreeActive ? '挂断 Bibi 免提语音对讲' : 'Bibi 免提语音交班对讲';
  btn.setAttribute('title', label);
  btn.setAttribute('aria-label', label);
}

function syncStripUi({ badge, text, mode, confirmLabel }) {
  if (mode) sttMode = mode;
  const strip = $('wb-stt-strip');
  if (!strip) return;
  strip.classList.add('active');
  strip.style.display = 'flex';
  const modePill = $('stt-mode-pill');
  if (modePill && badge) modePill.textContent = badge;
  const langBtn = $('stt-lang-btn');
  if (langBtn) langBtn.textContent = LANG_LABEL[loadSttLang()] || '自动';
  if (text !== undefined && $('stt-voice-text')) $('stt-voice-text').textContent = text;
  const confirmBtn = $('btn-stt-confirm');
  if (confirmBtn) {
    confirmBtn.textContent = confirmLabel || (sttMode === 'recording' ? '说完了' : (handsFreeActive ? '挂断通话' : '发送'));
    confirmBtn.disabled = sttMode === 'transcribing';
  }
  const whisperBtn = $('btn-stt-whisper');
  if (whisperBtn) {
    whisperBtn.hidden = !canRecordAudio() || sttMode === 'recording' || sttMode === 'transcribing' || handsFreeActive;
    whisperBtn.textContent = badge === '精准听写' ? '再说一句' : '精准听写';
  }
}

function parseVoicePreview(clean) {
  if (!clean) return { batch: null, p: null };
  const opts = { today: today(), mileageEnabled: true, invoicingEnabled: true };
  const batch = parseCommandBatch(clean, opts);
  const p = batch ? null : parseCommand(clean, opts);
  return { batch, p };
}

export function updateSttText(text, opts = {}) {
  const prevPending = voiceAutoTimer ? voicePendingText : '';
  cancelVoiceAutoSubmit();

  const raw = String(text ?? '');
  let clean = normalizeSpokenNumbers(raw).trim();
  if (prevPending && clean && !opts.replace && !handsFreeActive) {
    if (!clean.toLowerCase().startsWith(prevPending.toLowerCase())) {
      clean = `${prevPending} ${clean}`.trim();
    }
  }
  if (opts.source === 'whisper') sttMode = 'ready';
  else if (sttMode === 'native' || sttMode === 'webspeech') sttMode = opts.final ? 'ready' : sttMode;

  const { batch, p } = parseVoicePreview(clean);
  const confirmLabel = batch ? `生成 ${batch.length} 张卡` : undefined;
  syncStripUi({
    badge: handsFreeActive ? '免提正在听' : (opts.source === 'whisper' ? '精准听写' : '本机语音'),
    text: clean || '正在听…',
    mode: sttMode,
    confirmLabel,
  });
  const ci = $('wb-command-input');
  if (ci) {
    ci.value = clean;
    autoGrow(ci);
    syncComposerPillState();
  }
  const numEl = $('stt-detected-num');
  if (numEl) {
    numEl.textContent = batch
      ? `共 ${batch.length} 笔`
      : (p?.args?.amount ? `$${p.args.amount}` : p?.args?.distance ? `${p.args.distance} 公里` : '—');
  }

  const trimmed = clean.trim();
  if (opts.final === true) {
    if (handsFreeActive) {
      if (trimmed) handleHandsFreeFinal(trimmed, batch, p);
      return;
    }
    if (!isVoiceUtteranceSubmitReady(trimmed)) {
      syncStripUi({ badge: '未听清', text: trimmed || '未听清刚才那句，可再说一次或直接编辑', mode: 'ready' });
      return;
    }
    if (!batch && p && !p.error && READ_ONLY_VOICE_TOOLS.has(p.tool)) {
      dismissSTT();
      if (ci) {
        ci.value = '';
        autoGrow(ci);
        syncComposerPillState();
      }
      wb.onVoiceSubmitText?.(trimmed);
      if (canSpeak() && latestAnswerSpeech.text) {
        speakRaw(`ans:${latestAnswerSpeech.id}`, latestAnswerSpeech.text);
      }
      return;
    }
    scheduleVoiceAutoSubmit(trimmed, opts.debounceMs ?? VOICE_FINAL_DEBOUNCE_MS);
  }
}

function cleanupRecorder() {
  clearInterval(recTimer);
  recTimer = null;
  clearInterval(vadTimer);
  vadTimer = null;
  if (vadCtx) {
    try { vadCtx.close(); } catch { /* ignore */ }
    vadCtx = null;
  }
  if (mediaStream) {
    try { mediaStream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    mediaStream = null;
  }
  mediaRec = null;
}

function stopActiveCaptureOnly() {
  cancelVoiceAutoSubmit();
  recCancelled = true;
  try { recog?.abort?.(); } catch { /* ignore */ }
  NATIVE?.post({ type: 'sttStop' });
  if (mediaRec && mediaRec.state !== 'inactive') {
    try { mediaRec.stop(); } catch { /* ignore */ }
  }
  cleanupRecorder();
  sttMode = 'idle';
}

export function toggleSttLang() {
  const cur = loadSttLang();
  const next = LANG_CYCLE[(LANG_CYCLE.indexOf(cur) + 1) % LANG_CYCLE.length];
  saveSttLang(next);
  const langBtn = $('stt-lang-btn');
  if (langBtn) langBtn.textContent = LANG_LABEL[next];
  if (sttMode === 'native' || sttMode === 'webspeech') {
    triggerNativeSTT({ keepCall: handsFreeActive });
  } else {
    toast(`语音识别语言已切为「${LANG_LABEL[next]}」`, 'info');
  }
}

export function triggerNativeSTT(opts = {}) {
  cancelVoiceAutoSubmit();
  if (!opts.keepCall && handsFreeActive) {
    handsFreeActive = false;
    syncCallBtnUi();
  }
  stopSpeaking();
  if (sttMode === 'recording') {
    finishCloudWhisperSTT();
    return;
  }
  setBibiState('working', handsFreeActive ? '免提对讲中' : '正在听你说');
  const lang = effectiveSpeechLocale();
  const badgeLabel = handsFreeActive ? '免提正在听' : '本机语音';
  if (NATIVE) {
    recog?.abort?.();
    syncStripUi({ badge: badgeLabel, text: handsFreeActive ? '请直接说（查账秒播报，记账自动入账；说「没了」挂断）' : '正在听…（本机离线识别，说完停顿 1 秒自动记账）', mode: 'native' });
    if ($('stt-detected-num')) $('stt-detected-num').textContent = '—';
    NATIVE.post({ type: 'stt', lang });
    return;
  }
  const SR = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);
  if (!SR) {
    if (canRecordAudio()) {
      startCloudWhisperSTT({ keepCall: handsFreeActive });
      return;
    }
    setBibiState('idle', '');
    if (handsFreeActive) endHandsFreeCall();
    toast('当前浏览器不支持麦克风语音识别，请用 Chrome / Safari 或手机 App。', 'error');
    return;
  }
  try { recog?.abort?.(); } catch { /* ignore */ }
  recog = new SR();
  recog.lang = lang;
  recog.interimResults = true;
  syncStripUi({
    badge: badgeLabel,
    text: handsFreeActive ? '请直接说（查账秒播报，记账自动入账；说「没了」挂断）' : '正在听…（说完停顿 1 秒自动记账，或点「精准听写」识中英店名）',
    mode: 'webspeech',
  });
  if ($('stt-detected-num')) $('stt-detected-num').textContent = '—';
  recog.onresult = (ev) => {
    const results = [...ev.results];
    const text = results.map((r) => r[0].transcript).join('');
    const isFinal = results.length > 0 && results.every((r) => r.isFinal);
    updateSttText(text, { source: 'local', final: isFinal });
  };
  recog.onend = () => {
    if (sttMode === 'webspeech') setBibiState('idle', '');
  };
  recog.onerror = (ev) => {
    const code = String(ev?.error || '');
    if (code === 'aborted') return;
    if ((code === 'service-not-allowed' || code === 'language-not-supported' || code === 'network') && canRecordAudio() && wb.cloud?.signedIn && navigator.onLine) {
      startCloudWhisperSTT({ keepCall: handsFreeActive });
      return;
    }
    setBibiState('idle', '');
    if (code === 'no-speech' && handsFreeActive) {
      syncStripUi({ badge: '免提待命', text: '刚才没听到声音，点下方麦克风继续说，或再点右上角电话挂断', mode: 'ready' });
      return;
    }
    toast(`语音识别出错（${esc(code || '请检查麦克风权限')}）`, 'error');
  };
  try {
    recog.start();
  } catch {
    if (canRecordAudio() && wb.cloud?.signedIn && navigator.onLine) startCloudWhisperSTT({ keepCall: handsFreeActive });
  }
}

export async function startCloudWhisperSTT(opts = {}) {
  cancelVoiceAutoSubmit();
  if (!opts.keepCall && handsFreeActive) {
    handsFreeActive = false;
    syncCallBtnUi();
  }
  stopSpeaking();
  try { recog?.abort?.(); } catch { /* ignore */ }
  NATIVE?.post({ type: 'sttStop' });
  if (!canRecordAudio()) {
    toast('当前环境不支持录音接口。', 'error');
    return;
  }
  if (!navigator.onLine) {
    setBibiState('idle', '');
    toast('当前处于离线状态，云端精准识别需要联网（手机 App 本机识别可离线使用）。', 'error');
    return;
  }
  if (!wb.cloud?.signedIn) {
    setBibiState('idle', '');
    syncStripUi({ badge: '需登录', text: '请先点顶部「登录」开启云端 Whisper 中英混说精准识别', mode: 'ready' });
    toast('先登录云端账号即可开启 Whisper 中英精准语音识别。', 'info');
    return;
  }
  cleanupRecorder();
  recCancelled = false;
  recChunks = [];
  recSec = 0;
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    });
  } catch {
    setBibiState('idle', '');
    toast('没有麦克风权限，请在浏览器或系统设置中允许麦克风。', 'error');
    return;
  }

  let vadMonitorActive = false;
  let vadHeardSpeech = false;
  let vadVoiceTicks = 0;
  let vadPeakRms = 0;
  let vadLastVoiceAt = Date.now();
  const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
  if (AC) {
    try {
      vadCtx = new AC();
      const source = vadCtx.createMediaStreamSource(mediaStream);
      const analyser = vadCtx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const sampleBuf = new Float32Array(analyser.fftSize);
      vadMonitorActive = true;
      vadTimer = setInterval(() => {
        if (sttMode !== 'recording') return;
        analyser.getFloatTimeDomainData(sampleBuf);
        let sum = 0;
        for (let i = 0; i < sampleBuf.length; i++) sum += sampleBuf[i] * sampleBuf[i];
        const rms = Math.sqrt(sum / sampleBuf.length);
        if (rms > vadPeakRms) vadPeakRms = rms;
        if (rms >= VAD_RMS_THRESHOLD) {
          vadVoiceTicks += 1;
          vadLastVoiceAt = Date.now();
          if (vadVoiceTicks >= 2) vadHeardSpeech = true;
        }
        if (vadHeardSpeech && Date.now() - vadLastVoiceAt >= VAD_SILENCE_STOP_MS) {
          finishCloudWhisperSTT();
        }
      }, 100);
      vadTimer?.unref?.();
    } catch {
      vadMonitorActive = false;
    }
  }

  const mime = pickRecorderMime();
  const recOpts = mime ? { mimeType: mime, audioBitsPerSecond: 24000 } : { audioBitsPerSecond: 24000 };
  mediaRec = new MediaRecorder(mediaStream, recOpts);
  const actualMime = mediaRec.mimeType || mime || 'audio/webm';
  mediaRec.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) recChunks.push(ev.data);
  };
  mediaRec.onstop = async () => {
    const chunks = recChunks.slice();
    const pureSilence = vadMonitorActive && !vadHeardSpeech && vadPeakRms < 0.007 && recSec >= 1;
    cleanupRecorder();
    if (recCancelled || !chunks.length) {
      setBibiState('idle', '');
      return;
    }
    if (pureSilence) {
      setBibiState('idle', '');
      syncStripUi({ badge: '静音跳过', text: '没检测到说话声，已自动取消（未消耗配额）', mode: 'ready' });
      return;
    }
    syncStripUi({ badge: '识别中…', text: 'Bibi 正在精准听写…', mode: 'transcribing' });
    wb.onBibiAsyncStart('语音识别中');
    try {
      const blob = new Blob(chunks, { type: actualMime });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const vocab = extractBookVocab();
      const res = await wb.cloud.transcribeAudio(bytes, actualMime, loadSttLang(), vocab);
      if (res?.text) {
        updateSttText(res.text, { source: 'whisper', final: true });
      } else {
        syncStripUi({ badge: '未听清', text: '没听清刚才那句，点「云端精准」或麦克风再说一次', mode: 'ready' });
      }
    } catch (e) {
      syncStripUi({ badge: '识别失败', text: String(e?.message || '云端语音暂不可用'), mode: 'ready' });
      toast(`云端语音识别失败：${esc(e?.message || String(e))}`, 'error');
    } finally {
      wb.onBibiAsyncEnd();
      if (!speakingKey) setBibiState('idle', '');
    }
  };
  setBibiState('working', '正在录音…');
  syncStripUi({ badge: `录音 00s/${MAX_RECORD_SEC}s`, text: '请直接说（说完停顿 1 秒自动识别，也可手动点停止）', mode: 'recording' });
  if ($('stt-detected-num')) $('stt-detected-num').textContent = '—';
  mediaRec.start(250);
  recTimer = setInterval(() => {
    recSec += 1;
    if (recSec >= MAX_RECORD_SEC) {
      finishCloudWhisperSTT();
      return;
    }
    const secStr = String(recSec).padStart(2, '0');
    const modePill = $('stt-mode-pill');
    if (modePill) modePill.textContent = `录音 ${secStr}s/${MAX_RECORD_SEC}s`;
  }, 1000);
  recTimer?.unref?.();
}

export function finishCloudWhisperSTT() {
  if (mediaRec && mediaRec.state !== 'inactive') {
    recCancelled = false;
    try { mediaRec.stop(); } catch { cleanupRecorder(); }
  }
}

export function dismissSTT() {
  cancelVoiceAutoSubmit();
  if (handsFreeActive) {
    handsFreeActive = false;
    syncCallBtnUi();
  }
  stopSpeaking();
  stopActiveCaptureOnly();
  setBibiState('idle', '');
  const strip = $('wb-stt-strip');
  if (strip) {
    strip.classList.remove('active');
    strip.style.display = 'none';
  }
}

export function confirmSTTAndSend() {
  cancelVoiceAutoSubmit();
  if (sttMode === 'recording') {
    finishCloudWhisperSTT();
    return;
  }
  if (sttMode === 'transcribing') return;
  const t = ($('wb-command-input')?.value || '').trim();
  if (handsFreeActive && !t) {
    endHandsFreeCall();
    return;
  }
  dismissSTT();
  if (!t) {
    toast('还没有识别到文字，请再说一句。', 'info');
    return;
  }
  wb.onVoiceSubmitText?.(t);
}

// ---------------------------------------------------------------------------
// Hands-Free Voice Call Mode (Top-Right Phone Button: Driving / Busy Hands)
// ---------------------------------------------------------------------------

function startHandsFreeListen() {
  if (!handsFreeActive) return;
  triggerNativeSTT({ keepCall: true });
}

function handleHandsFreeFinal(utterance, batch, p) {
  cancelVoiceAutoSubmit();
  if (HANGUP_RE.test(utterance)) {
    endHandsFreeCall({ farewell: '好嘞，刚记好的账我帮你存好了，有事随时叫我。' });
    return;
  }
  stopActiveCaptureOnly();
  const ci = $('wb-command-input');
  latestAnswerSpeech = { id: '', text: '' };
  const res = wb.onVoiceSubmitText?.(utterance);
  if (ci) {
    ci.value = '';
    autoGrow(ci);
    syncComposerPillState();
  }
  let reply = '好，已帮你处理。还有别的吗？';
  if (batch) {
    if (res?.mode === 'direct') {
      reply = `已一口气直接入账 ${res.directCount} 笔。还有别的吗？`;
    } else if (res?.directCount > 0) {
      reply = `已直接入账 ${res.directCount} 笔，另有 ${res.pendingCount} 笔放进待确认卡片。还有别的吗？`;
    } else {
      reply = `已帮你生成 ${batch.length} 张待确认卡片。还有别的吗？`;
    }
  } else if (p && !p.error && String(p.tool).startsWith('propose_')) {
    if (res?.mode === 'direct') reply = `已直接入账：${p.summary}。还有别的吗？`;
    else if (res?.mode === 'deduplicated') reply = '这笔刚刚已经记过了。还有别的吗？';
    else reply = `已记入待确认：${p.summary}。还有别的吗？`;
  } else if (latestAnswerSpeech.text) {
    reply = `${latestAnswerSpeech.text}。还有别的吗？`;
  }
  syncStripUi({ badge: '免提通话中', text: reply, mode: 'ready' });
  if ($('stt-detected-num')) $('stt-detected-num').textContent = batch ? `共 ${batch.length} 笔` : '通话中';
  if (canSpeak()) {
    speakRaw('call:turn', reply, {
      keepStrip: true,
      onDone: () => { if (handsFreeActive) startHandsFreeListen(); },
    });
  }
}

export function endHandsFreeCall(opts = {}) {
  cancelVoiceAutoSubmit();
  handsFreeActive = false;
  syncCallBtnUi();
  stopActiveCaptureOnly();
  const strip = $('wb-stt-strip');
  if (strip) {
    strip.classList.remove('active');
    strip.style.display = 'none';
  }
  const ci = $('wb-command-input');
  if (ci && HANGUP_RE.test(ci.value.trim())) {
    ci.value = '';
    autoGrow(ci);
    syncComposerPillState();
  }
  if (opts.farewell && canSpeak()) {
    speakRaw('call:bye', opts.farewell, { keepStrip: false });
  } else {
    stopSpeaking();
    setBibiState('idle', '');
    if (opts.toast !== false) toast('已结束 Bibi 免提语音对讲。', 'info');
  }
}

export function toggleHandsFreeCall() {
  cancelVoiceAutoSubmit();
  if (handsFreeActive) {
    endHandsFreeCall();
    return;
  }
  stopActiveCaptureOnly();
  handsFreeActive = true;
  syncCallBtnUi();
  const greeting = morningSpeechText || '你好，我是 Bibi。';
  const intro = `${greeting} 现在已开启免提对讲，查账或连报几笔账直接说，说完说一句没了就行。`;
  syncStripUi({
    badge: '免提通话中',
    text: 'Bibi 正在语音交班汇报…（说完自动听你说，再点右上角电话可挂断）',
    mode: 'ready',
    confirmLabel: '挂断通话',
  });
  if ($('stt-detected-num')) $('stt-detected-num').textContent = '通话中';
  if (canSpeak()) {
    speakRaw('call:intro', intro, {
      keepStrip: true,
      onDone: () => { if (handsFreeActive) startHandsFreeListen(); },
    });
  } else {
    startHandsFreeListen();
  }
}

// ---------------------------------------------------------------------------
// Bibi On-Device Free Speech Synthesis ($0 TTS Readback)
// ---------------------------------------------------------------------------

export function canSpeak() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

function cleanTextForSpeech(raw) {
  return String(raw || '')
    .replace(/\bCAD\s*/g, '')
    .replace(/\bUSD\s*/g, '美元 ')
    .replace(/[·•]/g, '，')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickBestVoice(langPrefix = 'zh') {
  try {
    const voices = window.speechSynthesis.getVoices() || [];
    const matching = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith(langPrefix));
    return matching.find((v) => /tingting|meijia|natural|premium|enhanced|xiaoxiao|google/i.test(v.name))
      || matching.find((v) => v.localService)
      || matching[0]
      || null;
  } catch {
    return null;
  }
}

function syncSpeakButtons() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  for (const btn of document.querySelectorAll('[data-speak-key]')) {
    const active = speakingKey && btn.dataset?.speakKey === speakingKey;
    btn.classList.toggle('is-speaking', Boolean(active));
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.innerHTML = active ? `${icons.render('stop', 12)} <span>停止</span>` : `${icons.render('volume', 14)} <span>播报</span>`;
  }
}

export function stopSpeaking() {
  const wasSpeaking = Boolean(speakingKey);
  speakingKey = null;
  if (canSpeak()) {
    try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
  }
  syncSpeakButtons();
  if (wasSpeaking && sttMode === 'idle') setBibiState('idle', '');
}

function speakRaw(key, rawText, opts = {}) {
  if (!canSpeak()) {
    if (!opts.keepStrip) toast('当前设备暂不支持系统语音朗读。', 'info');
    opts.onDone?.();
    return;
  }
  if (!opts.keepStrip && sttMode !== 'idle') dismissSTT();
  const clean = cleanTextForSpeech(rawText);
  if (!clean) {
    opts.onDone?.();
    return;
  }
  try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
  const u = new SpeechSynthesisUtterance(clean);
  const voice = pickBestVoice('zh');
  if (voice) u.voice = voice;
  u.lang = voice?.lang || 'zh-CN';
  u.rate = 1.04;
  u.pitch = 1.02;
  speakingKey = key;
  syncSpeakButtons();
  setBibiState('waving', handsFreeActive ? 'Bibi 通话中' : 'Bibi 播报中');
  const finish = () => {
    if (speakingKey === key) {
      speakingKey = null;
      syncSpeakButtons();
      if (!handsFreeActive) setBibiState('idle', '');
      opts.onDone?.();
    }
  };
  u.onend = finish;
  u.onerror = finish;
  window.speechSynthesis.speak(u);
}

function speakByKey(key, rawText) {
  if (speakingKey === key) {
    stopSpeaking();
    return;
  }
  speakRaw(key, rawText);
}

export function setMorningSpeechText(text) {
  morningSpeechText = String(text || '');
}

export function setAnswerSpeechText(id, text, isLatest = false) {
  const s = String(text || '');
  if (id) answerSpeechMap.set(String(id), s);
  if (isLatest && id) latestAnswerSpeech = { id: String(id), text: s };
}

export function speakBriefing() {
  speakByKey('briefing', morningSpeechText);
}

export function speakAnswer(id) {
  const key = `ans:${id}`;
  speakByKey(key, answerSpeechMap.get(String(id)) || '');
}

export function renderSpeakBtnHtml(key, onclickJs, title = '听 Bibi 语音播报') {
  if (!canSpeak()) return '';
  const active = speakingKey === key;
  return `<button type="button" class="btn btn-secondary btn-xs voice-speak-btn${active ? ' is-speaking' : ''}" data-speak-key="${esc(key)}" aria-pressed="${active ? 'true' : 'false'}" title="${esc(title)}" onclick="${onclickJs}">${active ? `${icons.render('stop', 12)} <span>停止</span>` : `${icons.render('volume', 14)} <span>播报</span>`}</button>`;
}
