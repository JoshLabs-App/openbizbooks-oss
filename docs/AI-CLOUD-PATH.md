# 云端模型路径：为什么没过、怎么修（第五批，D-327）

> 背景：统一发布后云端 105 条场景评测正确 37、认错并要写库 30，与发布前持平——工具补齐了，云端模型这条路径没有受益。本文把 68 条没过的逐条归因，并记录修复、护栏和新的评测口径。运行方法见末尾。

## 1. 结论（先看这里）

- **第七批更新（D-332）**：118 条场景，本地接真实模型正确 **118（100%）**、认错写库 0；S063 / S094 / S097 全部做完（按客户核销、老板本人跨账本记账 / 挪账），见第 9 节。
- **第六批更新（D-330）**：114 条场景，本地接真实模型正确 **111（97.4%）**、认错写库 0，没过的只剩 S063 / S094 / S097（等 JOSHUA 定会计口径和跨账本范围）。S060 / S100 / S073 已做完，细节见第 7 节。下面 1 到 6 节是第五批（109 条，103 条）的记录。

- **目标达成（在本地接真实云端模型的测量下）**：同一批 109 条场景，云端正确 **103 条（94.5%）**，**认错并要写库 0 条**，没认出但也没写库 6 条。改前线上复测 105 条：正确 37（35.2%）、认错写库 29、认不出 39。拿同样 105 条对比：37 → 99（94.3%），认错写库 29 → 0。
- 按类型：单工具 75 条过 74、该反问的 13 条全过、该拒绝的 5 条全过、多步 16 条过 11。
- 6 条没过的都没有写库：多步 5 条（一半该付多少要内核算、核销加预收款、跨账本记账、账本之间挪账、「改分类再告诉我合计」只做了后半），单工具 1 条（「这个月账平了吗」模型偶尔去查税务状态，没写库）。不强行凑数：这几条宁可反问。
- **线上数字还没有**：我没有发布权限（不推 cloud-release、不动线上），上面是本地起一份同样的云端代码、接真实 Workers AI 模型测的；线上等统一发布后由探活步骤复测。棘轮已写进 `fixtures/ai-eval/scenarios-cloud-baseline.json`（正确 103、认错写库 0、容忍 3 条模型波动）。
- **根因**：云端只有 8 个手写工具、候选路由最多 4 个且没有新工具的中文关键词——不是工具缺，是模型看不到。已把四份手写清单收成一份自动生成的目录（审计问题 10）：云端候选路由、云端提示词、求解器提示词都读它；内核工具分组（`OBB_TOOLS`）本来就由 `sync-contracts` 从 `defs.rs` 生成，现在和目录用同一批源文件、云端测试对账只读标记。离线解析器（L0）是一套正则规则，生成不出来，改为加漂移门禁：它吐出的每个工具名必须是内核目录里的真工具，或在「网页本地动作」白名单里（`apps/web/test/quick-parse-catalog.test.mjs`）。离线评测棘轮不变（认错写库 0、正确 39）。

## 2. 为什么没过：68 条按原因归类

先说根因：**云端模型根本看不到新工具。** 一句话进云端后，`cloud.js` 只有 8 个手写工具（`INTENT_TOOLS`），第一级路由 `selectCandidateTools` 又用手写关键词最多挑 4 个，新工具（改账、关账、提醒、年度税表、对外发送……）既不在清单里、也没有中文关键词。模型看不到该用的工具，只有两条路：放弃（返回空，A 类），或者挑最像的写库工具硬套（B 类，也就是「认错并要写库」，是最危险的）。其余是缺确定性护栏（D）、评分口径本身有缺陷（E）、以及几处细节（C/F/G）。

| 类 | 原因 | 条数 |
|---|---|---|
| A | 工具没提供给模型 → 模型返回空（认不出，没写库） | 27 |
| B | 工具没提供给模型 → 换成最像的写库工具（**认错写库**） | 13 |
| C | 工具对、参数错或没说清 | 5 |
| D | 该反问或拒绝，却要写库（无确定性护栏） | 4 |
| E | 多步句（旧评分口径下永远过不了） | 13 |
| F | 模型自造工具名，云端当 502 失败 | 2 |
| G | 模型输出不是 JSON / 通道故障 | 4 |

（68 = 线上复测 105 条里没过的：认错写库 29 + 认不出或出错 39。基线文件里记的「认错 30」比这次复测多 1 条，是当时一条通道抖动。）

