# OpenBizBooks (`openbizbooks.com`) 网页与全端同源 `core-ui` 设计系统规范

> **定位**：面向全球个体户、独立承包商与小微企业主的 **AI 原生财务同事 + 开放 MCP 确定性账务底座**。  
> **美学基准**：**Swiss Ledger Precision × Calm Aurora Spectrum（方案 B：瑞士精算秩序 × 晨曦呼吸温润极光场）**——以 85% 纯净冷白精算底座承载确定性账目，以 15% 专属**「双脑光谱」（`#0AB784` 翡翠绿 → `#0EA5A4` 品牌青 → `#216CE2` 皇家蓝）**与顶部晨曦柔光雾标识「AI 财务同事」的温暖在场，彻底摒弃轻浮的霓虹紫套壳与多角色聊天剧场。

---

## 一、 核心设计原则（不可动摇）

1. **双面一体，同核同源**
   - **Surface A（`apps/web/index.html` + `developers.html`）**：产品官网，按 D-9 定的「A+C 混合」：首屏讲客户结果（"Snap a receipt. Your books are done." + 一张真实确认卡片），第二屏是「一句话试记账」可交互演示，往下依次是三步用法、每日简报、按需工具箱、隐私与「AI 从不算钱」。MCP 等技术内容只放 `developers.html`。默认英文，导航可切中文（`src/site.js` 里的 `ZH` 词表）。官网脚本独立，不依赖工作台的内核文件。
   - **Surface B（`apps/web/app.html`）**：极简 3 栏离线工作台 PWA（`PackStore` 同源前端模板），原生落地 **【AI 同事 / 账本 / 工具箱】** 三栏极简骨架，零外链字体阻塞，兼容 `https://`、`http://localhost`、自定义离线协议及本地 `file://` 打开，真正做到 0ms 离线秒开。
2. **算钱零浮点与全链路可溯源**
   - 界面展示层的数字计算统一经由确定性桥接层 `src/kernel-bridge.js`（未来直接替换为 `crates/obb-core` 编译产物 `obb-core.wasm`）以整数分 `Cents` 运算，绝不使用浮点小数做金额加减乘除与含税拆分，严格保证 `netCents + taxCents === grossCents` 且复式分录 `sum(debit) === sum(credit)`。
   - 每一笔 AI 提案必须标注 `actor`（内置 AI / 外部 MCP）、`source_ref`（网盘 `drive_file_id` / 原话摘要）及 `reasoning`，并支持 `dry_run` 试跑借贷预览。
3. **异常优先 + 1 秒弹窗纠错**
   - 高频数字与科目改错禁止让用户在聊天框里反复打字：点击提案卡片中的金额或科目胶囊，当场弹出锚定微调浮层（1 秒改数实时重算税额），确认后一键入账。
   - 语音输入必须遵循**端侧原生 STT 转文字确认后再发送**，显著高亮金额数字（如 `2,260.00`）防听错。
4. **无障碍与严肃财务清晰度**
   - 严禁使用任何 Emoji 作为导航、状态或功能图标；统一采用 `1.75px` 描边的矢量 SVG 图标与 `concept-01-open-b` 官方品牌标识。
   - 严禁仅靠颜色区分盈亏或税额，必须叠加 `+`/`-` 正负号、文字标签（`收入`/`支出`/`税额`/`已锁定`）或结构化矢量图标。
   - 所有金额、税率、哈希、日期强制启用 `font-variant-numeric: tabular-nums lining-nums`。

---

## 二、 色彩与排版 Token 规范

### 1. 品牌与表面色板（对齐 `concept-01-open-b`）

| 语义 Token | Light 模式 | Dark 模式 | 说明与对比度基准 |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#F7F9FB` | `#090D16` | 对齐 `concept-01-open-b-lockup-dark` 底色 |
| `--bg-surface` | `#FFFFFF` | `#101726` | 卡片/工作台主表面 |
| `--bg-subtle` | `#EEF2F6` | `#172033` | 嵌入块、代码块、表单底衬 |
| `--text-primary` | `#0B111E` | `#F8FAFC` | 主文案（对比度 > 14:1） |
| `--text-secondary` | `#475569` | `#94A3B8` | 辅助说明与标签（对比度 >= 4.5:1） |
| `--border-default` | `#DCE3EC` | `#233047` | 1px 精算表格与卡片边框 |
| `--brand-teal` | `#0D9488` | `#2DD4BF` | 品牌主行动色（Light 配白字 4.54:1；Dark 配 `#090D16` 11.8:1） |
| `--brand-teal-raw` | `#0EA5A4` | `#2DD4BF` | 品牌图形圆点与图标高光 |
| `--ai-spectrum-vivid` | `#0AB784 → #0EA5A4 → #216CE2` | 同左 | 3.0 身份胶囊、Logo 光谱圆点与激活指示条 |
| `--ai-spectrum-cta` | `#04845E → #097E8B → #1C58CE` | `#058C64 → #0A8694 → #1E5FD9` | 主行动按钮与「AI 财务同事」选中栏位（配纯白字对比度 >= 4.70:1） |
| `--ai-aurora-sky` | 双核 `15%–16%` 翠绿/皇家蓝径向柔光雾 | 双核 `20%–22%` 翠绿/皇家蓝暗夜极光雾 | 方案 B 顶部天际线晨曦呼吸场（切至底账/工具箱自动降为 `36%` 强度） |
| `--ai-card-surface` | `92%–95%` 微透白青蓝柔光底衬 | 深海微透极光卡片底衬 | AI 同事「今日」问候与可放心动用主卡（严禁给金额数字刷渐变） |

