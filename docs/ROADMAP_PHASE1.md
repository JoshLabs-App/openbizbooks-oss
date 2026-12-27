# OpenBizBooks 首轮开工指南（Phase 1 Roadmap）

> 本文档专门服务于 **OpenBizBooks 的第一轮开发**：先不碰复杂外围界面，集中火力跑通 **「提纯确定性微内核 + 模块挂载协议 + 11 个核心 AI 工具 + Local MCP 闭环」**。

---

## 一、 第一阶段核心目标（2 个硬里程碑）

1. **Step 1：微内核提纯与模块底座全绿**
   - 建立 `crates/obb-core`，完整移植并跑通从 `05JoshMoney` 继承的 **446 项黄金测试**（支持 Native 与 WASM 编译）。
   - 确立最小复式底账 + `jm_module_docs` 通用模块单据仓 + `module_registry`（JoshBox 式按需启停）+ 独立 `ai_proposals` 收件箱 + `merchant_rules` 记忆表 + `cfo_probes` 确定性探针。
2. **Step 2：AI 自省契约与 Local MCP 最小闭环**
   - 实现 `system.manifest`（随已装模块动态变化）与下方 **11+1 个核心语义工具**（原生支持 `dry_run`、`idempotency_key`、显式 `allowed_actions` 与自愈报错）。
   - 做出 `mod-invoicing`（发票）与 `mod-mileage`（里程）两个样板五合一胶囊，通过 **Local MCP** 直接连进 Claude / Antigravity / Cursor，用真实小票和口语实测两周手感。

---

## 二、 精准提纯与丢弃清单（从 `05JoshMoney` 与 `JoshBox` 继承什么）

| 来源位置 | 处理方式 | 具体说明 |
| :--- | :--- | :--- |
| `/Users/joshua/Desktop/APP/05JoshMoney/crates/joshmoney-core/src/money.rs` | **提纯移植** | `Cents(i64)` 整数分、安全四则与计算器表达式求值 |
| `/Users/joshua/Desktop/APP/05JoshMoney/crates/joshmoney-core/src/tax_engine.rs` | **提纯移植** | 加美销售税、里程计算（逐步抽象进 `tax_vm.rs` + `TaxPack`） |
| `/Users/joshua/Desktop/APP/05JoshMoney/crates/joshmoney-core/src/payroll_engine.rs` | **提纯移植** | 加美发薪引擎（作为官方黄金插件 `payroll_na` 按需挂载） |
| `/Users/joshua/Desktop/APP/05JoshMoney/crates/joshmoney-core/src/oplog_sync.rs` | **提纯移植** | 按 `op_id` 幂等重放与整单子行快照替换（扩展承载 `jm_module_docs`） |
| `/Users/joshua/Desktop/APP/05JoshMoney/crates/joshmoney-core/src/sqlite.rs` & `ledger_db.rs` | **精简重构** | 保留 `(dev, ino)` 持久连接池、`STRICT` 表与 `ISSUED_DOCUMENT_LOCKED` 硬锁；剥离固定业务表为微内核 + 模块仓 |
| `/Users/joshua/Desktop/APP/05JoshMoney/fixtures/golden/*` | **完整移植** | 全部 446 项算税/工资/年报/里程黄金标准用例 |
| `/Users/joshua/Desktop/APP/JoshBox/Scripts/package_modules.sh` | **模式复用** | 独立胶囊切包、`SHA-256` 校验与 `dist/modules/catalog.json` 生成逻辑 |
| `05JoshMoney/apps/ios` & `apps/android` 内 56 个旧业务视图 | **彻底丢弃** | 不搬 `MainTabView`、不搬 `HomeView` 弹窗堆，新端只保留 10% 极薄宿主 + `core-ui` 极简 3 栏 |

---

## 三、 核心 AI / MCP 语义工具契约清单（11+1 个正交工具）

为保证大模型选工具准确率 ≥ 95%，基础工具总数严格收敛在 12 个以内（扩展能力由已安装胶囊通过 `tools.json` 动态注入）：

