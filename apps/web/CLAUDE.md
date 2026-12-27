# apps/web（离线优先网页工作台 + 官网）

- **入口**：工作台 HTML [`app.html`](app.html) → 启动与路由组装 [`src/workbench.mjs`](src/workbench.mjs)（状态在 `wb-state.mjs`，三栏分别在 `ai-chat.mjs`、`ledger-view.mjs`、`toolbox-view.mjs`，顶栏同步在 `sync-bar.mjs`）。
- **内核接口字段速查**：[`../../types/obb-contracts.d.ts`](../../types/obb-contracts.d.ts)（`typescript-lsp` 已接入，免翻 Rust 源码）。
- **测试（一行）**：`npm run contracts:check && npm run web:test`（含 `workbench-flow.test.mjs` 0.2s 真 WASM 主链路验收；全量静默验收跑 `npm run test:ai`）。
- **容易踩的坑**：
  - **红线 1**：前端绝不做算税/分摊/余额加减，只格式化整数分；算钱一律调 `rpc(...)` / `tool(...)`（`contracts:check` 会拦截硬编码税率）。
  - 新增 `src/*.mjs` 或 `*.css` 必须同步加进 [`sw.js`](sw.js) 的 `ASSETS_TO_CACHE` 并升 `CACHE_NAME`（`contracts:check` 会自动拦截漏包）。
  - 单文件禁止超过 850 行。
