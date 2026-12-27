# OpenBizBooks (`openbizbooks.com`) 全量架构总纲

> **核心演进**：从“人填表单的记账工具”跃迁为 **“装在口袋与桌面里的 AI 原生财务同事 + 开放 MCP 确定性账务底座”**。  
> **根本铁律**：**确定性会计内核管“绝对正确”，概率性 AI 同事管“理解、推理、装配与主动管钱”**；AI-First 输入，Exception-First（异常优先）1 秒卡片确认，高密度 GUI 透明底账，断网永不瘫痪。  
> **物理体积与单向依赖契约（见 §八）**：单文件手写源码预警线 `750` 行、硬红线 `850` 行（由 [`scripts/check-contracts.mjs`](../scripts/check-contracts.mjs) 硬拦截）；超过 `750` 行的模块一律按「顶层路由/门面 → 领域子模块 → 零依赖纯底座」单向无环拆解，严禁反向引用。

---

## 一、 市场定位与错位竞争

对比 2025–2026 年主流 AI 原生云端财务软件（**Kick、Puzzle、Digits、Campfire、ReInvestWealth**）与极客开源方案（**Beancount MCP、Actual Budget MCP**）：

| 阵营 | 主打优势 | 盲区与短板 | OpenBizBooks 的错位切入点 |
| :--- | :--- | :--- | :--- |
| **云端 AI SaaS**<br>(Kick / Puzzle / ReInvestWealth) | 绑定 Stripe/Plaid 自动抓流水、实时损益/Runway、MCP 作为 \$40+/月高阶钩子 | 纯网页重 SaaS、高度依赖线上银行流水、对线下/现金/纸质小票场景弱、部分缺原生工资与跨国合规、隐私全托管 | **移动端 + 离线优先 + 端侧微内核**，小票原图直存用户自有 Google Drive / iCloud Drive；既接线下拍照/语音，又带加美黄金发薪与全球自生长税制 |
| **极客开源 + MCP**<br>(Beancount / Actual) | 纯文本/本地优先、Git 审计、Dry-run Diff 预览 | 须懂代码或自部署，无移动端拍照/语音/发票/发薪/报税闭环 | **零门槛消费级体验**：单一 AI 财务同事主动每日汇报，所有扩展功能如 JoshBox 般点一下秒装 |

**战略定位**：不卖“我是一个支持 MCP 的数据库插件”（已成红海），而是主打 **“装在手机与桌面里、离线可用、懂全球税法、主动帮你管钱的 AI 财务同事”**，并将本地/云端 MCP 作为连接外部 AI 军团（Claude / ChatGPT / Cursor 等）的开放生态触角。

---

## 二、 双脑隔离与让 AI 原生接管软件的五大技术支柱

传统软件加 AI 是在表单旁塞聊天框，AI 既看不懂状态机也摸不到底层约束。**OpenBizBooks 从第一天起就为“AI 原生理解与接管”而构建**：

### 1. 双脑严格隔离与三层信任门控
- **确定性内核 (`crates/obb-core`)**：负责 `Cents(i64)` 整数分计算、复式借贷平衡校验、税率与工资算式、SQLite `STRICT` 表与 `ISSUED_DOCUMENT_LOCKED` 物理触发器硬锁、`OpLog` 幂等同步。**LLM 绝不直接做算术或写 SQL**。
- **概率性 AI 同事（单一全盘负责的大脑，遵守概念减法）**：不拆分多角色剧场，对外统一为一个全盘把关的财务同事；负责多模态小票/口语解析、记忆匹配、主动简报与工具编排。
- **三层信任门控（Trust Tiering）**：
  - **Tier 0（只读与推演 — 全自动）**：查现金流、算税、试算发薪、生成简报。
  - **Tier 1（可逆草稿 — 建档 + 卡片汇报）**：拍小票记支出、记录待核销收款草稿，附理由与置信度，支持 1 秒确认或弹窗微调。
  - **Tier 2（不可逆/法定动作 — 强制 `Propose → Confirm`）**：发放发票、确认发薪、退回已锁单据、大额核销。无论是内置 AI 还是外部 MCP，只能写入独立收件箱 `ai_proposals`，**不参与余额汇总、零污染 `OpLog`**，必须由老板在端内点击确认后才由微内核正式入账。
