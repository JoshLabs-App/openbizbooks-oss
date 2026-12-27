// 用途：邮件「确认登录」+ 确认页三选一配对数字，原窗口轮询自动登进（JoshLabs 标准，D-53，样板 Cabinet-X D-266）。
//
// 1. request-code 照旧发 6 位码（兜底），同时建等待记录：原窗口拿到 pendingId + 两位配对数 pick；
// 2. 邮件按钮 → https://cloud.openbizbooks.com/v1/auth/confirm#t=<linkToken>（码在 # 后，不进日志）；
// 3. 确认页显示三个数，点对 → approved，点错 → void（防钓鱼）；只打开不点什么也不发生（防邮件扫描预开）；
// 4. 原窗口每 2 秒带 pendingId 调 verify-code，approved → used（条件 UPDATE 原子），只发一次会话。
// 库里只存两个码的 SHA-256；10 分钟有效；同邮箱重发作废旧记录。

import { sha256Hex } from "./http.js";

const TTL_MS = 10 * 60 * 1000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const TABLE = `CREATE TABLE IF NOT EXISTS email_link_logins (
  pending_hash TEXT PRIMARY KEY, link_hash TEXT NOT NULL UNIQUE, email TEXT NOT NULL,
  pick INTEGER NOT NULL, choices TEXT NOT NULL, device TEXT, status TEXT NOT NULL DEFAULT 'pending',
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`;

function randomInt(max) {
  return crypto.getRandomValues(new Uint32Array(1))[0] % max;
}

export function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 三个不同的两位数（10–99），其中一个是要点的 */
export function pickNumbers() {
  const set = new Set();
  while (set.size < 3) set.add(10 + randomInt(90));
  const choices = [...set];
  return { pick: choices[randomInt(3)], choices };
}

/** 发起登录那台设备：系统 · 浏览器 · 城市 */
export function describeDevice(req) {
  const ua = req.headers.get("user-agent") || "";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac"
    : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox"
    : /Safari\//.test(ua) ? "Safari" : "";
  const city = req.cf?.city || "";
  return [os, browser, city].filter(Boolean).join(" · ").slice(0, 80);
}

// 发码限速（体检 H4）：不加列不加表，数现成的 email_link_logins 行（每次发码恰好一行）。
// 来源哈希附在 device 列末尾（分隔符 \u001f），对外显示前剥掉；记录保留 2 小时供数数。
export const SEND_WINDOW_MS = 60 * 60 * 1000;
export const MAX_SENDS_PER_EMAIL = 6;
export const MAX_SENDS_PER_SOURCE = 20;
const SRC_SEP = "\u001f";
const KEEP_MS = 2 * SEND_WINDOW_MS;

/** 来源（IP）只存哈希前 16 位；没有 IP（本地开发）返回空串 = 不按来源限 */
export async function sourceKey(req) {
  const ip = (req.headers.get("cf-connecting-ip") || "").trim();
  return ip ? (await sha256Hex(`src:${ip}`)).slice(0, 16) : "";
}

const COUNT_EMAIL = "SELECT COUNT(*) AS n FROM email_link_logins WHERE email = ? AND created_at > ?";
const COUNT_SOURCE = "SELECT COUNT(*) AS n FROM email_link_logins WHERE device LIKE ? AND created_at > ?";
const sourceLike = (src) => `%${SRC_SEP}${src}`;

/** 只读预检：超限返回 { why: "email"|"source", waitMs }（waitMs = 距解锁还要多久），否则 null（被拒的请求不改任何东西） */
export async function sendLimitInfo(db, email, src, now = Date.now()) {
  await db.prepare(TABLE).run();
  const since = now - SEND_WINDOW_MS;
  // 数满上限后，要等到「第 n-上限+1 早」的那条记录滑出窗口才能再发
  const unlockIn = async (where, bind, n, max) => {
    const row = await db.prepare(`SELECT created_at FROM email_link_logins WHERE ${where} AND created_at > ? ORDER BY created_at ASC LIMIT 1 OFFSET ?`)
      .bind(...bind, since, Math.max(0, n - max)).first();
    return Math.max(1000, (row?.created_at ?? now) + SEND_WINDOW_MS - now);
  };
  const e = await db.prepare(COUNT_EMAIL).bind(email, since).first();
  if ((e?.n ?? 0) >= MAX_SENDS_PER_EMAIL) return { why: "email", waitMs: await unlockIn("email = ?", [email], e.n, MAX_SENDS_PER_EMAIL) };
  if (src) {
    const s = await db.prepare(COUNT_SOURCE).bind(sourceLike(src), since).first();
    if ((s?.n ?? 0) >= MAX_SENDS_PER_SOURCE) return { why: "source", waitMs: await unlockIn("device LIKE ?", [sourceLike(src)], s.n, MAX_SENDS_PER_SOURCE) };
  }
  return null;
}
export async function sendLimitReason(db, email, src, now = Date.now()) {
  return (await sendLimitInfo(db, email, src, now))?.why ?? null;
}

