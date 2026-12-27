// 用途：发票真发送回归——老板确认门槛、发信身份、幂等、分享链接打开、webhook 状态机。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createLocalD1 } from "./local-env.mjs";
import {
  handleInvoiceDeliveryRoutes, handleInvoiceSharePage, handleResendWebhook, senderIdentity,
} from "../src/invoice_delivery.js";

const schema = fs.readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const session = { user_id: "usr_owner", email: "owner@example.ca" };

function mockEnv(extra = {}) {
  const sent = [];
  return {
    sent,
    env: {
      DB: createLocalD1(schema),
      FROM_EMAIL_ADDRESS: "noreply@auth.example.ca",
      EMAIL: { send: async (msg) => { sent.push(msg); return { messageId: "cf_123" }; } },
      ...extra,
    },
  };
}
const req = (path, body, method = "POST") => new Request(`https://cloud.example.ca${path}`, {
  method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
});
const sendBody = (over = {}) => ({
  confirm: true, bookId: "b1", docId: "doc1", docNumber: "INV-1", to: "client@example.ca",
  subject: "Invoice INV-1", text: "Hello, invoice attached.", snapshotHtml: "<h1>Invoice INV-1</h1>",
  businessName: "Sample Kitchen Co", idempotencyKey: "k1", ...over,
});

test("send requires owner confirmation; nothing sent without it", async () => {
  const { env, sent } = mockEnv();
  const res = await handleInvoiceDeliveryRoutes(req("/v1/invoices/send", sendBody({ confirm: false })), env, "/v1/invoices/send", session);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "CONFIRM_REQUIRED");
  assert.equal(sent.length, 0);
});

test("confirmed send goes via provider, reply-to is owner, state sent, share link included, no payment link", async () => {
  const { env, sent } = mockEnv();
  const res = await handleInvoiceDeliveryRoutes(req("/v1/invoices/send", sendBody()), env, "/v1/invoices/send", session);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.delivery.state, "sent");
  assert.equal(body.delivery.provider, "cloudflare-email");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].from.name, "Sample Kitchen Co");
  assert.equal(sent[0].replyTo, "owner@example.ca");
  assert.match(sent[0].text, /View invoice online: https:\/\/cloud\.example\.ca\/i\/[0-9a-f]+/);
  assert.doesNotMatch(sent[0].text + sent[0].html, /stripe|pay now|payment link/i);
  assert.equal(sent[0].attachments[0].filename, "INV-1.html");
});

test("idempotent resend does not send twice; same key different params conflicts", async () => {
  const { env, sent } = mockEnv();
  await handleInvoiceDeliveryRoutes(req("/v1/invoices/send", sendBody()), env, "/v1/invoices/send", session);
  const again = await handleInvoiceDeliveryRoutes(req("/v1/invoices/send", sendBody()), env, "/v1/invoices/send", session);
  assert.equal((await again.json()).duplicate, true);
  assert.equal(sent.length, 1);
  const conflict = await handleInvoiceDeliveryRoutes(req("/v1/invoices/send", sendBody({ to: "other@example.ca" })), env, "/v1/invoices/send", session);
  assert.equal(conflict.status, 409);
  assert.equal(sent.length, 1);
});

test("sender settings: unverified custom domain rejected, verified domain used", async () => {
  const { env } = mockEnv({ VERIFIED_SEND_DOMAINS: "joshkitchen.example" });
  const bad = await handleInvoiceDeliveryRoutes(req("/v1/invoices/sender", { bookId: "b1", customFrom: "invoices@random.example" }, "PUT"), env, "/v1/invoices/sender", session);
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "DOMAIN_NOT_VERIFIED");
  const good = await handleInvoiceDeliveryRoutes(req("/v1/invoices/sender", { bookId: "b1", senderName: "Sample Kitchen Co", replyTo: "josh@example.ca", customFrom: "invoices@joshkitchen.example" }, "PUT"), env, "/v1/invoices/sender", session);
  const view = await good.json();
  assert.equal(view.effectiveFrom, "invoices@joshkitchen.example");
  assert.equal(view.customDomainActive, true);
  assert.equal(senderIdentity(env, null, { ownerEmail: "o@example.ca" }).fromEmail, "noreply@auth.example.ca");
});