- **全链路溯源（Provenance）**：每笔 AI 操作必带 `actor`（内置 AI / 外部 MCP 客户端）、`source_ref`（小票 `drive_file_id` / 原话摘要）、`reasoning`（科目归因与匹配规则）。

### 2. 让 AI 原生看懂软件的五大技术支柱
1. **能力自省（`system.manifest`）**：AI 连上的第一秒，内核吐出实时“说明书”——包含当前账本画像（国家/省/实体/币种）、**仅针对当前已装模块**的工具 JSON Schema 与权限等级、以及 `cfo_probes` 待办告警。
2. **状态机显式化（Explicit Affordances）**：任何业务对象返回时附带 `allowed_actions`（当前允许动作）与 `locked_reason`（被锁原因），AI 扫一眼就知道能干嘛，绝不瞎调撞墙。
3. **自解释、可自愈的错误（Self-Healing Errors）**：拦截报错（如 `ISSUED_DOCUMENT_LOCKED`）必须返回结构化 `recovery_hint` 与 `suggested_tool`（如提示先调 `propose_document_transition` 生成退回草稿提案），让 AI 遇阻自动切换路径自愈。
4. **原生 Dry-Run 沙盒（`dry_run: true`）**：所有写入类工具原生支持试跑，返回借贷分录、税额拆分与现金流变化 Diff，AI 自我校验无误再生成确认卡片。
5. **分层上下文压缩（L0 / L1 / L2 Context Views）**：
   - **L0（常驻心智模型 < 1KB）**：账本画像 + 核心指标 + 探针告警。
   - **L1（按需聚合检索）**：按商户/客户/时间/金额检索及 `merchant_rules` 习惯表。
   - **L2（原始证据链）**：单据行明细、小票 OCR 与网盘 `drive_file_id` 原图索引。

---

## 三、 底层模块化底座：10% 薄原生 + 90% 全端同源 + 五合一胶囊

彻底解决传统软件“越写越胖、千人一面”的通病，对齐 **JoshLabs 轻底座原则** 与 **JoshBox 热更新模式**：

### 1. 同核跨端 + 10% 极薄原生
- **`obb-core`（Native FFI + WASM 双编译）**：移动端链接原生静态库（体积级极轻），`openbizbooks.com` Web/PWA 与 Cloudflare Worker Remote MCP 直接加载同一份核心编译出的 **WASM**——**四端共享 446 项黄金测试，物理杜绝算账分叉**。
- **Swift / Kotlin 退守底层 10%**：仅管相机斜拍矫正与离线基础 OCR、系统原生 STT 语音转文字、生物识别锁、`PackStore` 模块托管、桌面 Widget、本地通知、以及 Google Drive / iCloud Drive 直连传输。
- **业务与模块 90% 四端同源**：核心 UI 与扩展胶囊打包为极轻离线包，内置核心 `0ms` 离线秒开，扩展模块按 `catalog.json` + `SHA-256` 校验静默热更。

### 2. 微内核最小公约数（`jm-kernel`）
剥离具体国家与行业专用表，微内核底层只守住万物归宗的三件套：
1. **总账与分录引擎**：`accounts`、`transactions`、`transaction_lines`（`Cents(i64)` 复式借贷平衡校验）。所有上层业务单据确认入账，本质都通过 **Posting Rule（入账映射协议）** 转化为标准复式分录。
2. **通用版块单据仓与硬锁钩子（`jm_module_docs`）**：按 `module_id` 隔离存储各独立胶囊的结构化单据，配合通用状态机锁触发器，随 `OpLog` 整单同步，云端 D1 永远零迁移。
3. **模块注册表（Module Registry）**：管理已启用胶囊、依赖与 SHA-256 校验。**停用或卸载任意版块时，已入微内核总账的历史会计分录永久完好保留，报表分毫不差。**

### 3. 五合一独立业务胶囊协议（Feature Capsule，单包 10KB ~ 50KB）

