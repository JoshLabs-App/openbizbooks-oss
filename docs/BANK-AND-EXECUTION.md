# 银行直连评估（P2-2）与执行闭环评估（P2-3）

2026-12-27 调研结论。原则：不碰资金托管、不存银行凭证、不在没有真实合同/合规审查时假装已接通。

## P2-2 银行直连：结论——现在不签约，接口先行

| 聚合商 | 加拿大覆盖 | 价格（公开口径，2026-12 核查） | 判断 |
|---|---|---|---|
| Flinks | 加拿大本土、15,000+ 北美机构 | Connect 起 $500/月（200 连接），1 年期+月最低消费 | 覆盖最对口，但固定成本对当前用户量过高 |
| Plaid | 加拿大 Big 5 + 99% 存款账户（其公开口径） | 无公开价，平台费+用量报价 | 需销售报价；产品面最全 |
| MX | 北美为主、偏银行/信用社客户 | 无公开价，企业合同 | 目标客群不是独立开发者 |

来源：https://www.wplegible.com/blog/financial-data-apis-software-for-small-business/ 、https://unifiedbankings.com/blog/plaid-alternatives-canada

决策门槛（满足任一再启动签约试点）：
1. 付费用户/连接量能覆盖 $500/月固定成本（约按连接计价后仍有毛利）；
2. 定价层（P1-5）确定银行直连是付费点且价格数字拍板；
3. 完成隐私/数据驻留审查（加拿大用户银行数据出境、聚合商子处理者清单、删号时断开连接并删除聚合商侧数据）。

已落地（不花钱、不存凭证）：
- `workers/obb-cloud/src/bank_provider.js`：供应商无关接口（createLinkToken / exchangePublicToken / syncTransactions / disconnect），默认 disabled，未配置环境变量时明确返回 BANK_PROVIDER_NOT_CONFIGURED，绝不收集银行用户名密码。
- 同步回来的流水统一走现有 `import_bank_statement` 确认卡管线（与 CSV/OFX 导入同一去重/对账语义），聚合商只是又一个流水来源，不新增入账路径。
- 在签约前，用户路径是 P1-4 的 CSV/OFX/QFX/QIF 导入 + 对账标记，话术不得宣称「银行直连」。

## P2-3 执行闭环：逐项结论

| 项 | 结论 | 已落地 / 下一步 |
|---|---|---|
| 发票真发送+送达状态 | 不自建邮件发送信誉体系；保持「批准→交接系统分享/邮件草稿→老板亲手发」 | 状态语义已诚实区分 queued/handed_off，永不写 sent 冒充（P0-4 后话术已对齐）；送达回执需邮件服务商+域名信誉，列外部卡点 |
| 在线收款/支付链接 | 走支付聚合商（Stripe Payment Links 类），不碰资金托管 | 老板可在发票上填自己已有的收款链接（外部链接，OpenBizBooks 不经手资金）；自动核销需支付商 webhook+账号连接，待定价/账号决策 |
| 工资 direct deposit | 不做资金发放 | 工资单+remittance 工作表已给（P1-7）；发放走银行 payroll 服务，数据包可导出 |
| Payroll remittance / PD7A | 只给工作表，不代缴 | 月度 remittance CSV 已上线（P1-7），缴款走 CRA My Business Account |
| 报税 e-file（GST/HST、T4） | 不做电子申报 | 工作表/数据包（GST 行、T4/T4A/ROE）已给；e-file 需 CRA 认证/代表授权，列外部卡点 |
| ROE 提交 | 只给数据包 | ROE Web 录入数据包已上线（P1-7），SIN 全号不存储、原因码老板选 |

共同红线：任何执行项上线前必须满足「状态语义真实（sent 就是 sent）+ 老板确认或明确信任策略 + 合规审查」，缺一不上。
