# AI Intent & Receipt Golden Eval (`fixtures/ai-eval`)

Phase 2 将在此维护 50~100 条口语记账、收款核销、发票起草及小票 OCR 解析黄金评测用例。模型与 Prompt 改动须达到 ≥ 95% 准确率方可上线。

## 已收录

| 文件 | 来源 | 用例数 | 说明 |
| :--- | :--- | :--- | :--- |
| `receipt-parse.json` | `05JoshMoney/fixtures/golden/receipt.json`（由其 TS `packages/accounting-core` 生成） | 30 | 小票文本 → 结构化字段的解析黄金样本。属于 AI/解析侧，**不计入**内核 446 项（2026-11-21 从 `fixtures/golden` 移来）。Phase 2 做评测执行器时接入。 |

| `scenarios.json` | 2026-12-23 AI 原生反审新增（`docs/AI-NATIVE-AUDIT.md`） | 105 | 真实口语场景（中英、含糊、多步、危险、改错账、跨账本）：量工具覆盖 + 离线解析路由 + 认错写库。运行 `npm run ai:eval:scenarios`；离线路由基线与探针已进 `test:ai` 棘轮（`scenarios-baseline.json`、`probes-baseline.json`，只升不降）；云端 L1 同一批场景手动跑 `node scripts/ai-eval-scenarios.mjs --target cloud`，基线 `scenarios-cloud-baseline.json`（D-314）。 |
