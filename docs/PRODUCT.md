# PRODUCT — OpenBizBooks 产品逻辑、卖点与商店文案草稿（2026-12-20）

> 2026-12-20 更新：定位改为「AI 财务同事」，卖点与商店文案已重写（第四、六节）。依据：代码现状（`app.html` 五栏、`modules/` 九个模块、`workers/obb-cloud`）、`AGENTS.md`、`store/metadata`。这是草稿，供 JOSHUA 定稿；**不涉及定价**（价格与收费由 JOSHUA 另定）。

## 一、用户是谁

| 人群 | 画像 | 最痛的事 |
| :--- | :--- | :--- |
| **主力：加拿大 / 美国的个体户与小承包商** | 水管工、装修队、清洁、摄影、网约车司机，1~10 人，大多不懂会计 | 小票堆成山；年底报税（T2125 / Schedule C）手忙脚乱；不知道 GST/HST 该交多少；客户拖款 |
| **次要：小微企业主** | 带几个员工的小店、工作室 | 发工资要算 CPP / EI / 税，怕算错；要给会计师交接 |
| **旁路：会计师与开发者** | 接客户交接包；用 AI 助手连账本 | 要干净的数据；要开放接口（MCP） |
| **存量：原 JoshMoney 用户** | 用过旧版的老用户 | 升级后账本不能丢（登录后自动带过来，见 `OPEN-ITEMS.md` O-16） |

## 二、核心场景与路径

1. **记一笔（天天）**：说一句 / 拍小票 / 计算器键盘 → 出一张确认卡 → 点一下入账。目标 ≤10 秒。
2. **看账（每周）**：本月赚了多少、谁欠我钱、哪些钱花在哪。
3. **开单收款（每单）**：报价 / 合同 → 发票 → 收款状态 → 催款。
4. **发工资（每两周）**：员工档案 → 工资单（自动算代扣）→ 年底 T4。
5. **报税（每季 / 每年）**：GST/HST 期末汇总、T2125 / Schedule C 汇总、交接给会计师。

## 三、功能地图（现状）

| 栏目 | 现有功能 | 判断 |
| :--- | :--- | :--- |
| 此刻（首页） | Bibi 对话、主动提醒（逾期、到期、查重）、待确认提案、心安状态带 | 保留；形态待选（UI-REDESIGN D-3） |
| 记账 | 总览 / 明细 / 分类；计算器记账（含税拆分）；拍照、相册、文件；语音；搜索；年 / 月筛选 | 保留；「记一笔」升为全局动作 |
| 发票 | 项目 / 发票 / 客户；合同报价；客户地图；导出；中 / EN / 双语发票 | 保留；与工资合并为「单据」（若选导航 B） |
| 工资 | 员工 / 工资 / T4；两周期工资单；模板与语言 | 保留；同上 |
| 报税 | 税务简报、T2125 汇总、GST/HST 常规 vs 简易法对比、各行次明细；会计师交接包 | 保留，是核心卖点 |
| 工具箱（模块货架） | 固定资产与折旧、客户地图、合同与报价、工程进度款与质保金、里程抵扣、定期账单、项目…按需「添加」 | 保留；改名并放进「更多」，不占底栏 |
| 账号与云 | 邮箱确认链接登录、同步、Google Drive 存小票原图、24×7 同事收票邮箱、AI 外部连接（MCP）、旧版账本自动带过来 | 保留；设置入口统一收到一处 |

### 建议砍或合并
| 项 | 建议 | 理由 |
| :--- | :--- | :--- |
| 首页「主动建议与财务简报」折叠区 | **保留，作为 AI 同事汇报的「更多」** | 已改成统一折叠行（带矢量箭头） |
| 记账页三点分页指示器 | **已删** | 与底栏重复，没有手势对应 |
| 语言 / 模板切换条（发票、工资页） | **已移进设置** | 一次设定、不该每次占版面 |
| 工具箱里的「扩展模块与票据」双层页签 | **合并成一个货架 + 搜索** | 概念过多（功能模块 / 票据与文件） |
| 首页顶栏电话与相机图标 | **保留；底栏「交给 Bibi」已含拍 / 说 / 转发** | 后续可去掉顶栏重复入口（待 JOSHUA 看实机） |
| 底栏「发票」「工资」 | **已合并为「单据」**（页内右上角分段） | 同属开单；底栏 4 个页签 + 正中「交给 Bibi」 |
| 开发者 / MCP 内容 | **保持只在官网 developers 页** | 普通用户不需要看到 |

## 四、卖点（2026-12-20 按「像 Muse 助理一样的自动 AI 助理」重写）

**定位**：OpenBizBooks 不是记账表单软件，是一位 **AI 财务同事**：你把事情交给他，他处理，有要紧事他先告诉你，涉及钱和报税的动作由你点头。

**一句话定位**
> 你的 AI 财务同事：拍给他、说给他、转发给他，账他来记，税他来盯，钱的事你只点头。

**五个核心卖点**
1. **交给他就行**：拍小票、说一句话、转发账单，他自动填好表、小额直接存好，给你一条「已记：午餐 $18，餐饮」的回执，随时能撤销、能展开看他是怎么填的。
2. **大额与拿不准的，先问你**：金额大、口气含糊、涉及税务分类的，他不乱存，出一张确认卡片（确认 / 改一下 / 忽略）；每个判断都附依据。
3. **他会主动汇报**：打开就听到「今天我帮你做了什么、有什么等你确认」；催款、报税到期、疑似重复，提前提醒，没事就安静。
4. **AI 只管听懂，钱由程序算**：税额、工资代扣、借贷平衡全由固定规则算准，AI 不碰一分钱；离线也能用，账在你自己手里。
5. **加美税务与按需生长**：GST/HST 对比、T2125 / Schedule C 汇总、工资与 T4、会计师交接包；发票、工资、里程等用到才添加。