| 胶囊内部组件 | 底层作用 | 按需生长收益 |
| :--- | :--- | :--- |
| **1. `manifest.json`** | 版块 ID、国家/行业标签、依赖项、SHA-256 签名 | 未装版块零体积占用、零多余入口 |
| **2. `schema & posting`** | 定义单据字段、状态机锁条件及向 `Cents(i64)` 复式分录的映射公式 | 微内核无需硬编码 30 张业务表即可安全承载新业务 |
| **3. `tools.json`** | 向 `system.manifest` 动态注入该版块专属 AI 工具与 `dry_run` 规则 | **没装库存版块就不给 AI 暴露库存工具**，省 Token 且防误调用 |
| **4. `probes.json`** | 向主动 CFO 简报引擎注入该版块的确定性巡检规则 | 只提醒用户真正开启的业务，彻底消除无关噪音 |
| **5. `views`** | 原生 `ViewCardSchema` 交互卡片描述 + 可选 `shared-ui` 精细视图 | 不下发原生二进制，100% 符合双端商店审核规范 |

### 4. 全球区域税制自生长（Self-Growing `TaxPack`）
- **加美两区**：直接由经过 446 项黄金测试的官方包与硬核工资引擎提供。
- **全球其他国家/省（自生长飞轮）**：新地区用户进入时，AI 在服务端检索当地**官方税务局公开法规**（强制附带官方信源 URL 与生效年份），编译成标准声明式 `TaxPack` JSON，经微内核物理校验与用户预览确认后激活；经验证成熟的区域税包沉淀回云端 `catalog.json`，后续同地区用户 0.5 秒直接热下载。
- **合规边界**：销售税/VAT/GST、费用抵扣比例、申报日历全面放开 AI 自生长；**法定工资代扣仅对加美开放硬核计算引擎**，其他国家初期由 AI 生成通用发薪记录模板与当地税局参考提示，守住法律安全线。

---

## 四、 极简 3 栏界面与 JoshBox 双向生长交互

彻底抛弃写死 5 栏与 30 个弹窗的旧主页，收敛为 **3 栏极简骨架**：

1. **【AI 同事】（默认主舞台，承接 80% 操作）**
   - 顶部：**今日主动简报**（基于已装模块 `cfo_probes` 确定性信号编排的 1~3 条高优先级行动建议）。
   - 中部：**待确认卡片流**（小票入账卡、收款核销卡、模块推荐卡；严格遵守**收入绿、支出红、税额蓝**；支持一键批准或点击数字/科目 1 秒弹窗改写）。
   - 底部：**多模态指令栏**（拍照 + 端侧 STT 语音转文字确认框 + 发送）。
2. **【账本】（常驻底账 + 离线兜底）**
   - 流水列表、账户余额、简明报表、批量核对、Google Drive / iCloud Drive 原图直查，以及断网可用的 5 列闪电键盘与照片暂存队列。
3. **【工具箱】（JoshBox 模式 —— 看得见、用时装、不用藏）**
   - 上半区「已启用」（离线 0ms 可用）；下半区「按需获取货架」（发票、工资单、客户地图、里程、固定资产、贷款、库存、区域税包、MCP 连接器）。
   - **双向激活**：既可在货架点击安装并由 AI 对话引导开荒，也可在聊天中提及时由 AI 主动递出「一键启用并入账」卡片；不装则不占界面、不讨要定位等敏感权限；不用了长按随时收纳。

---

## 五、 四层安全自进化与高阶 CFO 能力

### 1. 四层渐进式自进化（锁死权限：AI 自建工具仅限“只读分析”或“生成 `ai_proposal`”）
1. **临场组合（Dynamic Workflow Composition）**：利用内核只读聚合视图与 `dry_run` 沙盒，现场编排多步原子工具解决复杂提问。
2. **技能沉淀（`SkillPack` → `ai_custom_tools`）**：将验证有效的多步解法封装为该账本专属微工具，动态注册进 `system.manifest`。
3. **声明式包热加载**：AI 生成新的 `TaxPack`、行业冷启动预置包 `IndustryPack` 或轻业务胶囊，过内核校验后热挂载；单包异常可一键回滚。
4. **底层硬缺口自动工单（Dev-Loop Escalation）**：触及微内核物理边界时，AI 先用通用草稿接住业务不卡死用户，同时输出脱敏 `Capability Gap Spec`，供研发侧开发为**全新的独立可选胶囊**上架 `catalog.json`，母包永远保持极轻。

