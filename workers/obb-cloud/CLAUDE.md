# workers/obb-cloud（Cloudflare 同步 + Remote MCP + 脱敏 AI 网关）

- **入口**：生产绑定 [`src/worker.js`](src/worker.js) → 登录与 OpLog 同步 [`src/index.js`](src/index.js) → 整库备份 / Remote MCP `/mcp` / AI 意图与税包草案 [`src/cloud.js`](src/cloud.js)。
- **测试（一行）**：`npm run cloud:test`（或跑单行静默全量验收 `npm run test:ai`）。
- **容易踩的坑**：
  - 云端绝不直接改老板账本：Remote MCP 读走 R2 备份快照上的只读 WASM，写只经 `dry_run` 校验后排入 `mcp_inbox`。
  - 文本发给大模型前必须先过 `redact()` 脱敏邮箱、电话与长账号。
  - `kernel/` 是构建产物，勿手改；单文件硬上限 850 行，首行必写 `// 用途：…`。