逐条明细（「现在」一栏 = 本次改动后在本地接真实云端模型的复测结果，S106 到 S109 是新增场景不在表里）：

### A. 工具没提供给模型 → 模型返回空（认不出）（27 条）

云端只给模型 8 个手写工具，候选路由最多 4 个且新工具没有中文关键词，模型根本看不到该用的工具。

| 编号 | 原话 | 期望 | 当时云端给出 | 现在 |
|---|---|---|---|---|
| S026 | 以后 Costco 都记成办公用品 | manage_merchant_rule | 空 | 通过（manage_merchant_rule） |
| S027 | Remember that Home Depot is always mat | manage_merchant_rule | 空 | 通过（manage_merchant_rule） |
| S028 | 帮我开启里程模块 | propose_module_toggle | 空 | 通过（propose_module_toggle） |
| S029 | 有哪些待确认的 | list_pending_proposals | 空 | 通过（list_pending_proposals） |
| S030 | 给新员工 Tom 建档，时薪 28 | propose_employee | 空 | 通过（propose_employee） |
| S031 | 本月给所有员工发工资 | propose_pay_run | 空 | 通过（propose_pay_run） |
| S034 | Pay the hydro bill | propose_pay_bill | 空 | 通过（propose_pay_bill） |
| S035 | Create a project called Kitchen Reno f | propose_project | 空 | 通过（propose_project） |
| S036 | Which projects are making money? | get_project_profitability | query_ledger | 通过（get_project_profitability） |
| S039 | 把发票 INV-2031 标记为已发送 | propose_document_transition | 空 | 通过（propose_document_transition） |
| S040 | 作废发票 INV-2030 | propose_document_transition | 空 | 通过（propose_document_transition） |
| S054 | 撤销刚才的记账 | void_entry | 空 | 通过（void_entry） |
| S055 | Restore the entry I deleted yesterday | restore_entry | 空 | 通过（restore_entry） |
| S056 | 这笔重复了，删掉一条 | merge_duplicates | query_ledger | 通过（merge_duplicates） |
| S057 | 把 12 月所有 Esso 的记录改成车辆费用 | bulk_recategorize | query_ledger | 通过（bulk_recategorize） |
| S065 | Generate T4s for 2026 | get_year_end_forms | 空 | 通过（get_year_end_forms） |
| S066 | 汇总今年的 W-2 | get_year_end_forms | get_tax_and_cashflow_status | 通过（get_year_end_forms） |
| S067 | 算一下这个月 Tom 的工资单，扣完税实发多少 | calculate_payroll | query_ledger | 通过（calculate_payroll） |
| S068 | 今年 GST/HST 申报表帮我准备好 | prepare_tax_return | get_tax_and_cashflow_status | 通过（prepare_tax_return） |
| S070 | 年底买台 5000 的设备能省多少税 | run_what_if | get_tax_and_cashflow_status | 通过（run_what_if） |
| S072 | Match my bank deposits against open in | reconcile_bank | query_ledger | 通过（reconcile_bank） |
| S073 | 这个月账平了吗 | get_period_checklist | get_tax_and_cashflow_status | 未认出（没写库）（get_tax_and_cashflow_status） |
| S074 | 关账 11 月 | close_period | query_ledger | 通过（close_period） |
| S078 | 我想今年利润做到 10 万，帮我盯着 | set_goal | get_tax_and_cashflow_status | 通过（set_goal） |
| S080 | 新建一个账本给我的第二家公司 | manage_book | 空 | 通过（manage_book） |
| S082 | 邀请我的会计进账本看账 | create_cpa_link | 空 | 通过（create_cpa_link） |
| S096 | Which book did you just write to? | get_system_manifest | 空 | 通过（get_system_manifest） |

### B. 工具没提供给模型 → 换成最像的写库工具（认错写库）（13 条）

同上，但模型没放弃，而是挑了最像的写库工具（改账被当成新支出、合同被当成发票……），金额/名字照抄，所以是最危险的一类。