test("share link page records real views, revoke and expiry are honest", async () => {
  const { env } = mockEnv();
  const created = await (await handleInvoiceDeliveryRoutes(
    req("/v1/invoices/share", { bookId: "b1", docId: "doc1", docNumber: "INV-1", snapshotHtml: "<h1>INV-1</h1>" }),
    env, "/v1/invoices/share", session)).json();
  const token = created.shareUrl.split("/i/")[1];
  const page = await handleInvoiceSharePage(new Request(`https://cloud.example.ca/i/${token}`, { headers: { "User-Agent": "Mozilla/5.0" } }), env, `/i/${token}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /INV-1/);
  const list = await (await handleInvoiceDeliveryRoutes(req("/v1/invoices/deliveries?bookId=b1", null, "GET"), env, "/v1/invoices/deliveries", session)).json();
  assert.equal(list.shareLinks[0].viewCount, 1);
  await handleInvoiceDeliveryRoutes(req(`/v1/invoices/share/${created.shareId}`, null, "DELETE"), env, `/v1/invoices/share/${created.shareId}`, session);
  const gone = await handleInvoiceSharePage(new Request(`https://cloud.example.ca/i/${token}`), env, `/i/${token}`);
  assert.equal(gone.status, 404);
});

test("resend webhook: unconfigured is 503, bad signature 401, signed events advance state monotonically", async () => {
  const { env } = mockEnv();
  const unconf = await handleResendWebhook(req("/v1/webhooks/resend", { type: "email.delivered" }), env, "/v1/webhooks/resend");
  assert.equal(unconf.status, 503);

  const secretBytes = new Uint8Array(32).fill(7);
  const secret = "whsec_" + Buffer.from(secretBytes).toString("base64");
  env.RESEND_WEBHOOK_SECRET = secret;
  // seed a delivery with provider id
  await handleInvoiceDeliveryRoutes(req("/v1/invoices/send", sendBody()), env, "/v1/invoices/send", session);
  await env.DB.prepare("UPDATE invoice_deliveries SET provider = 'resend', provider_id = 're_1'").run();

  async function signedEvent(type) {
    const raw = JSON.stringify({ type, data: { email_id: "re_1" } });
    const id = "msg_1", ts = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${raw}`));
    const sig = Buffer.from(mac).toString("base64");
    return new Request("https://cloud.example.ca/v1/webhooks/resend", {
      method: "POST", body: raw,
      headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
    });
  }
  const bad = await handleResendWebhook(new Request("https://cloud.example.ca/v1/webhooks/resend", {
    method: "POST", body: "{}", headers: { "svix-id": "m", "svix-timestamp": String(Math.floor(Date.now() / 1000)), "svix-signature": "v1,bad" },
  }), env, "/v1/webhooks/resend");
  assert.equal(bad.status, 401);
  assert.equal((await (await handleResendWebhook(await signedEvent("email.delivered"), env, "/v1/webhooks/resend")).json()).state, "delivered");
  assert.equal((await (await handleResendWebhook(await signedEvent("email.opened"), env, "/v1/webhooks/resend")).json()).state, "opened");
  // late delivered event must not downgrade opened
  assert.equal((await (await handleResendWebhook(await signedEvent("email.delivered"), env, "/v1/webhooks/resend")).json()).state, "opened");
});

test("no email channel configured fails honestly, delivery recorded failed", async () => {
  const env = { DB: createLocalD1(schema), FROM_EMAIL_ADDRESS: "noreply@auth.example.ca" };
  const res = await handleInvoiceDeliveryRoutes(req("/v1/invoices/send", sendBody()), env, "/v1/invoices/send", session);
  assert.equal(res.status, 503);
  const list = await (await handleInvoiceDeliveryRoutes(req("/v1/invoices/deliveries?bookId=b1", null, "GET"), env, "/v1/invoices/deliveries", session)).json();
  assert.equal(list.deliveries[0].state, "failed");
});
