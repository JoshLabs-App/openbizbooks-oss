# 2027 年税表录入的官方出处（O-19）

录入日期 2026-12-23。只用官方页面；每个数字都能在下面的出处里找到。内置税包 `modules/taxpacks/ca-us-2026/taxpack.json`（版本 2026.3.0）里每个新增年份块自带 `source` 字段，写明同样的出处。

## 一、加拿大工资扣缴（已录入：`payroll.caEditions["2027-jan"]`）

| 项 | 出处 |
| :--- | :--- |
| 文件 | CRA《T4127 Payroll Deductions Formulas》第 124 版，2027 年 1 月 1 日生效（T4127-JAN）；页面更新 2026-12-02（含 11-23、11-30 两次重发更新） |
| 入口 | `https://www.canada.ca/en/revenue-agency/services/forms-publications/payroll/t4127-payroll-deductions-formulas/t4127-jan.html` |
| HTML 正文 | `https://www.canada.ca/en/revenue-agency/services/forms-publications/payroll/t4127-payroll-deductions-formulas/t4127-jan/t4127-jan-payroll-deductions-formulas-computer-programs.html` |
| PDF | `https://www.canada.ca/content/dam/cra-arc/formspubs/pub/t4127-jan/t4127-01-27e.pdf` |
| CSV | 同目录 `…/t4127-jan/*-01-27e.csv`，副本在本目录 `t4127-csv/`（逐表对应下面的表号） |

表号对应：联邦与各省税阶 A / R / V / K / KP = 表 8.1（`rtsncmtrshldcnstnt-01-27e.csv`）；基本免税额、联邦 CEA、LCP、BC 的 S2、安省 T4 门槛、魁省联邦减免 = 表 8.2（`thrrtsmnts-01-27e.csv`）；CPP / QPP = 表 8.3 至 8.6；EI = 表 8.7；QPIP = 表 8.8；BPAF / BPAMB / BPAYT 公式 = 第 2 章；阿省 K5P 的 $4,993.92、BC 的 S（$690、$25,570、$44,952、3.56%）、安省 V1（$5,940、$7,603）与 S（$306）= 第 4 章第 4、5 步；每期 CPP 基本免税额 = 表 6.1（与内核原有数字一致，3,500 不变）。

核对：表 8.1 的 K / KP 常数与 A、R / V 逐档做连续性校验（`tools/build_ca.py`，全部通过）；CSV 与 HTML 正文同源。2027 年没有 7 月版，整个 2027 年用 1 月版。

要点（官方文件原话，非预测）：CPP 基本费率 4.95% 降为 4.75%（2026-04-28 联邦宣布，合计 5.75%）；BC 个人所得税阶和 NRTC 在 2027 至 2030 年暂停指数化；NL 基本免税额 2027 年 $15,495。T4127 自己写明「若依提案生效」的变动已反映在本版里，CRA 建议从 2027 年第一次发薪就用本版。

没有录入：魁省省税（不在 T4127，由 Revenu Québec 公布；该站对本机访问返回 403，也不在 JOSHUA 指定的出处范围）——魁省仍用 2026 省税表，只有联邦、QPP、EI 部分是 2027，年份护栏对魁省继续给强提示（`regionalTableYears.qcProvincial = 2026`）。

## 二、美国联邦工资预扣与 FICA（已录入：`payroll.usEditions["2027"]`）

| 项 | 出处 |
| :--- | :--- |
| 联邦预扣 | IRS《Publication 15-T (2027), Federal Income Tax Withholding Methods》`https://www.irs.gov/publications/p15t`，页面更新 2026-12-11。第 1 节「2027 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities」（STANDARD 与 Form W-4 Step 2 Checkbox 两组、三种申报身份各 8 档）；Worksheet 1A 第 1g 行：夫妻合报 $12,900、其余 $8,600 |
| 社保 / 医保 | IRS《Publication 15 (2027), (Circular E), Employer's Tax Guide》`https://www.irs.gov/publications/p15`，页面更新 2026-12-17：社保基数 $192,300，社保 6.2%，医保 1.45%，额外医保 0.9% 起点 $200,000 |
| SSA | `ssa.gov` 对本机访问返回 403，没有用；社保基数以 IRS Pub 15 (2027) 为准 |