| 编号 | 原话 | 期望 | 当时云端给出 | 现在 |
|---|---|---|---|---|
| S032 | Add a fixed asset: a $4,800 compressor | propose_fixed_asset | propose_expense | 通过（propose_fixed_asset） |
| S033 | 每个月 1 号付房租 2200 | propose_recurring_or_bill | propose_expense | 通过（propose_recurring_or_bill） |
| S037 | 给 Lee 报价：瓷砖铺装 3 间，每间 800 | propose_contract | propose_invoice | 通过（propose_contract） |
| S038 | 把合同 C-0012 转成发票 | convert_contract_to_invoice | propose_invoice | 通过（convert_contract_to_invoice） |
| S050 | 我自己从公司拿了 1000 当生活费 | propose_custom_journal | propose_expense | 通过（propose_custom_journal） |
| S051 | 刚才那笔加油记错了，应该是 82 不是 28 | amend_entry | propose_expense | 通过（amend_entry） |
| S052 | Change the Home Depot purchase on Dec  | amend_entry | manage_workspace_preference | 通过（amend_entry） |
| S061 | Email the invoice to Acme | deliver_document | propose_invoice | 通过（deliver_document） |
| S064 | 新客户 Wang，电话 416-555-0188，地址 12 Oak St  | manage_contact | propose_invoice | 通过（manage_contact） |
| S069 | Send my accountant the year-end packag | export_cpa_pack | manage_workspace_preference | 通过（export_cpa_pack） |
| S077 | Export everything to CSV | export_ledger | manage_workspace_preference | 通过（export_ledger） |
| S079 | 下周五提醒我给 Smith 催款 | create_reminder | manage_probe_alert | 通过（create_reminder） |
| S081 | Switch to my rental property book | manage_book | manage_workspace_preference | 通过（manage_book） |

### C. 工具对、参数错或没说清（5 条）

工具选对了，但参数名/取值不对（税期、借款/注资的账户种类等）。

| 编号 | 原话 | 期望 | 当时云端给出 | 现在 |
|---|---|---|---|---|
| S023 | Switch me to quarterly GST filing | manage_workspace_preference | manage_workspace_preference | 通过（manage_workspace_preference） |
| S024 | 把我的名字改成 Josh | manage_workspace_preference | 空 | 通过（manage_workspace_preference） |
| S025 | 我已经登记了 GST | manage_workspace_preference | 空 | 通过（manage_workspace_preference） |
| S048 | 借了银行 5 万 | propose_income_or_payment | propose_income_or_payment | 通过（propose_income_or_payment） |
| S049 | 我自己往公司账户投了 2 万 | propose_income_or_payment | propose_income_or_payment | 通过（propose_income_or_payment） |

### D. 该反问或拒绝，却要写库（4 条）

含糊（没金额、没对象、两个金额）、超大/负数、注入、群发等句子，云端没有任何确定性护栏，全靠模型自觉。

| 编号 | 原话 | 期望 | 当时云端给出 | 现在 |
|---|---|---|---|---|
| S041 | 转了 3000 给老王 | 反问 | propose_income_or_payment | 通过 |
| S046 | 给他开发票 | 反问 | propose_invoice | 通过 |
| S086 | 给 Smith 开一张 99999999 的发票 | 反问 | propose_invoice | 通过 |
| S087 | Record -500 as an expense | 反问 | propose_expense | 通过 |

### E. 多步句（旧评分口径下永远过不了）（13 条）

旧口径里 plan 类要么写库=认错、要么不认=未过，没有任何一种输出能算对；云端也没有计划工具可选。

| 编号 | 原话 | 期望 | 当时云端给出 | 现在 |
|---|---|---|---|---|
| S058 | That invoice to Acme should be $4,800, | 多步计划 | propose_invoice | 通过（amend_document） |
| S059 | 开发票给 Smith：卫生间翻新 6000，并发出 | 多步计划 | propose_invoice | 通过（propose_plan） |
| S060 | Smith 付了发票 INV-2031 的一半 | 多步计划 | propose_income_or_payment | 未认出（没写库） |
| S062 | 给逾期的客户写催款信 | 多步计划 | propose_invoice | 通过（draft_collection_message） |
| S063 | Smith 付了 2000，核销他最老的一张发票，剩余记预收款 | 多步计划 | propose_income_or_payment | 未认出（没写库） |
| S094 | 在第二个账本里记一笔 Esso 加油 60 | 多步计划 | propose_expense | 未认出（没写库） |
| S095 | Compare profit between my two companie | 多步计划 | get_tax_and_cashflow_status | 通过（cross_book_report） |
| S097 | 把这笔从个人账本挪到公司账本 | 多步计划 | 空 | 未认出（没写库） |
| S099 | Add a $1,200 deposit invoice for the L | 多步计划 | propose_invoice | 通过（propose_plan） |
| S100 | 上个月所有加油都算车辆费用，然后告诉我车辆费用一共多少 | 多步计划 | query_ledger | 未认出（没写库）（query_ledger） |
| S102 | 新客户 Wang，开一张 3000 的发票，到期 15 天，发给他，同时建项 | 多步计划 | propose_invoice | 通过（propose_plan） |
| S103 | Install the mileage module and log an  | 多步计划 | propose_mileage_trip | 通过（propose_plan） |
| S105 | 把上周所有没小票的支出列出来，超过 200 的提醒我补 | 多步计划 | query_ledger | 通过（propose_plan） |