/** 建等待记录；上限检查与插入在同一条语句里（原子）。被限速返回 { limited: "email"|"source" } */
export async function createEmailLink(db, email, device, now = Date.now(), src = "") {
  const pendingId = randomToken();
  const linkToken = randomToken();
  const { pick, choices } = pickNumbers();
  const pendingHash = await sha256Hex(pendingId);
  const since = now - SEND_WINDOW_MS;
  await db.prepare(TABLE).run();
  const stored = src ? `${device}${SRC_SEP}${src}` : device;
  const out = await db.batch([
    db.prepare("DELETE FROM email_link_logins WHERE created_at < ?").bind(now - KEEP_MS),
    db.prepare(`INSERT INTO email_link_logins (pending_hash, link_hash, email, pick, choices, device, expires_at, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM email_link_logins WHERE email = ? AND created_at > ?) < ?
        AND (? = '' OR (SELECT COUNT(*) FROM email_link_logins WHERE device LIKE ? AND created_at > ?) < ?)`)
      .bind(pendingHash, await sha256Hex(linkToken), email, pick, JSON.stringify(choices), stored, now + TTL_MS, now,
        email, since, MAX_SENDS_PER_EMAIL, src, sourceLike(src), since, MAX_SENDS_PER_SOURCE),
    db.prepare("UPDATE email_link_logins SET status = 'void' WHERE email = ? AND status = 'pending' AND pending_hash != ? AND EXISTS (SELECT 1 FROM email_link_logins WHERE pending_hash = ?)")
      .bind(email, pendingHash, pendingHash),
  ]);
  if ((out[1].meta?.changes ?? 0) !== 1) {
    const info = await sendLimitInfo(db, email, src, now);
    return { limited: info?.why || "email", waitMs: info?.waitMs ?? SEND_WINDOW_MS };
  }
  return { pendingId, linkToken, pick };
}

/** 对外展示的设备描述（剥掉来源哈希） */
const shownDevice = (d) => String(d || "").split(SRC_SEP)[0];

/** 撤销刚建的等待记录（发码后续步骤失败时用） */
export async function dropEmailLink(db, pendingId) {
  await db.prepare("DELETE FROM email_link_logins WHERE pending_hash = ?").bind(await sha256Hex(pendingId)).run();
}

async function rowByLink(db, token) {
  if (!TOKEN.test(String(token || ""))) return null;
  const hash = await sha256Hex(token);
  const row = await db.prepare("SELECT email, pick, choices, device, status, expires_at, created_at FROM email_link_logins WHERE link_hash = ?")
    .bind(hash).first().catch(() => null);
  return row ? { ...row, link_hash: hash } : null;
}

/** 确认页数据：不回 pick */
export async function linkInfo(db, token, now = Date.now()) {
  const row = await rowByLink(db, token);
  if (!row || row.status !== "pending" || row.expires_at < now) return { state: row?.status === "approved" || row?.status === "used" ? "done" : "expired" };
  const email = row.email.replace(/^(.).*?(@.*)$/, "$1***$2");
  return { state: "pending", choices: JSON.parse(row.choices), device: shownDevice(row.device), createdAt: row.created_at, email };
}

export async function confirmLink(db, token, pick, now = Date.now()) {
  const row = await rowByLink(db, token);
  if (!row || row.status !== "pending" || row.expires_at < now) return "expired";
  const right = Number(pick) === row.pick;
  const res = await db.prepare("UPDATE email_link_logins SET status = ? WHERE link_hash = ? AND status = 'pending'")
    .bind(right ? "approved" : "void", row.link_hash).run();
  if ((res.meta?.changes ?? 0) !== 1) return "expired";
  return right ? "ok" : "wrong";
}