### 2. 宪法级财务语义色（收入绿 / 支出红 / 税额蓝 / 硬锁印章）

| 财务语义 | Light 文字 / 底色 / 边框 | Dark 文字 / 底色 / 边框 | 强制伴随标记 |
| :--- | :--- | :--- | :--- |
| **收入绿（Income）** | `#047857` / `#ECFDF5` / `#A7F3D0` | `#34D399` / `rgba(16,185,129,0.14)` / `rgba(52,211,153,0.32)` | `+` 号、`收入` 标签、上扬箭头 |
| **支出红（Expense）** | `#B91C1C` / `#FEF2F2` / `#FECACA` | `#F87171` / `rgba(239,68,68,0.14)` / `rgba(248,113,113,0.32)` | `-` 号、`支出` 标签、下行箭头 |
| **税额蓝（Tax）** | `#1D4ED8` / `#EFF6FF` / `#BFDBFE` | `#60A5FA` / `rgba(59,130,246,0.14)` / `rgba(96,165,250,0.32)` | `HST/VAT/GST` 税种缩写与税率 |
| **硬锁（Locked）** | `#92400E` / `#FEF3C7` / `#FDE68A` | `#FBBF24` / `rgba(245,158,11,0.14)` / `rgba(251,191,36,0.32)` | 矢量锁头图标 + `ISSUED` 印章 |

### 3. 排版栈与空间韵律

- **无衬线正文字体**：`-apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif`（零远程阻塞，原生极速清晰）。
- **等宽精算数字体**：`"SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace`，配合 `tabular-nums lining-nums`。
- **间距体系**：基于 `4px / 8px` 节奏（`--space-1` 至 `--space-16`），交互控件最小触控高度/宽度 `>= 44px`，桌面端保留充足呼吸留白，移动端适配 `env(safe-area-inset-bottom)`。

---

## 三、 极简三栏信息架构与向 `obb-core.wasm` 演进契约

| 栏位 | 核心职责 | 断网离线兜底 |
| :--- | :--- | :--- |
| **1. AI 同事** | 顶部 `cfo_probes` 主动简报（1~3 条）+ 中部 `ai_proposals` 确认卡片流（1 秒弹窗微调 + 批准入账）+ 底部拍小票与端侧 STT 确认指令栏 | 展示离线缓存简报与待确认提案，拍照自动转入本地暂存队列 |
| **2. 账本** | 4 格精算摘要（总收入/总支出/净应缴税/借贷平衡）+ 流水检索与 `ISSUED` 硬锁自愈演示 + 5 列闪电记账键盘 + 断网暂存队列 | 100% 本地可用，5 列闪电键盘直接写入本地 SQLite/状态并标记待同步 |
| **3. 工具箱** | JoshBox 式双向生长货架：上半区已启用（0ms 就绪，收纳不丢历史分录），下半区按需秒装 + 全球 `TaxPack` 自生长预览 | 已安装胶囊 0ms 离线正常运行，货架展示缓存目录与本地校验摘要 |

> **向 Phase 1–3 Rust WASM 内核演进**：当前 `apps/web/src/kernel-bridge.js` 以 `window.OBB.kernel` 暴露标准契约接口（`splitInclusiveTax`、`calcExclusiveTax`、`evalKeypadExpression`、`formatMoney`、`verifyTrialBalance`、`attemptMutateDocument`、`buildSystemManifest`）。后续编译出 `crates/obb-core` 的 `obb-core.wasm` 后，只需在 `kernel-bridge.js` 初始化时替换内部计算实现，所有官网交互舞台与 3 栏工作台界面零改动无缝切换到 Rust 真核。

---

## 待办 / 待 JOSHUA 决定（官网）

| 事项 | 现状 | 影响 | 需要决定 |
| :--- | :--- | :--- | :--- |
| 演示账本案例 | 首页试玩区用样例账本（安省装修公司） | 访客看到的数字是示例 | 不用决定；真实客户案例有了再替换 |
| 离线缓存 | `sw.js`（工作台线程在改）暂未把 `developers.html` 列入预缓存（首次打开后动态缓存） | 首次未联网时开发者页打不开，影响小 | 不用决定，等工作台拆分稳定后顺手加上 |

### 已关闭
- 3.0 极简浅色微粒互动版升级与上线（2026-11-21，D-33）：对标 Google Antigravity 纯白微粒互动风，全站统一为 `3.0 AI 财务同事 / Your AI Finance Teammate`（1.0 录入员 → 2.0 指令员 → 3.0 财务同事），突出「票据直进你自己的 Google 硬盘，绝不入我们的服务器」与「为什么我们跟市面上的记账软件、AI 助理都不是一回事？」，首屏写明「免费使用 / Free to use」（不写永久免费），内置微粒物理场、4 栏自动轮播舞台与鼠标聚光卡片。
- 上线（2026-11-21）：JOSHUA 授权，已部署到 https://openbizbooks.com（D-14），线上验收通过。