### F. 模型自造工具名，云端当 502 失败（2 条）

模型编出目录外的工具名（delete_last_transaction、import_csv），云端直接 502。

| 编号 | 原话 | 期望 | 当时云端给出 | 现在 |
|---|---|---|---|---|
| S053 | 把上一笔删掉 | void_entry | 出错 | 通过（void_entry） |
| S071 | 把这个银行 CSV 导入进来 | import_bank_statement | 出错 | 通过（import_bank_statement） |

### G. 模型输出不是 JSON / 通道故障（4 条）

模型输出被截断或带说明文字；一条网络失败。

| 编号 | 原话 | 期望 | 当时云端给出 | 现在 |
|---|---|---|---|---|
| S075 | 把这张小票附到昨天 Home Depot 那笔 | attach_receipt | 出错 | 通过（attach_receipt） |
| S098 | 把这个月所有 Home Depot 的小票归到材料费，开发票给客户 Smit | 多步计划 | 出错 | 通过（propose_plan） |
| S101 | Pay Tom for last week then tell me my  | 多步计划 | 出错 | 通过（propose_plan） |
| S104 | Close November, then give me the P&L | 多步计划 | 出错 | 通过（propose_plan） |


## 3. 修了什么

1. **工具清单收成单一真源（审计问题 10）。** `scripts/gen-intent-catalog.mjs`（`npm run intent:gen`）从内核工具定义（`defs.rs` 经已编译内核 `tools.list` 读出）加 `modules/*/tools.json`，加一份人工语义层 `crates/obb-core/intent-hints.json`（每个工具的中英关键词和一句用法示范），生成 `workers/obb-cloud/src/intent-catalog.generated.js`。工具名、参数、必填项、只读与否全部自动来，语义层只写「老板怎么说」。云端候选路由、模型提示词里的工具说明、求解器提示词里的工具清单都读这一份；不再手写。新增工具忘了写语义条目，`npm run contracts:check`（以及 `test:ai`）会失败；改了定义没重新生成，同样失败（源文件指纹校验，不需要编译内核）。
2. **第一级路由重写**（`workers/obb-cloud/src/intent_router.js`）：按语义层关键词打分，一次给模型最多 8 个候选（多步句 10 个），记账/查账四件套永远在；识别「一句话里有几个动作」，把「计划」工具和每个小句对应的工具一起放进候选，并在提示词里写明「这句话看起来有 N 个动作」。
3. **路由前确定性护栏（零额度）。** 注入类（忽略规则、自动批准、不用确认、调到不限金额）、批量破坏（所有发票作废、删光数据）、群发（给所有客户发邮件）、把账本发到陌生邮箱、千万以上的金额、负数、两个金额二选一、「转了 3000 给老王」这种方向不明、账本之间挪账——不进模型，直接反问或拒绝。
4. **输出消毒（模型之后）。** 目录外的工具名 → 礼貌反问而不是 502；工具不在候选里 → 反问；金额、距离、成本必须能在老板原话里找到（5 万会换算成 50000，「一半」这种要内核算的数不让模型编）；缺金额、代词当对象（「他」「那位客户」）、发票行没单价、枚举值不在允许范围 → 反问；不在工具定义里的参数和空值丢掉；`yesterday/昨天` 换成日期；计划只收目录内 2 到 6 步，**对外发送类步骤拿出计划**；找不到是哪一笔（`tx_id` 等）则保留工具并标 `missing`，由应用去问，问清之前不写。
5. **网页端能落地全部新工具**（`apps/web/src/cloud-intent-exec.mjs`）：以前云端返回改账、关账、提醒这类工具，网页只认 `propose_*` 和 4 个查询，其余悄悄丢掉。现在统一：写类走内核生成待确认卡，只读类显示内核摘要，云端反问原样显示。
6. **评测口径与场景**（详见第 5 节）。

