# OWNERSHIP — 目录归属与并行守则（D-268）

动代码前先读本页。门禁：`node scripts/check-boundaries.mjs`（规则 `scripts/boundaries.config.json`，基线 `scripts/boundaries-baseline.json` 必须为空）。

## 目录 → 功能线

| 目录 | 功能线 | 说明 |
| :--- | :--- | :--- |
| `crates/obb-core/` | 记账内核（Rust/WASM） | 金额、分录、税、同步唯一真源；改接口后跑 `npm run contracts:sync && npm run codemap` |
| `crates/obb-core/js/` | 内核 JS 包装 | 最底层，不引任何上层 |
| `modules/` | 功能胶囊包（JSON） | 发票 / 工资 / 里程等模块清单，不引前端或 Worker |
| `apps/web/src/` | 网页工作台（五端共用前端） | 只经 `../kernel/` 调内核；不引 `workers/`、`scripts/` |
| `apps/ios/`、`apps/android/` | 原生轻壳 | 只写硬件桥与 PackStore，界面全在 `apps/web` |
| `workers/obb-cloud/` | 云端同步 / AI / 邮箱同事 | 不引 `apps/` |
| `workers/obb-site/` | 官网静态站 Worker | 不引 `apps/` |
| `scripts/` | 构建、门禁、发布 | — |

## 依赖方向

`crates/obb-core/js` ← `modules` ← `apps/web/src`；`workers/*` 与 `apps/*` 互不引用。单文件 ≤800 行，超了按子组件 / 函数组原样拆出，原文件保留 re-export。

## 并行守则

- 一个会话只做一条功能线；跨线改动先在 HANDOFF 写明。
- 并行或重叠任务用 `.worktrees/<名>`（软链到 `APP/TEMP`）。
- 只提交自己的路径：`git commit -m "…" -- <路径>`；不还原、不暂存别人的改动。
- 生成文件不手改：`docs/CODEMAP.md`、`docs/CODE_MAP.md`（`npm run codemap`）、`types/obb-contracts.d.ts`（`npm run contracts:sync`）、`apps/web/kernel/`、`pack-manifest.json`。
- 定时任务产物（`docs/perf/nightly`、`docs/perf/runs`）不进库。
- 涉及账目：拆分只搬移，不改金额 / 账本语义。
