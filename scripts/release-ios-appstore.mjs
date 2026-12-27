#!/usr/bin/env node
// 用途：全自动更新 App Store Connect 更名文案/截图并提交 OpenBizBooks 3.0.0 审核。
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const META_ROOT = path.join(ROOT, "store/metadata/ios");
const BUNDLE_ID = "ca.joshmoney.app";
const TARGET_VERSION = process.env.IOS_MARKETING_VERSION?.trim() || "3.0.0";
const TARGET_BUILD = process.env.IOS_BUILD_NUMBER?.trim() || "43";
// 审核通过后怎么发布：AFTER_APPROVAL = 自动发布；MANUAL = 等人手动点发布。
const RELEASE_TYPE = process.env.IOS_RELEASE_TYPE?.trim() || "AFTER_APPROVAL";
const LOCALES = ["en-CA", "zh-Hans"];
const SCREENSHOT_TYPES = ["APP_IPHONE_65", "APP_IPAD_PRO_3GEN_129"];

const ASC_API_KEY_ID = process.env.ASC_API_KEY_ID?.trim() || "9HDA27WY8C";
const ASC_API_KEY_ISSUER_ID =
  process.env.ASC_API_KEY_ISSUER_ID?.trim() || "a56f0624-e4a4-438d-be5d-92403dd9969b";
const ASC_API_KEY_PATH =
  process.env.ASC_API_KEY_PATH?.trim() ||
  "/Users/joshua/Desktop/APP/00/apple/AuthKey_9HDA27WY8C.p8";

const REVIEW_NOTES = [
  "OpenBizBooks 3.1 redesigns the interface around the in-app AI finance teammate (Bibi). No new permissions, purchases, or account requirements.",
  "",
  "App Review Demo Guide:",
  "1. No sign-in is required to test the full app. It launches directly into the offline workspace. Bottom bar: Today, Books, Hand to Bibi (center), Documents (invoices and payroll), and Taxes.",
  "2. Tap any action or dictate/enter a sample transaction (e.g. 'Home Depot 113') to review the owner-confirmation card before posting.",
  "3. Camera / Photo Library / Microphone / Speech Recognition / Face ID permissions are used strictly on-device when triggered by the user.",
  "4. Account & Cloud Data Deletion (Guideline 5.1.1(v)): When signed in, tap Settings / Account -> 'Delete account and cloud data' -> 'Confirm permanent deletion' to immediately delete the cloud account, sync logs, backups, and access tokens.",
  "5. This app was formerly named JoshMoney (same bundle ID). On first launch after updating, ledgers stored on the device by the previous version are read (read-only) and imported automatically once balances reconcile; users may also sign in with the same email to bring over cloud books.",
  "Support contact: hello@openbizbooks.com",
].join("\n");

function readMeta(locale, name) {
  const p = path.join(META_ROOT, locale, name);
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim() : "";
}

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

function ascToken() {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: ASC_API_KEY_ID, typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(
    JSON.stringify({ iss: ASC_API_KEY_ISSUER_ID, iat: now, exp: now + 1200, aud: "appstoreconnect-v1" }),
  );
  const data = `${header}.${payload}`;
  const sig = crypto.sign("sha256", Buffer.from(data), {
    key: fs.readFileSync(ASC_API_KEY_PATH, "utf8"),
    dsaEncoding: "ieee-p1363",
  });
  return `${data}.${sig.toString("base64url")}`;
}

