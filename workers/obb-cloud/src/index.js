// 用途：Cloudflare Worker 顶层请求路由分发、健康检查、L1 评测门禁与 Android R2 自升级静态分发入口。

import { authenticate, createDeviceSession, handleAuthedDeviceRoutes, handlePublicAuthRoutes } from "./auth.js";
import { handleBizAgentRoutes } from "./biz_agent.js";
import { handleAiIntent, handleCloudRoutes, handleCpaPublicRoutes, handleMcp } from "./cloud.js";
import { json, randomHex, timingSafeEqualStr } from "./http.js";
import { handleOwnerMetrics, handleOwnerPendingResolve } from "./owner_metrics.js";
import { handleSyncAndBookRoutes } from "./sync.js";
import { handleConnectionRoutes, handleOauthPublicRoutes, isMcpConnectionToken } from "./oauth.js";
import { handleProposalEventRoutes } from "./proposal_events.js";
import { handleTrustRoutes } from "./trust_policy.js";
import { handleCpaFileRoute, handleOwnerFileRoutes, handleSignedFileUpload } from "./file_intake.js";
import { handleFunnelRoutes } from "./funnel.js";
import { handleEntitlementRoutes } from "./entitlements.js";
import { handleInvoiceDeliveryRoutes, handleInvoiceSharePage, handleResendWebhook } from "./invoice_delivery.js";

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return json({ ok: true });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // OAuth 2.1 发现/注册/授权/token（公开端点，授权页内再做邮箱验证）
      const oauthRes = await handleOauthPublicRoutes(request, env, path);
      if (oauthRes) return oauthRes;

      if (path === "/mcp") {
        return handleMcp(request, env, { authenticate, createDeviceSession, randomHex, waitUntil: ctx?.waitUntil ? (p) => ctx.waitUntil(p) : undefined });
      }

      // MCP 文件接入签名上传（一次性令牌，令牌本身即授权，见 file_intake.js）
      const signedUpload = await handleSignedFileUpload(request, env, path);
      if (signedUpload) return signedUpload;

      // 授权会计凭 CPA 分享链接读原文件（只读、账本匹配）
      const cpaFile = await handleCpaFileRoute(request, env, path);
      if (cpaFile) return cpaFile;

      // 发票分享页（公开令牌链接，只展示快照）+ 邮件服务商事件 webhook（签名校验）
      const sharePage = await handleInvoiceSharePage(request, env, path);
      if (sharePage) return sharePage;
      const resendHook = await handleResendWebhook(request, env, path);
      if (resendHook) return resendHook;

      if (path.startsWith("/cpa/")) {
        const cpaRes = await handleCpaPublicRoutes(request, env, path);
        if (cpaRes) return cpaRes;
      }

      if (path === "/v1/health" && request.method === "GET") {
        return json({ ok: true, service: "obb-cloud", mode: "single-user-d1" });
      }

      if (path === "/api/owner/metrics" && request.method === "GET") {
        return handleOwnerMetrics(request, env, url);
      }

      if (path === "/api/owner/pending/resolve" && request.method === "POST") {
        return handleOwnerPendingResolve(request, env);
      }

      // CI-only L1 model accuracy gate (scripts/ai-eval.mjs --target cloud): dedicated EVAL_TOKEN
      if (path === "/v1/eval/ai-intent" && request.method === "POST") {
        const evalToken = String(env.EVAL_TOKEN || "");
        const authHdr = request.headers.get("Authorization") || "";
        const supplied = authHdr.startsWith("Bearer ") ? authHdr.slice(7).trim() : "";
        if (!evalToken || !supplied || !timingSafeEqualStr(supplied, evalToken)) {
          return json({ error: "Unauthorized" }, 401);
        }
        return handleAiIntent(request, env, { user_id: "eval-ci" });
      }

      // App self-update (Android sideload): version manifest + APK from R2 `releases/android/`.
      if (path === "/v1/app/android/latest" && request.method === "GET") {
        const obj = await env.BOOKS.get("releases/android/latest.json");
        if (!obj) return json({ versionCode: 0 });
        const res = json(JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())));
        res.headers.set("Cache-Control", "no-cache");
        return res;
      }
      const apk = path.match(/^\/v1\/app\/android\/(obb-\d{1,9}\.apk)$/);
      if (apk && request.method === "GET") {
        const obj = await env.BOOKS.get(`releases/android/${apk[1]}`);
        if (obj) {
          return new Response(obj.body ?? (await obj.arrayBuffer()), {
            headers: {
              "Content-Type": "application/vnd.android.package-archive",
              "Cache-Control": "public, max-age=31536000, immutable",
            },
          });
        }
        const latestObj = await env.BOOKS.get("releases/android/latest.json");
        if (latestObj) {
          const meta = JSON.parse(new TextDecoder().decode(await latestObj.arrayBuffer()));
          if (
            meta?.file === apk[1] &&
            typeof meta?.downloadUrl === "string" &&
            meta.downloadUrl.startsWith("https://github.com/JoshLabs-App/")
          ) {
            const upstream = await fetch(meta.downloadUrl, { redirect: "follow" });
            if (upstream.ok) {
              return new Response(upstream.body, {
                status: 200,
                headers: {
                  "Content-Type": "application/vnd.android.package-archive",
                  "Cache-Control": "public, max-age=31536000, immutable",
                },
              });
            }
          }
        }
        return json({ error: "not found" }, 404);
      }

      if (path.startsWith("/modules/") && request.method === "GET" && env.ASSETS) {
        const assetUrl = new URL(request.url);
        assetUrl.pathname = path.slice("/modules".length) || "/catalog.json";
        return env.ASSETS.fetch(new Request(assetUrl.toString(), request));
      }

      const funnelRes = await handleFunnelRoutes(request, env, path);
      if (funnelRes) return funnelRes;

      const publicAuth = await handlePublicAuthRoutes(request, env, path);
      if (publicAuth) return publicAuth;

      const session = await authenticate(request, env);
      if (!session) {
        // OAuth/静态连接 token 不是老板会话：明确 403 说明只能走 /mcp（D-312）
        if (await isMcpConnectionToken(request, env)) {
          return json({
            error: "This connector token only works with the /mcp endpoint (read the ledger and propose entries for the owner to confirm).",
            code: "MCP_TOKEN_SCOPE",
            recoveryHint: "Use the MCP URL with this token. Account, sync, backup, device and token management need the owner signed in inside the OpenBizBooks app.",
          }, 403);
        }
        return json({ error: "Unauthorized" }, 401);
      }

      // 外部 AI 连接器令牌（platform=mcp）只能走 /mcp：读账 + 提交待确认卡。
      // 备份覆盖、同步推送、删账本/账号、铸新令牌、看/踢设备一律拒绝（D-312）。
      if (session.platform === "mcp") {
        return json({
          error: "This connector token only works with the /mcp endpoint (read the ledger and propose entries for the owner to confirm).",
          code: "MCP_TOKEN_SCOPE",
          recoveryHint: "Use the MCP URL with this token. Account, sync, backup, device and token management need the owner signed in inside the OpenBizBooks app.",
        }, 403);
      }

      const entRes = await handleEntitlementRoutes(request, env, path, session);
      if (entRes) return entRes;

      const connRes = await handleConnectionRoutes(request, env, path, session);
      if (connRes) return connRes;

      // P1 信任策略：老板专属（外部连接令牌上面已被挡，只剩老板会话能到这里）
      const trustRes = await handleTrustRoutes(request, env, path, session);
      if (trustRes) return trustRes;

      // MCP 文件收件箱（老板专属：列表/看原图/重试/删除/保留设置）
      const fileRes = await handleOwnerFileRoutes(request, env, path, session);
      if (fileRes) return fileRes;

      // 发票真发送/分享链接/发信身份（老板专属，对外发送每次老板确认）
      const invoiceRes = await handleInvoiceDeliveryRoutes(request, env, path, session);
      if (invoiceRes) return invoiceRes;

      const eventRes = await handleProposalEventRoutes(request, env, path, session, {
        waitUntil: ctx?.waitUntil ? (p) => ctx.waitUntil(p) : undefined,
      });
      if (eventRes) return eventRes;

      const deviceRes = await handleAuthedDeviceRoutes(request, env, path, session);
      if (deviceRes) return deviceRes;

      const syncRes = await handleSyncAndBookRoutes(request, env, url, path, session);
      if (syncRes) return syncRes;

      const agentRes = await handleBizAgentRoutes(request, env, path, session);
      if (agentRes) return agentRes;

      const cloud = await handleCloudRoutes(request, env, path, session, {
        createDeviceSession,
        randomHex,
        waitUntil: ctx?.waitUntil ? (p) => ctx.waitUntil(p) : undefined,
      });
      if (cloud) return cloud;

      return json({ error: "Not Found" }, 404);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  },
};