**对用户说话的语气**：像同事，不像工具——「我帮你记好了，不对点这里改」，而不是「操作成功」。

## 五、与旧版和同类的差异

| 维度 | 旧版 JoshMoney | 本产品 | 同类（QuickBooks Self-Employed / Wave / FreshBooks） |
| :--- | :--- | :--- | :--- |
| 记账方式 | 手动录入 | 拍 / 说 / 转发，AI 自动填表，小额直接存、大额先问你，可撤销 | 手动或银行同步，AI 弱 |
| 算钱 | 本地引擎 | 同一套引擎 + 446 项标准用例保护 | 云端算，不可验证 |
| 离线 | 支持 | 支持，且新增云同步（可选） | 基本需联网 |
| 数据归属 | 本机 | 本机 + 你自己的网盘；可导出 | 厂商云 |
| 扩展 | 固定功能 | 按需添加模块 | 套餐捆绑 |
| AI 接入 | 无 | 开放接口（MCP），可连外部 AI | 基本无 |
| 税务 | 加美 | 加美，含对比与会计师交接包 | 依套餐 |

> 同类对比为定位性描述，上架前需 JOSHUA 核对事实，避免写出无法证实的比较。

## 六、商店文案草稿（突出「AI 同事帮你理财务」）

### iOS 简体中文
- **名称**：OpenBizBooks
- **副标题**（≤30 字）：你的 AI 财务同事，拍说转发就记账
- **推广文本**（≤170 字）：把小票、账单和一句话交给 Bibi，他自动填表记账，小额直接存、大额先问你，每笔都能撤销。税额与工资由程序算准，AI 不碰一分钱。离线可用，支持加拿大与美国报税。
- **关键词**：AI记账,财务助理,报税,发票,工资,小票,个体户,GST,HST,T2125
- **描述**：
  > 一位懂生意的 AI 财务同事，专为个体户、承包商和小微企业打造。
  >
  > 你只管拍小票、说一句话、转发账单。他自动识别、填好表并保存：小额高把握的直接记好，给你一条回执「已记：午餐 $18，餐饮」，不对可以改，也可以一键撤销；金额大、说得含糊、涉及税务分类的，他会先出确认卡片等你点头，绝不乱存。
  >
  > 【他会替你做】
  > · 打开就汇报：今天帮你做了什么，有哪些等你确认
  > · 记日子：报税、交税、发薪、发票到期，提前提醒；逾期了替你起草催款话术
  > · 每个数字都能点开看依据，一路追到那张小票
  >
  > 【为什么放心】
  > · AI 只负责听懂，税额、工资代扣和借贷平衡由固定规则精确计算，AI 不碰一分钱
  > · 离线可用，账在你自己的手机上；小票原图存你自己的 Google Drive
  > · 加拿大 GST/HST 常规与简易法对比，T2125 / Schedule C 汇总，一键交给会计师
  > · 发票、工资、里程、固定资产用到才添加
  > · 老用户登录后，旧账本自动带过来
  >
  > 适合：水管工、装修队、清洁、摄影、网约车司机等个体经营者，以及带几个员工的小店。
  >
  > 税务提示：本应用提供记账与汇总参考，正式申报请以注册会计师或当地税务局核定为准。

### Google Play 简体中文
- **标题**：OpenBizBooks：AI 财务同事
- **简短说明**（≤80 字）：拍小票、说一句话，AI 同事自动记账，大额先问你；发票、工资、加美报税，离线可用。

### English (iOS en-CA / Google Play en-US)
- **Name**: OpenBizBooks
- **Subtitle**: Your AI bookkeeper. Snap, say, forward.
- **Promotional text**: Hand receipts, bills and one-line notes to Bibi. He fills in the entry and saves it, small amounts right away, big or unclear ones after asking you. Every entry can be undone. Taxes and payroll are calculated by fixed rules, never by AI.
- **Short description (Play)**: Your AI bookkeeping colleague: snap, say or forward, and it's done. Invoices, payroll, CA/US tax, offline.
- **Description**:
  > An AI finance colleague for sole proprietors, contractors and small businesses.
  >
  > Snap a receipt, say a sentence or forward a bill. Bibi reads it, fills in the entry and saves it: small, clear-cut items are recorded right away with a receipt like "Recorded: Lunch $18, Meals", which you can edit or undo in one tap. Large, unclear or tax-sensitive items wait for your OK on a confirmation card. Nothing is guessed.
  >
  > · Opens with a briefing: what he did today and what needs your decision
  > · Remembers deadlines: tax dates, payroll, invoice due dates; drafts the follow-up for overdue payments
  > · Every number can be traced back to the receipt
  > · AI understands your words; deterministic rules do all the math
  > · Works offline; receipt photos stay in your own Google Drive
  > · GST/HST regular vs. Quick Method, T2125 and Schedule C summaries, accountant hand-off
  > · Add invoices, payroll, mileage and assets only when you need them
  >
  > Tax figures are for reference. Please file with a licensed accountant or your tax authority.

> 文案红线自查：未使用「永久免费」；未写定价；未含工程黑话；「小额直接存」对应设置里可调的自动保存上限（默认 $1,000 以下且不涉税务敏感分类）。

## 七、待 JOSHUA 定的产品问题
- P-1 是否采用「四栏 + 居中记一笔」（同 UI-REDESIGN D-1）；
- P-2 对外一句话定位选哪句（上面那句，或更偏「报税」：「个体户的加美报税助手」）；
- P-3 首批目标市场是否只写加拿大 + 美国（现文案如此）；
- P-4 对比同类是否在商店文案里点名（推荐**不点名**，只在官网写）。