function isRetryableNetErr(err) {
  const code = String(err?.code || err?.cause?.code || "");
  const msg = String(err?.message || "");
  return (
    ["ETIMEDOUT", "ECONNRESET", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(code) ||
    /ETIMEDOUT|ECONNRESET|socket hang up|timeout/i.test(msg)
  );
}

async function withRetry(label, fn, maxAttempts = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fn();
      if (res && typeof res.status === "number" && (res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
        await sleep(2000 * attempt);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (!isRetryableNetErr(err) || attempt >= maxAttempts) throw err;
      console.log(`-> Retry ${attempt}/${maxAttempts - 1} (${label}): ${err.message}`);
      await sleep(2000 * attempt);
    }
  }
  throw lastErr;
}

function ascRequest(method, apiPath, body) {
  return withRetry(`${method} ${apiPath}`, () => new Promise((resolve, reject) => {
    const req = https.request(
      `https://api.appstoreconnect.apple.com${apiPath}`,
      {
        method,
        timeout: 60_000,
        headers: { Authorization: `Bearer ${ascToken()}`, "Content-Type": "application/json" },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            parsed = raw;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, raw });
        });
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("ASC request timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  }));
}

function putChunk(op, chunk) {
  return withRetry(`PUT ${op.url}`, () => new Promise((resolve, reject) => {
    const u = new URL(op.url);
    const headers = {};
    for (const h of op.requestHeaders || []) headers[h.name] = h.value;
    if (!headers["Content-Length"]) headers["Content-Length"] = String(chunk.length);
    const req = https.request(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: op.method || "PUT", timeout: 90_000, headers },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode });
          else if (res.statusCode === 429 || res.statusCode >= 500) resolve({ status: res.statusCode });
          else reject(new Error(`putChunk ${res.statusCode}: ${raw.slice(0, 300)}`));
        });
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("putChunk timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
    req.write(chunk);
    req.end();
  }));
}