| 分类 | 工具名 | 权限 Tier | 核心职责 |
| :--- | :--- | :--- | :--- |
| **1. 感知自省** | `get_system_manifest` | Tier 0 | 返回 L0 上下文（账本画像 + 核心快照 + `cfo_probes` 告警 + 已启用模块清单与可用工具 Schema） |
| **2. 查账溯源** | `query_ledger` | Tier 0 | 按时间、商户、客户、状态、科目组合查询与汇总（返回对象必带 `allowed_actions` 与 `locked_reason`） |
| | `get_document_detail` | Tier 0 | 读取指定发票、交易、发薪或模块单据详情及 Google Drive `drive_file_id` 原图索引 |
| | `get_tax_and_cashflow_status` | Tier 0 | 获取当前税期应缴/抵扣预估、里程统计与近期现金流预测 |
| **3. 业务提案**<br>*(均强制 `dry_run` + `idempotency_key`)* | `propose_expense` | Tier 1 | 录入采购/费用草稿（匹配 `merchant_rules`、内核算税、`drive_file_id` 绑定、附推理理由） |
| | `propose_income_or_payment` | Tier 1/2 | 录入收入或匹配未付发票生成收款核销提案（如“收到某客户 2000 货款”） |
| | `propose_invoice` | Tier 1 | 起草或更新发票草稿（仅在启用 `mod-invoicing` 时暴露） |
| | `propose_document_transition` | Tier 2 | 发起状态跃迁提案（发放发票、退回草稿、确认发薪批次等），碰硬锁时返回自愈建议 |
| **4. 记忆与装配** | `manage_merchant_rule` | Tier 1 | 沉淀或更新商户分类偏好（`merchant_rules`） |
| | `propose_module_toggle` | Tier 1 | 对话触发按需装卸胶囊（如用户提“开车 80 公里”时推荐一键安装 `mod-mileage`） |
| | `list_pending_proposals` | Tier 0 | 列出待老板拍板的全部 `ai_proposals` 卡片 |
| **5. 端内独占** | `resolve_proposal` | **端内人工** | **外部 MCP 禁止调用**；老板在 App/Web 点击确认或拒绝后，正式提交 `obb-core` 入账并进 `OpLog` |

---

## 四、 三阶段完整演进里程碑

| 阶段 | 核心交付 | 验收门槛 |
| :--- | :--- | :--- |
| **Phase 1：微内核与 Local MCP 闭环（本轮开工）** | 1. 提纯 `crates/obb-core`（含 `module_host` + `ai_proposals` + `system.manifest`）。<br>2. 实现 11+1 个核心语义工具 + `mod-invoicing` / `mod-mileage` 样板胶囊。<br>3. 跑通 Local MCP。 | 1. 446 项黄金测试 100% 通过。<br>2. 不同模块开关下 `system.manifest` 动态过滤工具生效。<br>3. 通过 MCP 实测记支出、收款核销、主动简报、对话装模块全通。 |
| **Phase 2：Cloudflare 云端与自生长体系** | 1. 搭建 `workers/obb-cloud`（D1 同步 + 脱敏 AI Gateway + Remote MCP + R2 模块分发）。<br>2. 跑通非加美地区 `TaxPack` 联网自生长与 `fixtures/ai-eval` 评测集。 | 1. 任选新地区 30 秒生成带官方信源的 `TaxPack` 草案并过内核校验。<br>2. AI 黄金评测集准确率 ≥ 95%。 |
| **Phase 3：`openbizbooks.com` + 双端 10% 极薄壳** | 1. 完成 `core-ui` 极简 3 栏（AI 同事 / 账本 / JoshBox 工具箱）与通用卡片渲染引擎。<br>2. 上线 `apps/web`（WASM），并套上 `apps/ios` 与 `apps/android` 10% 薄原生宿主（含端侧 STT 确认与网盘直连）。 | 1. 核心界面 0ms 离线秒开，扩展模块秒级按需下载。<br>2. 断网可用 5 列键盘与拍照暂存；单月活 AI 成本 ≤ \$0.30。 |

---

## 五、 在新窗口开启第一个对话的建议启动词

打开 `/Users/joshua/Desktop/APP/OpenBizBooks` 工作区后，可以直接发送：

> 「阅读 `AGENTS.md`、`docs/ARCHITECTURE.md` 和 `docs/ROADMAP_PHASE1.md`，现在开始执行 **Phase 1 Step 1**：初始化 `package.json` 和 `crates/obb-core`，从 `/Users/joshua/Desktop/APP/05JoshMoney` 提纯移植算钱/税法/工资/OpLog 核心及 446 项黄金测试，并设计好 `jm_module_docs`、`module_registry` 和 `ai_proposals` 的表结构与单元测试，全部跑绿。」