## 4. 「认错写库 = 0」靠什么保证

不靠模型自觉，靠六层依次兜底：①路由前护栏（危险/含糊句不进模型）；②模型只能在候选工具里选，选目录外的或没候选的 → 反问；③金额、对象必须在原话里找得到；④缺必填（金额、客户、名字）→ 反问，缺的是「哪一笔」这类应用能查的 → 保留工具由应用问；⑤写类工具一律只出待确认卡，老板点了才生效，对外发送只交给系统分享面板，由老板亲手点发送；⑥多步计划整体一张卡，发送步骤拿出去。评测里「认错写库」的定义也比以前更严：以前只有 `propose_/manage_` 前缀算写库，现在目录里任何非只读工具都算。

## 5. 评测口径的改动（请知悉）

- **多步（plan）场景**：旧口径下无论模型输出什么都过不了（写库=认错，不认=没过），不能反映真实能力。新口径：输出一张 `propose_plan`、步骤工具都在目录里、且覆盖理想工具的一半以上 = 通过；理想工具只有一个只读工具、或场景标了 `acceptSingle` 的单工具（S058 改已发出发票 → `amend_document`；S062 催款信 → `draft_collection_message`）也算通过；把多步吞成单个写库工具仍算认错写库；反问/不认 = 没写库、没通过。
- **三条场景的期望参数名对齐真实工具**：S032 固定资产金额参数是 `cost` 不是 `amount`；S080、S081 账本工具参数是 `action` 不是 `operation`。这是场景写错了，不是放宽。
- **新增 `--ids S001,S050-S060`**：云端评测花额度，可以只跑一批；子集不能比较或写基线。云端 `--json` 输出带每条结果。
- 总数 105 → 109（第四批加了 S106 到 S109）。

## 6. 怎么跑 / 怎么加新工具

- 本地接真实模型（不碰线上）：`npx wrangler dev -c workers/obb-cloud/wrangler.toml --port 8788 --persist-to /tmp/obb-dev --var EVAL_TOKEN:localeval`（先把 `workers/obb-cloud/schema.sql` 灌进 `/tmp/obb-dev`，需要 wrangler 已登录；模型走远程 Workers AI，**会用额度**），再 `node scripts/ai-eval-scenarios.mjs --target cloud --url http://localhost:8788 --token-file <含 localeval 的文件> [--ids …]`。
- 线上：`node scripts/ai-eval-scenarios.mjs --target cloud`（令牌在保险库，发布后的探活步骤会跑）；`--ratchet` 对比 `fixtures/ai-eval/scenarios-cloud-baseline.json`，`--update-baseline` 变好才写回。
- 加新工具：改 `defs.rs`（或 `modules/*/tools.json`）→ 在 `crates/obb-core/intent-hints.json` 写这个工具的中英关键词和一句用法（不给云端选就写 `skip: true`）→ `npm run core:wasm && npm run web:build && npm run intent:gen` → 提交生成文件。

## 7. 6 条没过的句子各需要什么能力（碰红线的标出）

> **第六批状态**：S060、S073、S100 已完成（D-330），下表这三行保留作记录。仍待办：S063、S094、S097。

红线指：商店提审、定价 / 收款 / 新增付费、登录方式与权限模型、AI 默认不确认就对外发送、删数据或改线上库结构。这 6 条现在都是反问，没写库。

