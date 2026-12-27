# O-28 / O-29 改动：2026 加拿大黄金样例逐条变化（分支 `JoshLabs/o27-o28-calc-fixes`，未合并 main）

> 旧值 = `fixtures/golden/payroll-ca.json` 原先锁着的引擎输出（不是 CRA 官方数）；新值 = 新算法输出。2026 的 PDOC 对照 22 条（`/tmp` 取数，见 README）新算法全部逐分一致，旧算法 7 条差 1 分。

## 一、金额大变（3 条）：奖金口径 / 额外扣税不再分摊到联邦、省

- 第 130 条「ON biweekly TD1 claims + extra tax」：federalTax 199.27→167.93；provincialTax 118.64→99.98
- 第 132 条「ON biweekly bonus + vacation + overtime」：federalTax 254.3→442.91；provincialTax 136.95→221.7；incomeTax 391.25→664.61；netPay 2882.89→2609.53
- 第 133 条「BC monthly commission + other deduction」：federalTax 448.66→541.73；provincialTax 200.39→235.35；incomeTax 649.05→777.08；netPay 4451.4→4323.37

## 二、只差 1 分（42 条）：联邦、省分别取整再相加

- 第 10 条「BC weekly 1500 jan-edition」：federalTax 170.58→170.57；incomeTax 242.02→242.01；netPay 1148.28→1148.29
- 第 11 条「BC weekly 4000 jan-edition」：federalTax 787.51→787.52；incomeTax 1173.93→1173.94；netPay 2526.87→2526.86
- 第 12 条「BC biweekly 1200 jan-edition」：federalTax 59.71→59.72；incomeTax 75.73→75.74；netPay 1041.32→1041.31
- 第 13 条「BC biweekly 2184 jan-edition」：federalTax 187.04→187.03；incomeTax 269.82→269.81；netPay 1756.64→1756.65
- 第 16 条「BC monthly 5000 jan-edition」：federalTax 444.85→444.86；incomeTax 643.75→643.76；netPay 3994.6→3994.59
- 第 21 条「AB biweekly 1200 jan-edition」：federalTax 59.71→59.72；incomeTax 79.02→79.03；netPay 1038.03→1038.02
- 第 29 条「SK weekly 4000 jan-edition」：provincialTax 442.86→442.87；incomeTax 1230.38→1230.39；netPay 2470.42→2470.41
- 第 32 条「SK biweekly 8000 jan-edition」：federalTax 1575.04→1575.03；incomeTax 2460.77→2460.76；netPay 4940.84→4940.85
- 第 34 条「SK monthly 5000 jan-edition」：provincialTax 316.83→316.84；incomeTax 761.69→761.7；netPay 3876.66→3876.65
- 第 35 条「SK monthly 16000 jan-edition」：provincialTax 1727.69→1727.68；incomeTax 4753.57→4753.56；netPay 10050.98→10050.99
- 第 36 条「MB weekly 600 jan-edition」：provincialTax 27.54→27.55；incomeTax 57.4→57.41；netPay 501.12→501.11
- 第 37 条「MB weekly 1500 jan-edition」：federalTax 170.58→170.57；incomeTax 299.95→299.94；netPay 1090.35→1090.36
- 第 38 条「MB weekly 4000 jan-edition」：federalTax 787.51→787.52；incomeTax 1328.17→1328.18；netPay 2372.63→2372.62
- 第 47 条「QC weekly 4000 jan-edition」：provincialTax 760.25→760.24；incomeTax 1416.78→1416.77；netPay 2266.26→2266.27
- 第 52 条「QC monthly 5000 jan-edition」：federalTax 368.94→368.95；incomeTax 830.4→830.41；netPay 3786.47→3786.46
- 第 55 条「NS weekly 1500 jan-edition」：federalTax 170.58→170.57；incomeTax 332.99→332.98；netPay 1057.31→1057.32
- 第 59 条「NS biweekly 8000 jan-edition」：federalTax 1575.04→1575.03；incomeTax 2825.45→2825.44；netPay 4576.16→4576.17
- 第 60 条「NS monthly 2500 jan-edition」：provincialTax 117.21→117.22；incomeTax 233.66→233.67；netPay 2094.19→2094.18
- 第 61 条「NS monthly 5000 jan-edition」：provincialTax 466.32→466.33；incomeTax 911.18→911.19；netPay 3727.17→3727.16
- 第 64 条「NB weekly 1500 jan-edition」：federalTax 170.58→170.57；incomeTax 299.19→299.18；netPay 1091.11→1091.12
- 第 67 条「NB biweekly 2184 jan-edition」：federalTax 187.04→187.03；incomeTax 335.07→335.06；netPay 1691.39→1691.4
- 第 68 条「NB biweekly 8000 jan-edition」：federalTax 1575.04→1575.03；incomeTax 2619.44→2619.43；netPay 4782.17→4782.18
- 第 75 条「NL biweekly 1200 jan-edition」：provincialTax 59.74→59.75；incomeTax 119.46→119.47；netPay 997.59→997.58
- 第 77 条「NL biweekly 8000 jan-edition」：federalTax 1575.04→1575.03；incomeTax 2665.03→2665.02；netPay 4736.58→4736.59
- 第 79 条「NL monthly 5000 jan-edition」：provincialTax 393.77→393.78；incomeTax 838.63→838.64；netPay 3799.72→3799.71
- 第 81 条「PE weekly 600 jan-edition」：provincialTax 25.65→25.66；incomeTax 55.51→55.52；netPay 503.01→503.0
- 第 85 条「PE biweekly 2184 jan-edition」：federalTax 187.04→187.03；incomeTax 358.83→358.82；netPay 1667.63→1667.64
- 第 86 条「PE biweekly 8000 jan-edition」：federalTax 1575.04→1575.03；incomeTax 2759.71→2759.7；netPay 4641.9→4641.91
- 第 87 条「PE monthly 2500 jan-edition」：provincialTax 102.39→102.4；incomeTax 218.84→218.85；netPay 2109.01→2109.0
- 第 89 条「PE monthly 16000 jan-edition」：provincialTax 2315.99→2315.98；incomeTax 5341.87→5341.86；netPay 9462.68→9462.69
- 第 91 条「YT weekly 1500 jan-edition」：federalTax 170.58→170.57；incomeTax 247.21→247.2；netPay 1143.09→1143.1
- 第 94 条「YT biweekly 2184 jan-edition」：federalTax 187.04→187.03；incomeTax 272.54→272.53；netPay 1753.92→1753.93
- 第 95 条「YT biweekly 8000 jan-edition」：federalTax 1575.04→1575.03；incomeTax 2257.97→2257.96；netPay 5143.64→5143.65
- 第 100 条「NT weekly 1500 jan-edition」：federalTax 170.58→170.57；incomeTax 244.91→244.9；netPay 1145.39→1145.4
- 第 101 条「NT weekly 4000 jan-edition」：federalTax 787.51→787.52；incomeTax 1155.84→1155.85；netPay 2544.96→2544.95
- 第 103 条「NT biweekly 2184 jan-edition」：federalTax 187.04→187.03；incomeTax 268.68→268.67；netPay 1757.78→1757.79
- 第 109 条「NU weekly 1500 jan-edition」：federalTax 170.58→170.57；incomeTax 223.69→223.68；netPay 1166.61→1166.62
- 第 110 条「NU weekly 4000 jan-edition」：federalTax 787.51→787.52；incomeTax 1061.95→1061.96；netPay 2638.85→2638.84
- 第 112 条「NU biweekly 2184 jan-edition」：federalTax 187.04→187.03；incomeTax 238.37→238.36；netPay 1788.09→1788.1
- 第 120 条「SK monthly 5000 jul-edition」：provincialTax 316.83→316.84；incomeTax 761.69→761.7；netPay 3876.66→3876.65
- 第 122 条「QC monthly 5000 jul-edition」：federalTax 368.94→368.95；incomeTax 830.4→830.41；netPay 3786.47→3786.46
- 第 123 条「NS monthly 5000 jul-edition」：provincialTax 466.32→466.33；incomeTax 911.18→911.19；netPay 3727.17→3727.16