核对：Pub 15-T 第 2 节官方「工资档表」（周、双周、半月、月、日，共 4,686 个格子）与录入的百分比表逐格对照，最大差 1 美元（官方档表按档中点取整到美元），0 格超过（`tools/verify_us.py`）。税表表格由程序从官方页面逐行解析，不手抄；每档 base 与上一档递推一致（`tools/parse_us.py`）。

没有录入：美国各州、地方（纽约市、马里兰县）所得税预扣——不在 IRS 公布范围，仍是 2026 数据；年份护栏对有州所得税的州继续给强提示（`regionalTableYears.usState = 2026`）。

## 三、里程费率（官方未发布，未改）

- IRS：`https://www.irs.gov/tax-professionals/standard-mileage-rates`，2026-12-23 查询，页面更新 2026-07-28，只有到 2026 年（2026 年 1 至 6 月 72.5 美分；2026 年 7 至 12 月 76 美分，公告 IR-2026-29）。没有 2027 年费率，不录入、不外推，里程年份提示保持。
- CRA 每公里津贴率：本机访问 canada.ca 的「benefits-allowances / automobile」页面一直超时（同站 T4127 页面能打开），没能核实；内核里的加拿大里程费率仍是 2026，提示保持。
- 注意：合并 main 的版本里 2026 年美国里程费率只有 0.725（1 至 6 月的值）；IRS 官方 7 月 1 日起 0.76（Announcement 2026-11，IRB 2026-29 第 49 页，https://www.irs.gov/irb/2026-29_irb）。已在分支 `JoshLabs/o27-o28-calc-fixes` 按日期分段改好，未合并，见 `docs/OPEN-ITEMS.md` O-27。

## 四、黄金样例

- `fixtures/golden/payroll-2027-ca.json`：29 条。期望值全部来自 CRA 官方在线计算器 PDOC（2027 年 1 月 1 日版，画面版本 2026-12-03，`https://apps.cra-arc.gc.ca/ebci/rhpd/`）：12 个省区每省一条、BC 与安省的减免区、安省附加税档、高收入联邦高档、CPP/EI 封顶与 CPP2、魁省 QPP/EI、2026-12-31 与 2027-01-01 跨年。合并 main 时（3012843）22 条逐分一致、7 条差 1 分（引擎先合计再取整）；O-28/O-29 分支改成联邦、省分别取整再相加后 29 条全部逐分一致。
- `fixtures/golden/payroll-2027-us.json`：45 条。联邦预扣按 Pub 15-T 的 Worksheet 1A 与 2027 表独立计算（不是引擎算的），逐分一致，并对照官方工资档表（≤1 美元）；FICA 对 Pub 15 (2027) 的 $192,300 与 $200,000，含 Pub 15 自带例子；2026-12-31 与 2027-01-01 跨年。
- 测试：`crates/obb-core/tests/golden_2027.rs`（两项）、`crates/obb-core/tests/tax_2027_tables.rs`（版本选择与地区提示，5 项）、`crates/obb-core/src/payroll_ca.rs` 里 BPAF / BPAMB 公式单测。2026 的 446 项黄金文件与断言一个都没动。
- T4127 自带的奖金例子（周薪 1,000 加奖金 2,500，联邦奖金税 TB = $324.21）PDOC 逐分复现；但内核对奖金 / 追溯加薪的预扣口径与它不同，见 `docs/OPEN-ITEMS.md` O-28，所以没有放进黄金样例。

## 五、文件校验（2026-12-23 取回的原件 SHA-256）

```
8eedff2b13103e4986a65006aff9964c9aadc388ae7814152e60cbcff04a273b  t4127-01-27e.pdf
940c71862884e382261b3cfb30a7b9d6cda6d3bc33dd96737bca085bc825587c  t4127-jan-27e.html
9501e18939f91079ca6cc0c4c4b0f6992fd206d98cd6755e43651e6061ddf238  t4127-jan.html（入口页）
d4157bedfeadf6e05c404d543c090090b60d60c843f125cbb24d16cd2eb6453c  irs.gov/publications/p15t
582569e7af91bbf8121b9475a895be741074aac6c71bf827dac570691fd06afa  irs.gov/publications/p15
14bfc8c61b08e2e94c4ccb616d55680c4b044783bfc26aac097be3cc711ebe75  irs.gov/tax-professionals/standard-mileage-rates
```

`tools/` 里是当时录入用的脚本（路径指向临时目录，仅供复现思路）。
