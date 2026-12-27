// 用途：Cloudflare 生产环境绑定入口（注入 WASM 内核与五合一胶囊目录后转交 index.js，并承接 Email Routing 与每日定时晨报）。
// Production entry: binds the kernel WASM + capsule catalog (built by scripts/build-cloud.sh)
// into env, then delegates to the shared handler (which Node tests import directly).
import obbWasm from "../kernel/obb_core.wasm";
import capsules from "../kernel/capsules.json";
import app from "./index.js";
import { handleInboundEmail, runScheduledAgentMaintenance } from "./biz_agent.js";
import { processDueWebhookDeliveries } from "./proposal_events.js";
import { expireDueProposals } from "./proposal_lifecycle.js";
import { purgeExpiredFiles } from "./file_intake.js";

const withKernel = (env) => ({ ...env, OBB_WASM: obbWasm, OBB_CAPSULES: capsules });

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, withKernel(env), ctx);
  },
  async email(message, env, _ctx) {
    await handleInboundEmail(message, withKernel(env));
  },
  async scheduled(event, env, _ctx) {
    // P0-4：每 5 分钟补发到期的 Webhook 重试（批准状态变更不能等到第二天）。
    // P0-5：同频跑提案 TTL 扫描（过期置 expired + 发 proposal.expired + 清 180 天前终态）。
    if (event?.cron === "*/5 * * * *") {
      await expireDueProposals(env).catch(() => {});
      await processDueWebhookDeliveries(env).catch(() => {});
      return;
    }
    // Daily proactive housekeeping: purge expired OTPs, stale R2 temp attachments, and refresh morning briefs.
    const now = Date.now();
    const kEnv = withKernel(env);
    try {
      await env.DB.prepare("DELETE FROM otp_codes WHERE expires_at < ?").bind(now).run();
      await env.DB.prepare("DELETE FROM email_link_logins WHERE expires_at < ?").bind(now).run().catch(() => {});
      await env.DB.prepare("UPDATE evolution_issues SET status = 'open', updated_at = ? WHERE status = 'fixing' AND updated_at < ?")
        .bind(now, now - 2 * 3600 * 1000)
        .run();
      await runScheduledAgentMaintenance(kEnv);
      await purgeExpiredFiles(env).catch(() => {});
      await expireDueProposals(env).catch(() => {});
      await processDueWebhookDeliveries(env).catch(() => {});
    } catch {
      // Non-fatal scheduled maintenance
    }
  },
};
