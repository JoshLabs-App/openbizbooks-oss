#!/usr/bin/env node
// 用途：全自动上传 AAB、更新双语商店文案/图标/截图并提交 Google Play Production 审核。
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";

dns.setDefaultResultOrder("ipv4first");

const ROOT = path.resolve(import.meta.dirname, "..");
const PACKAGE = "ca.joshmoney.app";
const META_ROOT = path.join(ROOT, "store/metadata/android");
const LOCALES = ["en-US", "zh-CN"];
const VERSION_NAME = process.env.PLAY_VERSION_NAME?.trim() || "3.0.0";
const VERSION_CODE = Number(process.env.PLAY_VERSION_CODE?.trim() || "43");
// 轨道：production（默认）/ internal / alpha（封闭测试）/ beta。PLAY_SKIP_LISTINGS=1 时不动商店文案和截图（测试轨道用）。
const TRACK = process.env.PLAY_TRACK?.trim() || "production";
const SKIP_LISTINGS = process.env.PLAY_SKIP_LISTINGS?.trim() === "1";
const AAB_PATH =
  process.env.ANDROID_AAB_PATH?.trim() ||
  path.join(ROOT, `dist/mobile/openbizbooks-play-${VERSION_NAME}-${VERSION_CODE}.aab`);
const KEY_PATH =
  process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH?.trim() ||
  "/Users/joshua/Desktop/APP/圣经项目/01AskBible/AA/askbibleme-6e637caa2ceb.json";

const IMAGE_DIRS = [
  ["phoneScreenshots", 8],
  ["sevenInchScreenshots", 8],
  ["tenInchScreenshots", 8],
];

const readMeta = (locale, file) => fs.readFileSync(path.join(META_ROOT, locale, file), "utf8").trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpsRequest(method, urlStr, { headers = {}, body, timeout = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const reqHeaders = { ...headers };
    if (body !== undefined && !reqHeaders["Content-Length"]) {
      reqHeaders["Content-Length"] = String(Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body));
    }
    const req = https.request(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method, headers: reqHeaders, timeout, family: 4 },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, text });
        });
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error(`HTTPS timeout (${method} ${u.pathname})`), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function httpsWithRetry(label, method, urlStr, opts, maxAttempts = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await httpsRequest(method, urlStr, opts);
      if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
        console.log(`-> Retry ${attempt}/${maxAttempts - 1} (${label}): HTTP ${res.status}`);
        await sleep(2000 * attempt);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts) throw err;
      console.log(`-> Retry ${attempt}/${maxAttempts - 1} (${label}): ${err.code || err.message}`);
      await sleep(2000 * attempt);
    }
  }
  throw lastErr;
}

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const c = Buffer.from(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: sa.token_uri,
      iat: now,
      exp: now + 3600,
    }),
  ).toString("base64url");
  const s = crypto.createSign("RSA-SHA256").update(`${h}.${c}`).sign(sa.private_key, "base64url");
  const body = `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${h}.${c}.${s}`;
  const res = await httpsWithRetry("oauth", "POST", sa.token_uri, {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    timeout: 45_000,
  });
  const json = JSON.parse(res.text || "{}");
  if (!json.access_token) throw new Error(`Play OAuth failed (${res.status}): ${res.text.slice(0, 500)}`);
  return json.access_token;
}

async function api(token, method, url, body, contentType) {
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  let timeout = 60_000;
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) {
      headers["Content-Type"] = contentType || "application/octet-stream";
      payload = body;
      timeout = 180_000;
    } else {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
  }
  const res = await httpsWithRetry(`${method} ${new URL(url).pathname}`, method, url, { headers, body: payload, timeout });
  let json;
  try {
    json = res.text ? JSON.parse(res.text) : {};
  } catch {
    json = { raw: res.text };
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${method} ${url} -> ${res.status}: ${res.text.slice(0, 700)}`);
  }
  return json;
}

async function main() {
  const LISTINGS_ONLY = process.argv.includes("--listings-only");
  if (!fs.existsSync(KEY_PATH)) throw new Error(`Missing Play SA key: ${KEY_PATH}`);
  if (!LISTINGS_ONLY && !fs.existsSync(AAB_PATH)) throw new Error(`Missing AAB: ${AAB_PATH}`);

  const sa = JSON.parse(fs.readFileSync(KEY_PATH, "utf8"));
  const token = await getAccessToken(sa);
  const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}`;

  const edit = await api(token, "POST", `${base}/edits`, {});
  const editId = edit.id;
  console.log(`-> Play Edit ${editId}`);
  const editUrl = (p) => `${base}/edits/${editId}${p}`;

  if (!LISTINGS_ONLY) {
    // 1. Upload AAB
    const aabBuf = fs.readFileSync(AAB_PATH);
    const bundleRes = await api(
      token,
      "POST",
      `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE}/edits/${editId}/bundles?uploadType=media`,
      aabBuf,
      "application/octet-stream",
    );
    console.log(`-> Uploaded AAB versionCode=${bundleRes.versionCode} (${(aabBuf.length / 1024 / 1024).toFixed(2)} MiB)`);

    // 2. Update production track
    const releaseNotes = LOCALES.map((lang) => ({
      language: lang,
      text: readMeta(lang, `changelogs/${VERSION_CODE}.txt`),
    }));
    await api(token, "PUT", editUrl(`/tracks/${TRACK}`), {
      track: TRACK,
      releases: [
        {
          name: VERSION_NAME,
          versionCodes: [String(VERSION_CODE)],
          status: "completed",
          releaseNotes,
        },
      ],
    });
    console.log(`-> Updated ${TRACK} track to ${VERSION_NAME} (${VERSION_CODE})`);
  }

  // 3. Update listings + images
  if (!SKIP_LISTINGS) {
  for (const locale of LOCALES) {
    await api(token, "PUT", editUrl(`/listings/${locale}`), {
      title: readMeta(locale, "title.txt"),
      shortDescription: readMeta(locale, "short_description.txt"),
      fullDescription: readMeta(locale, "full_description.txt"),
    });
    console.log(`-> Updated listing text (${locale})`);

    const imgBase = path.join(META_ROOT, locale, "images");
    for (const single of [
      ["icon", "icon.png"],
      ["featureGraphic", "featureGraphic.png"],
    ]) {
      const fp = path.join(imgBase, single[1]);
      if (!fs.existsSync(fp)) continue;
      await api(token, "DELETE", editUrl(`/listings/${locale}/${single[0]}`)).catch(() => {});
      await api(
        token,
        "POST",
        `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE}/edits/${editId}/listings/${locale}/${single[0]}?uploadType=media`,
        fs.readFileSync(fp),
        "image/png",
      );
      console.log(`-> Uploaded ${locale}/${single[0]}`);
    }

    for (const [dirName, limit] of IMAGE_DIRS) {
      const dir = path.join(imgBase, dirName);
      if (!fs.existsSync(dir)) continue;
      await api(token, "DELETE", editUrl(`/listings/${locale}/${dirName}`)).catch(() => {});
      const files = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).sort().slice(0, limit);
      for (const f of files) {
        await api(
          token,
          "POST",
          `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE}/edits/${editId}/listings/${locale}/${dirName}?uploadType=media`,
          fs.readFileSync(path.join(dir, f)),
          "image/png",
        );
      }
      console.log(`-> Uploaded ${files.length} ${locale}/${dirName}`);
    }
  }

  }

  // 4. Commit edit
  const committed = await api(token, "POST", editUrl(":commit"));
  console.log(`-> Committed Play Edit ${committed.id} successfully!`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