function fail(label, res) {
  throw new Error(`${label} -> ${res.status}: ${(res.raw || JSON.stringify(res.body) || "").slice(0, 800)}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findApp() {
  const res = await ascRequest("GET", `/v1/apps?filter[bundleId]=${encodeURIComponent(BUNDLE_ID)}&limit=1`);
  if (res.status !== 200) fail("findApp", res);
  const app = res.body?.data?.[0];
  if (!app) throw new Error(`App not found: ${BUNDLE_ID}`);
  return app;
}

async function ensureVersion(appId) {
  const res = await ascRequest("GET", `/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=20`);
  if (res.status !== 200) fail("list versions", res);
  const versions = res.body?.data ?? [];
  const existing = versions.find((v) => v.attributes?.versionString === TARGET_VERSION);
  if (existing) return existing;

  const open = versions.find((v) =>
    ["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "REJECTED", "METADATA_REJECTED"].includes(
      v.attributes?.appStoreState,
    ),
  );
  if (open) {
    const patch = await ascRequest("PATCH", `/v1/appStoreVersions/${open.id}`, {
      data: {
        type: "appStoreVersions",
        id: open.id,
        attributes: { versionString: TARGET_VERSION, releaseType: RELEASE_TYPE },
      },
    });
    if (patch.status === 200) return patch.body?.data;
  }

  const create = await ascRequest("POST", "/v1/appStoreVersions", {
    data: {
      type: "appStoreVersions",
      attributes: { platform: "IOS", versionString: TARGET_VERSION, releaseType: RELEASE_TYPE },
      relationships: { app: { data: { type: "apps", id: appId } } },
    },
  });
  if (create.status !== 201) fail("create version", create);
  return create.body?.data;
}

async function findEditableAppInfo(appId) {
  const res = await ascRequest("GET", `/v1/apps/${appId}/appInfos?limit=10`);
  if (res.status !== 200) fail("list appInfos", res);
  const infos = res.body?.data || [];
  return (
    infos.find((i) => i.attributes?.appStoreState === "PREPARE_FOR_SUBMISSION") ||
    infos.find((i) => i.attributes?.appStoreState !== "READY_FOR_SALE") ||
    infos[0]
  );
}

async function upsertAppInfoLoc(appInfoId, locale, attrs) {
  const list = await ascRequest(
    "GET",
    `/v1/appInfos/${appInfoId}/appInfoLocalizations?filter[locale]=${encodeURIComponent(locale)}&limit=1`,
  );
  if (list.status !== 200) fail("list appInfoLocalizations", list);
  const existing = list.body?.data?.[0];
  if (existing) {
    const res = await ascRequest("PATCH", `/v1/appInfoLocalizations/${existing.id}`, {
      data: { type: "appInfoLocalizations", id: existing.id, attributes: attrs },
    });
    if (res.status !== 200) {
      if (res.status === 409) {
        console.log(`-> AppInfo localization (${locale}) locked in current state (409), skipping unchanged update.`);
        return existing;
      }
      fail(`patch appInfoLoc ${locale}`, res);
    }
    return res.body?.data;
  }
  const res = await ascRequest("POST", "/v1/appInfoLocalizations", {
    data: {
      type: "appInfoLocalizations",
      attributes: { locale, ...attrs },
      relationships: { appInfo: { data: { type: "appInfos", id: appInfoId } } },
    },
  });
  if (res.status !== 201) fail(`create appInfoLoc ${locale}`, res);
  return res.body?.data;
}

async function upsertVersionLoc(versionId, locale, attrs) {
  const list = await ascRequest(
    "GET",
    `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?filter[locale]=${encodeURIComponent(locale)}&limit=1`,
  );
  if (list.status !== 200) fail("list version locs", list);
  const existing = list.body?.data?.[0];
  if (existing) {
    const res = await ascRequest("PATCH", `/v1/appStoreVersionLocalizations/${existing.id}`, {
      data: { type: "appStoreVersionLocalizations", id: existing.id, attributes: attrs },
    });
    if (res.status !== 200) fail(`patch version loc ${locale}`, res);
    return res.body?.data;
  }
  const res = await ascRequest("POST", "/v1/appStoreVersionLocalizations", {
    data: {
      type: "appStoreVersionLocalizations",
      attributes: { locale, ...attrs },
      relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: versionId } } },
    },
  });
  if (res.status !== 201) fail(`create version loc ${locale}`, res);
  return res.body?.data;
}

async function upsertReviewDetail(appId, versionId) {
  const get = await ascRequest("GET", `/v1/appStoreVersions/${versionId}/appStoreReviewDetail`);
  if (get.status === 200 && get.body?.data?.id) {
    const id = get.body.data.id;
    const res = await ascRequest("PATCH", `/v1/appStoreReviewDetails/${id}`, {
      data: {
        type: "appStoreReviewDetails",
        id,
        attributes: { demoAccountRequired: false, notes: REVIEW_NOTES },
      },
    });
    if (res.status !== 200) fail("patch review detail", res);
    console.log("-> Updated App Store Review Notes (preserved existing contact info)");
    return;
  }
  // Inherit real contact info from an existing version when creating a new review detail
  const vers = await ascRequest("GET", `/v1/apps/${appId}/appStoreVersions?filter[platform]=IOS&limit=10`);
  let inherited = {};
  for (const v of vers.body?.data || []) {
    if (v.id === versionId) continue;
    const prev = await ascRequest("GET", `/v1/appStoreVersions/${v.id}/appStoreReviewDetail`);
    const a = prev.body?.data?.attributes;
    if (prev.status === 200 && a?.contactEmail) {
      inherited = {
        contactFirstName: a.contactFirstName,
        contactLastName: a.contactLastName,
        contactEmail: a.contactEmail,
        contactPhone: a.contactPhone,
      };
      break;
    }
  }
  const attrs = { ...inherited, demoAccountRequired: false, notes: REVIEW_NOTES };
  const res = await ascRequest("POST", "/v1/appStoreReviewDetails", {
    data: {
      type: "appStoreReviewDetails",
      attributes: attrs,
      relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: versionId } } },
    },
  });
  if (res.status !== 201) fail("create review detail", res);
  console.log("-> Created App Store Review Notes (inherited real contact info)");
}

async function replaceScreenshots(locId, locale) {
  const setsRes = await ascRequest(
    "GET",
    `/v1/appStoreVersionLocalizations/${locId}/appScreenshotSets?include=appScreenshots&limit=20`,
  );
  if (setsRes.status !== 200) fail(`list screenshot sets ${locale}`, setsRes);

  const existingByType = new Map();
  for (const s of setsRes.body?.data || []) {
    existingByType.set(s.attributes?.screenshotDisplayType, s);
    // Clear all existing screenshots from every set (including old APP_IPHONE_61)
    for (const ref of s.relationships?.appScreenshots?.data || []) {
      await ascRequest("DELETE", `/v1/appScreenshots/${ref.id}`);
    }
    if (!SCREENSHOT_TYPES.includes(s.attributes?.screenshotDisplayType)) {
      await ascRequest("DELETE", `/v1/appScreenshotSets/${s.id}`);
    }
  }

  for (const displayType of SCREENSHOT_TYPES) {
    const dir = path.join(META_ROOT, locale, "screenshots", displayType);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).sort();
    if (!files.length) continue;

    let setObj = existingByType.get(displayType);
    if (!setObj) {
      const created = await ascRequest("POST", "/v1/appScreenshotSets", {
        data: {
          type: "appScreenshotSets",
          attributes: { screenshotDisplayType: displayType },
          relationships: { appStoreVersionLocalization: { data: { type: "appStoreVersionLocalizations", id: locId } } },
        },
      });
      if (created.status !== 201) fail(`create set ${locale}/${displayType}`, created);
      setObj = created.body?.data;
    }

    const uploadedIds = [];
    for (const file of files) {
      const fp = path.join(dir, file);
      const buf = fs.readFileSync(fp);
      const md5 = crypto.createHash("md5").update(buf).digest("hex");
      const reserve = await ascRequest("POST", "/v1/appScreenshots", {
        data: {
          type: "appScreenshots",
          attributes: { fileName: file, fileSize: buf.length },
          relationships: { appScreenshotSet: { data: { type: "appScreenshotSets", id: setObj.id } } },
        },
      });
      if (reserve.status !== 201) fail(`reserve screenshot ${file}`, reserve);
      const ss = reserve.body?.data;
      for (const op of ss.attributes?.uploadOperations || []) {
        const slice = buf.subarray(op.offset, op.offset + op.length);
        await putChunk(op, slice);
      }
      const commit = await ascRequest("PATCH", `/v1/appScreenshots/${ss.id}`, {
        data: {
          type: "appScreenshots",
          id: ss.id,
          attributes: { sourceFileChecksum: md5, uploaded: true },
        },
      });
      if (commit.status !== 200) fail(`commit screenshot ${file}`, commit);
      uploadedIds.push(ss.id);
    }

    // Wait until Apple processes screenshots
    for (const id of uploadedIds) {
      for (let i = 0; i < 30; i++) {
        const st = await ascRequest("GET", `/v1/appScreenshots/${id}`);
        const state = st.body?.data?.attributes?.assetDeliveryState?.state;
        if (state === "COMPLETE") break;
        if (state === "FAILED") {
          throw new Error(`Screenshot ${id} failed: ${JSON.stringify(st.body?.data?.attributes?.assetDeliveryState?.errors)}`);
        }
        await sleep(2000);
      }
    }
    console.log(`-> Uploaded ${uploadedIds.length} screenshots for ${locale}/${displayType}`);
  }
}

async function waitForBuild(appId) {
  const deadline = Date.now() + 25 * 60 * 1000;
  while (Date.now() < deadline) {
    const res = await ascRequest(
      "GET",
      `/v1/builds?filter[app]=${appId}&sort=-uploadedDate&limit=15&include=preReleaseVersion`,
    );
    if (res.status !== 200) fail("list builds", res);
    const pre = new Map((res.body?.included || []).map((i) => [i.id, i.attributes?.version]));
    const match = (res.body?.data || []).find((b) => {
      const mv = pre.get(b.relationships?.preReleaseVersion?.data?.id);
      return String(b.attributes?.version) === String(TARGET_BUILD) && mv === TARGET_VERSION && !b.attributes?.expired;
    });
    if (match) {
      const state = match.attributes?.processingState;
      console.log(`-> Build ${TARGET_VERSION} (${TARGET_BUILD}): ${state}`);
      if (state === "VALID") return match;
      if (state === "INVALID") throw new Error(`Build ${TARGET_BUILD} processing INVALID`);
    } else {
      console.log(`-> Waiting for build ${TARGET_VERSION} (${TARGET_BUILD}) to appear...`);
    }
    await sleep(20_000);
  }
  throw new Error(`Timed out waiting for build ${TARGET_VERSION} (${TARGET_BUILD})`);
}

async function submitForReview(appId, versionId) {
  const open = await ascRequest("GET", `/v1/apps/${appId}/reviewSubmissions?limit=10`);
  if (open.status !== 200) fail("list reviewSubmissions", open);
  const subs = open.body?.data || [];
  let sub = subs.find((s) => ["UNRESOLVED_ISSUES", "READY_FOR_REVIEW"].includes(s.attributes?.state));
  let subId = sub?.id;

  if (!subId) {
    const created = await ascRequest("POST", "/v1/reviewSubmissions", {
      data: {
        type: "reviewSubmissions",
        attributes: { platform: "IOS" },
        relationships: { app: { data: { type: "apps", id: appId } } },
      },
    });
    if (created.status !== 201) fail("create reviewSubmission", created);
    subId = created.body?.data?.id;
    const item = await ascRequest("POST", "/v1/reviewSubmissionItems", {
      data: {
        type: "reviewSubmissionItems",
        relationships: {
          reviewSubmission: { data: { type: "reviewSubmissions", id: subId } },
          appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
        },
      },
    });
    if (item.status !== 201) fail("add reviewSubmissionItem", item);
  }

  for (let i = 0; i < 10; i++) {
    const submit = await ascRequest("PATCH", `/v1/reviewSubmissions/${subId}`, {
      data: { type: "reviewSubmissions", id: subId, attributes: { submitted: true } },
    });
    if (submit.status === 200) {
      console.log(`-> Submitted App Store Review! submissionId=${subId}, state=${submit.body?.data?.attributes?.state}`);
      return subId;
    }
    console.log(`-> Review submission pending (${submit.status}): ${JSON.stringify(submit.body?.errors || submit.body).slice(0, 500)}`);
    await sleep(15_000);
  }
  throw new Error("Failed to finalize reviewSubmission");
}

async function main() {
  const app = await findApp();
  console.log(`-> App: ${app.attributes?.name} (${app.id})`);

  const version = await ensureVersion(app.id);
  console.log(`-> Version ${version.attributes?.versionString} [${version.attributes?.appStoreState}] (${version.id})`);

  const appInfo = await findEditableAppInfo(app.id);
  console.log(`-> AppInfo ${appInfo.id} [${appInfo.attributes?.appStoreState}]`);

  const vlocIds = new Map();
  for (const locale of LOCALES) {
    await upsertAppInfoLoc(appInfo.id, locale, {
      name: readMeta(locale, "name.txt"),
      subtitle: readMeta(locale, "subtitle.txt"),
      privacyPolicyUrl: "https://openbizbooks.com/privacy",
    });
    console.log(`-> Updated AppInfo localization (${locale})`);

    const baseAttrs = {
      description: readMeta(locale, "description.txt"),
      keywords: readMeta(locale, "keywords.txt").slice(0, 100),
      promotionalText: readMeta(locale, "promotional_text.txt"),
      supportUrl: "https://openbizbooks.com/support",
      marketingUrl: "https://openbizbooks.com",
    };
    let vloc;
    try {
      vloc = await upsertVersionLoc(version.id, locale, {
        ...baseAttrs,
        whatsNew: readMeta(locale, "release_notes.txt"),
      });
    } catch {
      vloc = await upsertVersionLoc(version.id, locale, baseAttrs);
    }
    vlocIds.set(locale, vloc.id);
    console.log(`-> Updated Version localization (${locale})`);

    await replaceScreenshots(vloc.id, locale);
  }

  await upsertReviewDetail(app.id, version.id);

  const build = await waitForBuild(app.id);
  const attach = await ascRequest("PATCH", `/v1/appStoreVersions/${version.id}`, {
    data: {
      type: "appStoreVersions",
      id: version.id,
      attributes: { releaseType: RELEASE_TYPE },
      relationships: { build: { data: { type: "builds", id: build.id } } },
    },
  });
  if (attach.status !== 200) fail("attach build", attach);
  console.log(`-> Attached build ${TARGET_BUILD} to version ${TARGET_VERSION}`);

  for (const locale of LOCALES) {
    const whatsNew = readMeta(locale, "release_notes.txt");
    if (whatsNew) {
      await upsertVersionLoc(version.id, locale, { whatsNew });
      console.log(`-> Confirmed whatsNew (${locale})`);
    }
  }

  await submitForReview(app.id, version.id);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