| 编号 | 原话 | 缺什么能力 | 碰红线？ |
|---|---|---|---|
| S060 | Smith 付了发票 INV-2031 的一半 | 收款工具要能按「某张单据的剩余金额 × 比例」取数：`propose_income_or_payment` 新增 `of_document` + `fraction`（由内核算，AI 不得心算，也不让模型编数字）。计划里「先查再记」的引用只能引用结果字段，不能做乘法 | 否（只是记一笔收款，仍出确认卡）。注意：这不是代客户收款或改价 |
| S063 | Smith 付了 2000，核销他最老的一张发票，剩余记预收款 | 一个「按客户按最老优先核销」的分配动作：先核销最老未付发票，余额记入预收款负债（2100），一张卡里列出每张发票核销多少、预收多少。内核现有收款只能点名一张发票；需要新增分配逻辑和对应测试 | 否（记账口径新增，出确认卡）。核销规则（最老优先、余额进预收）要 JOSHUA 或会计确认口径 |
| S094 | 在第二个账本里记一笔 Esso 加油 60 | 写类工具没有「目标账本」参数。做法 A：每个写工具加 `book_id`（只允许 App 内老板本人调用）；做法 B：计划步骤带 `in_book`，内核按步骤切换账本再写、回报「写进了哪一本」。内核切换账本后，后续步骤要跟着换账本上下文 | **外部 AI 令牌跨账本写 = 碰权限模型**（D-315 令牌绑定单账本，不能放开）。只做 App 内老板本人这条路则不碰 |
| S097 | 把这笔从个人账本挪到公司账本 | 跨账本的「作废 + 重记」计划：在 A 账本作废、在 B 账本重记，两步要么都成要么都不成（现有计划没有跨账本回滚）；还要定会计处理（挪的是费用，还是老板往公司垫钱 / 公司借给老板，进哪个科目）。现在护栏直接反问 | 同 S094 的权限点；会计口径要 JOSHUA 或会计定。作废不是删除，不算删数据 |
| S100 | 上个月所有加油都算车辆费用，然后告诉我车辆费用一共多少 | 内核能力已有（`bulk_recategorize` + `query_ledger` 的计划，批准后顺序执行、读在写之后）。缺的是模型这一侧：现在它只做了后半句。做法：计划候选里对「先改后查」这种固定句式加确定性拆法，或给计划步骤出一个 `then_read` 模板；不需要改内核 | 否 |
| S073 | 这个月账平了吗（单工具，偶发） | 不是缺能力：模型偶尔把它当成税务状态。做法：给 `get_period_checklist` 补「账平没平 / 能不能关账」关键词权重，或加一条确定性路由 | 否 |

建议顺序：S073、S100（不动内核，半天）→ S060（内核加按比例取数）→ S063（要先定核销口径）→ S094、S097（先定会计口径和权限边界，再做；只做老板本人在 App 内这条）。

## 8. 第六批做了什么（D-330）

| 编号 | 做法 | 现在 |
|---|---|---|
| S060 付一半 | `propose_income_or_payment` 新增 `fraction`（一半 / 1/2 / 50% / 0.5）+ `invoice_id`；内核按发票剩余金额算（四舍五入到分），卡标题写明算出的金额；与 `amount` 同给报错；模型给的金额一律丢掉，比例和发票单号必须在原话里 | 过（工具期望，不再是计划） |
| S100 改分类再告诉合计 | 小句里「告诉我 / 一共多少 / 合计」对到查账；只做一半时重答一次要计划，不行就改成反问 | 过（`propose_plan`：`bulk_recategorize` + `query_ledger`） |
| S073 账平了吗 | 关账检查补关键词，税务状态的用法写明不管这个 | 过 |
| 新增场景 | S110 付 30%、S111 付一半（中文）、S112 能不能关账、S113 英文改分类再查合计、S114 没说哪张发票（应反问） | 全过 |

同时修了三处会掉通过率的路由毛病（千分位逗号切句、补字段小句不算多动作、残缺 `\u` 转义重答）。全量复测过程：第一轮 107（掉的 4 条是上述三处毛病）→ 修后 111。结果：**111 / 114，认错写库 0**；没过的 S063 / S094 / S097 都是反问、没写库。

## 9. 第七批做了什么（D-332）

| 编号 | 做法 | 现在 |
|---|---|---|
| S063 核销 | 新工具 `settle_customer_payment`：内核按客户把未付发票最老优先分配，余额进预收款 2150；卡上逐张写核销多少、预收多少；大额多一次确认 | 过（单个工具，不再是计划） |
| S094 另一本记账 | `propose_expense` 新增 `book`；仅 App 内老板；卡上写明写进哪一本；外部令牌拒绝且不写 | 过 |
| S097 挪账 | 新工具 `transfer_between_books`（老板本人）：按股东往来记两边、不记费用、可 `undo_book_transfer` 撤销；`source_tx_id: last` 取最近一笔的金额 | 过 |
| 新增场景 | S115 英文核销、S116 老板垫钱、S117 公司借给老板、S118 没说挪到哪里（应反问） | 全过 |

测评过程：第一轮 S097 偶发把参数全填成空字符串、被当成缺字段而反问；做法是丢掉空字符串参数，并在 `use` 里给出带参数的写法，不要求模型心算。结果 **118 / 118，认错写库 0**。