### 2. 高阶 CFO 增值闭环（V3.1 扩展）
- **What-If 商业沙盒推演**：调用内核真实税率/工资算式，直接回答“再招 1 名员工现金跑道剩几个月”“大额设备年底买还是明年买更省税”。
- **内部审计异常体检**：自动排查重复小票/重复扣款、漏记里程抵扣提示、大客户回款周期恶化预警。
- **一键会计师交付包（CPA-Ready Export）**：季末/年末一键打包试算表 + 分类依据 + 网盘小票原图索引 + 异常备忘录。

---

## 六、 端侧 STT、三级成本漏斗与红队门禁

1. **语音交互铁律：端侧 STT 转文字确认后再发**
   - 优先调用 iOS / Android 系统原生端侧语音识别，将口述实时填入可编辑输入框，用户扫一眼数字（防“两千听成两百”）确认后再发送——**\$0 语音 API 成本、离线可用、错账率骤降**。
2. **三级成本控制漏斗（普通/重度月活 AI 成本压至 \$0.05 ~ \$0.30/月）**
   - **L0 端侧免费层（~60%）**：端侧 STT、端侧基础 OCR、本地 `merchant_rules` 命中、Rust 本地 `cfo_probes`、网盘自有存储（**\$0**）。
   - **L1 轻量主力层（~35%）**：仅疑难/斜拍小票识图、意图提取、简报润色走 `workers/obb-cloud` AI Gateway 的 Flash/Mini 模型（网关统一做客户姓名/账号脱敏 + 热更 Prompt）。
   - **L2 旗舰推理层（~5%）**：仅在 What-If 推演、CPA 交付包、AI 自生长新包时触发。
   - **外部 MCP 接入**：大模型推理成本由用户的 Claude/ChatGPT 订阅承担，己方算力成本趋近 **\$0**。
3. **质量与安全门禁（Red-Team Guardrails）**
   - **AI Golden Eval**：沉淀 50~100 条口语与小票评测集，模型/Prompt 改动须达 ≥ 95% 准确率方可上线。
   - **禁止聊天框替代高频纠错**：金额/科目微调与批量对账必须在结构化卡片或列表 1 秒完成。
   - **禁止绕过微内核与端内确认**：MCP 默认仅开放 `Read + Propose`，防 Prompt Injection 篡改账本或误发薪。

---

## 七、 目标目录结构全景

```text
OpenBizBooks/
├── AGENTS.md                   # 项目第一宪法（边界 / 红线 / 参考源）
├── CLAUDE.md                   # 规则索引
├── README.md                   # 项目简介
├── version.json                # 全端版本号真源
├── package.json                # 统一构建、测试、切包与 Cloudflare 部署脚本
├── crates/obb-core/            # 提纯 Rust 微内核 (Native FFI + WASM)
├── fixtures/
│   ├── golden/                 # 继承自 05JoshMoney 的 446 项黄金标准测试
│   └── ai-eval/                # AI 意图与小票解析黄金评测集
├── modules/                    # JoshBox 式五合一独立模块胶囊 -> dist/modules/catalog.json
├── workers/obb-cloud/          # Cloudflare Worker + D1 + R2 (同步 + AI Gateway + Remote MCP)
├── apps/
│   ├── web/                    # openbizbooks.com 官网 + Web/PWA 离线工作台
│   ├── ios/                    # 10% 极薄 SwiftUI 原生宿主
│   └── android/                # 10% 极薄 Kotlin 原生宿主
└── docs/
    ├── ARCHITECTURE.md         # 本文档（全量架构总纲与巨石拆解契约）
    ├── CODE_MAP.md             # 自动生成并由 pre-commit 对齐的全仓代码地图（兼容 CODEMAP.md）
    └── ROADMAP_PHASE1.md       # 首轮开工指南、提纯清单与核心工具契约
```

---

## 八、 >750 行巨石模块拆解边界与单向依赖契约