/** 原窗口轮询：approved → used，返回邮箱；否则 'pending' | 'expired' */
export async function pollLink(db, pendingId, now = Date.now()) {
  if (!TOKEN.test(String(pendingId || ""))) return "expired";
  const hash = await sha256Hex(pendingId);
  const row = await db.prepare("SELECT email, status, expires_at FROM email_link_logins WHERE pending_hash = ?")
    .bind(hash).first().catch(() => null);
  if (!row || row.expires_at < now) return "expired";
  if (row.status === "pending") return "pending";
  if (row.status !== "approved") return "expired";
  const res = await db.prepare("UPDATE email_link_logins SET status = 'used' WHERE pending_hash = ? AND status = 'approved'").bind(hash).run();
  return (res.meta?.changes ?? 0) === 1 ? { email: row.email } : "expired";
}

export function renderConfirmPage() {
  const html = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<title>OpenBizBooks</title>
<style>
:root{color-scheme:light dark;--bg:#F7F8F7;--card:#FFFFFF;--ink:#17191C;--muted:#5E646B;--line:#E3E6E4;--accent:#0E7660;--ok:#067647;--err:#B42318}
@media (prefers-color-scheme:dark){:root{--bg:#121514;--card:#1B1F1E;--ink:#F1F3F2;--muted:#9CA3A0;--line:#2B312F;--accent:#2BB894;--ok:#32D583;--err:#F97066}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:420px;margin:48px auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px;text-align:center}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 16px;color:var(--muted)}
.nums{display:flex;gap:12px;justify-content:center;margin:20px 0}
.nums button{width:84px;height:84px;border-radius:16px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font-size:34px;font-weight:700;cursor:pointer}
.nums button:active{border-color:var(--accent)}
.meta{font-size:14px;word-break:break-all}.ok{color:var(--ok)}.err{color:var(--err)}
</style>
</head>
<body><main><div class="card" id="box"><p id="msg"></p></div></main>
<script>
const en=!/^zh/i.test(navigator.language||'');
const T=en?{load:'Loading…',title:'Sign in to OpenBizBooks',pick:'Tap the number shown on the screen where you are signing in.',
from:'Requested from ',ok:'Confirmed. Go back to the OpenBizBooks window — it signs in automatically.',
wrong:'That number did not match, so this sign-in was cancelled. Start again from OpenBizBooks.',
gone:'This link has expired or was already used. Start again from OpenBizBooks.',done:'Already confirmed.',fail:'Something went wrong. Please try again.'}
:{load:'正在打开…',title:'登录 OpenBizBooks',pick:'点一下和你登录那个屏幕上一样的数字。',from:'发起登录：',
ok:'已确认。回到 OpenBizBooks 窗口，会自动登进。',wrong:'数字不对，这次登录已作废。请回到 OpenBizBooks 重新发起。',
gone:'这个链接已过期或已用过。请回到 OpenBizBooks 重新发起。',done:'已经确认过了。',fail:'出了点问题，请再试一次。'};
const box=document.getElementById('box');document.getElementById('msg').textContent=T.load;
const token=(new URLSearchParams(location.hash.slice(1))).get('t')||'';
history.replaceState(null,'',location.pathname);
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return r.json().catch(()=>({}))}
function say(text,cls){box.replaceChildren();const p=document.createElement('p');p.textContent=text;if(cls)p.className=cls;box.append(p)}
async function choose(n){const j=await post('/v1/auth/link-confirm',{token,pick:n}).catch(()=>({}));
if(j.result==='ok')say(T.ok,'ok');else if(j.result==='wrong')say(T.wrong,'err');else if(j.result==='expired')say(T.gone,'err');else say(T.fail,'err')}
(async()=>{const j=await post('/v1/auth/link-info',{token}).catch(()=>({}));
if(j.state==='done')return say(T.done,'ok');if(j.state!=='pending')return say(T.gone,'err');
box.replaceChildren();const h=document.createElement('h1');h.textContent=T.title;const p=document.createElement('p');p.textContent=T.pick;
const nums=document.createElement('div');nums.className='nums';
for(const n of j.choices){const b=document.createElement('button');b.type='button';b.textContent=String(n);
b.onclick=()=>{nums.querySelectorAll('button').forEach(x=>x.disabled=true);choose(n)};nums.append(b)}
const meta=document.createElement('p');meta.className='meta';
meta.textContent=j.email+' · '+T.from+(j.device||'—')+' · '+new Date(j.createdAt).toLocaleTimeString();
box.append(h,p,nums,meta)})();
</script>
</body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}
