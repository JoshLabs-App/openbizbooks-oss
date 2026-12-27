#!/usr/bin/env node
// 用途：确保本机存在 ca.joshmoney.app 的 App Store Provisioning Profile 与分发证书。
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const IOS_DIR = path.join(ROOT, "apps/ios");
const SIGNING_DIR = path.join(IOS_DIR, ".local-signing");
const BUNDLE_ID = process.env.IOS_BUNDLE_ID?.trim() || "ca.joshmoney.app";
const TEAM_ID = process.env.IOS_TEAM_ID?.trim() || "AJ2998VZH6";
const ASC_API_KEY_ID = process.env.ASC_API_KEY_ID?.trim() || "9HDA27WY8C";
const ASC_API_KEY_ISSUER_ID =
  process.env.ASC_API_KEY_ISSUER_ID?.trim() || "a56f0624-e4a4-438d-be5d-92403dd9969b";
const ASC_API_KEY_PATH =
  process.env.ASC_API_KEY_PATH?.trim() ||
  "/Users/joshua/Desktop/APP/00/apple/AuthKey_9HDA27WY8C.p8";

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

function ascToken() {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: ASC_API_KEY_ID, typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(
    JSON.stringify({
      iss: ASC_API_KEY_ISSUER_ID,
      iat: now,
      exp: now + 1200,
      aud: "appstoreconnect-v1",
    }),
  );
  const data = `${header}.${payload}`;
  const key = fs.readFileSync(ASC_API_KEY_PATH, "utf8");
  const sig = crypto.sign("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" });
  return `${data}.${sig.toString("base64url")}`;
}

function ascRequest(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      `https://api.appstoreconnect.apple.com${apiPath}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${ascToken()}`,
          "Content-Type": "application/json",
        },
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
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function fail(label, res) {
  throw new Error(`${label} -> ${res.status}: ${(res.raw || "").slice(0, 600)}`);
}

function localDistCertSerials() {
  const out = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  const hasDist = /Apple Distribution:\s+ruiyan zeng\s+\(AJ2998VZH6\)/.test(out);
  if (!hasDist) throw new Error("Missing local Apple Distribution certificate for AJ2998VZH6");
  const pem = execFileSync("security", ["find-certificate", "-a", "-c", "Apple Distribution", "-p"], { encoding: "utf8" });
  const certs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
  const serials = new Set();
  for (const c of certs) {
    const x = new crypto.X509Certificate(c);
    serials.add(x.serialNumber.replace(/^0+/, "").toUpperCase());
  }
  return serials;
}

async function main() {
  if (!fs.existsSync(ASC_API_KEY_PATH)) throw new Error(`Missing ASC key: ${ASC_API_KEY_PATH}`);
  fs.mkdirSync(SIGNING_DIR, { recursive: true });
  const localSerials = localDistCertSerials();

  const certRes = await ascRequest("GET", "/v1/certificates?filter[certificateType]=DISTRIBUTION,IOS_DISTRIBUTION&limit=50");
  if (certRes.status !== 200) fail("list certificates", certRes);
  const matchingCerts = (certRes.body?.data || []).filter((c) => {
    const ser = String(c.attributes?.serialNumber || "").replace(/^0+/, "").toUpperCase();
    return localSerials.has(ser);
  });
  if (!matchingCerts.length) throw new Error("No matching local Apple Distribution certificate found in App Store Connect");
  const distCert = matchingCerts[0];

  const bidRes = await ascRequest("GET", `/v1/bundleIds?filter[identifier]=${encodeURIComponent(BUNDLE_ID)}&limit=10`);
  if (bidRes.status !== 200) fail("list bundleIds", bidRes);
  const bid = (bidRes.body?.data || []).find((b) => b.attributes?.identifier === BUNDLE_ID);
  if (!bid) throw new Error(`Bundle ID not found in ASC: ${BUNDLE_ID}`);

  const profRes = await ascRequest(
    "GET",
    `/v1/profiles?filter[profileType]=IOS_APP_STORE&filter[profileState]=ACTIVE&limit=50&include=bundleId,certificates`,
  );
  if (profRes.status !== 200) fail("list profiles", profRes);

  const includedBundleById = new Map();
  for (const inc of profRes.body?.included || []) {
    if (inc.type === "bundleIds") includedBundleById.set(inc.id, inc.attributes?.identifier);
  }

  let profile = (profRes.body?.data || []).find((p) => {
    const bRef = p.relationships?.bundleId?.data?.id;
    const certs = p.relationships?.certificates?.data || [];
    return includedBundleById.get(bRef) === BUNDLE_ID && certs.some((c) => c.id === distCert.id);
  });

  if (!profile) {
    const name = `OpenBizBooks AppStore ${new Date().toISOString().slice(0, 10)}`;
    const createRes = await ascRequest("POST", "/v1/profiles", {
      data: {
        type: "profiles",
        attributes: { name, profileType: "IOS_APP_STORE" },
        relationships: {
          bundleId: { data: { type: "bundleIds", id: bid.id } },
          certificates: { data: [{ type: "certificates", id: distCert.id }] },
        },
      },
    });
    if (createRes.status !== 201) fail("create profile", createRes);
    profile = createRes.body?.data;
    console.log(`-> Created App Store profile: ${profile.attributes?.name}`);
  } else {
    console.log(`-> Reusing App Store profile: ${profile.attributes?.name}`);
  }

  const content = profile.attributes?.profileContent;
  const uuid = profile.attributes?.uuid;
  const profileName = profile.attributes?.name;
  if (!content || !uuid || !profileName) throw new Error("Profile missing content/uuid/name");

  const installDir = path.join(os.homedir(), "Library/MobileDevice/Provisioning Profiles");
  fs.mkdirSync(installDir, { recursive: true });
  const installPath = path.join(installDir, `${uuid}.mobileprovision`);
  fs.writeFileSync(installPath, Buffer.from(content, "base64"));

  const manifest = {
    bundleId: BUNDLE_ID,
    teamId: TEAM_ID,
    profileName,
    profileUuid: uuid,
    certificateId: distCert.id,
    certificateName: distCert.attributes?.name || "Apple Distribution",
    installedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(SIGNING_DIR, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`-> Installed profile ${uuid} (${profileName})`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