所有超过 `750` 行预警线的源码模块必须遵循**接口契约先行、外部导出/RPC/HTTP 路由 100% 不变、单向无环依赖（门面层 → 领域层 → 纯算式/工具层，零反向循环引用）**原则逐步拆解：

| 原巨石模块（基线行数） | 状态 | 职责拆解边界（目标子模块） | 单向依赖契约（严禁反向引用） |
| :--- | :--- | :--- | :--- |
| `workers/obb-cloud/src/index.js`<br>（`799L` → **`112L`**） | **已完成** | `index.js`（`112L`，顶层路由分发与健康/评测/Android 自升级）<br>`auth.js`（`348L`，6 位邮箱 OTP、Apple/Google OIDC 验签与多设备会话）<br>`sync.js`（`317L`，账本元数据、偏好、OpLog 幂等推拉、R2 快照压缩与删号）<br>`http.js`（`41L`，CORS JSON 响应、SHA-256、常量时间比较等零依赖底座） | `worker.js` → `index.js` → `{auth.js, sync.js, cloud.js}` → `http.js`（`http.js` 零内部依赖，`auth.js` 与 `sync.js` 互不引用且不反向引用 `index.js`） |
| `crates/obb-core/src/fx_and_assets.rs`<br>（`841L`） | 待拆解（内核域） | `fx_revaluation.rs`（多币种汇率表、外币汇兑损益重估与借贷分录）<br>`fixed_assets.rs`（CCA/MACRS 折旧算式、资产卡片台账与处置结转）<br>`fx_and_assets.rs`（保留 `pub use` 门面与统一注册入口，RPC 签名不变） | `rpc_handlers.rs` → `fx_and_assets.rs` → `{fx_revaluation.rs, fixed_assets.rs}` → `{money.rs, ledger_db.rs, oplog_sync.rs}` |
| `apps/web/src/ai-chat.mjs`<br>（`828L`） | 待拆解（前端域） | `ai-proposal-cards.mjs`（待确认卡片渲染、收入绿/支出红/税额蓝徽章与探针卡）<br>`ai-edit-popover.mjs`（1 秒改数/改科目微调弹窗与商户分类「记住了/撤销」）<br>`ai-chat.mjs`（主对话流编排、语音/小票输入分发与 `window.OBB.app` 门面导出） | `workbench.mjs` → `ai-chat.mjs` → `{ai-proposal-cards.mjs, ai-edit-popover.mjs}` → `wb-state.mjs`（不新增 `wb` 顶层键，重编 `web:build` 自动同步 `sw.js`） |
| `workers/obb-cloud/src/cpa_portal.js`<br>（`782L`） | 待拆解（云端域） | `cpa_portal_html.js`（无脚本 SSR 只读试算表/明细表 HTML 模板渲染纯函数）<br>`cpa_portal.js`（Magic Link `token_hash` 鉴权、R2 快照 WASM `cfo.cpaExport` 提取与审阅批注 CRUD） | `cloud.js` → `cpa_portal.js` → `{cpa_portal_html.js, ../kernel/obb-kernel.mjs}`（`cpa_portal_html.js` 纯字符串渲染零 I/O） |
| `crates/obb-core/src/wheel_sandbox.rs`<br>（`762L`） | 待拆解（内核域） | `wheel_sql_guard.rs`（只读 SQLite AST/Authorizer 白名单与超时行数熔断）<br>`wheel_sandbox.rs`（第一性原理沙盒执行、算式表求值与结果序列化） | `rpc_handlers.rs` → `wheel_sandbox.rs` → `wheel_sql_guard.rs` → `{errors.rs, money.rs}` |
| `crates/obb-core/src/tools/read.rs`<br>（`752L`） | 待拆解（内核域） | `tools/read_status.rs`（`get_tax_and_cashflow_status` 现金流/税额/探针 L0 总览）<br>`tools/read.rs`（`query_ledger` 多维聚合过滤、科目明细与只读工具分发门面） | `tools/mod.rs` → `tools/read.rs` → `tools/read_status.rs` → `{tax_engine.rs, cfo_probes.rs, ledger_db.rs}` |
