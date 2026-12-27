# obb-core（确定性会计微内核）

- **入口**：库总表 [`src/lib.rs`](src/lib.rs) → 无状态与连接池入口 [`src/rpc.rs`](src/rpc.rs) + 有状态路由 [`src/rpc_handlers.rs`](src/rpc_handlers.rs) → AI/MCP 工具 [`src/tools/mod.rs`](src/tools/mod.rs)。
- **测试（一行）**：`npm run core:check`（或跑单行静默全量验收 `npm run test:ai`）。
- **容易踩的坑**：
  - 严禁读 `vendor/sqlite3/sqlite3.c`（26 万行第三方源码）。
  - 编 WASM 必须带 `--lib`（`obb` 二进制不编 WASM）。
  - 金额一律用 `Cents(i64)` 整数分；不可逆动作只能进 `ai_proposals`，锁定单据受 `ISSUED_DOCUMENT_LOCKED` 触发器保护。
  - 单文件硬上限 850 行，首行必写 `//! 用途：…`，改完模块结构跑 `npm run codemap`。
