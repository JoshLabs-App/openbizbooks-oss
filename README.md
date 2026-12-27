# OpenBizBooks — give your AI a finance brain and a real ledger

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-Remote%20Server-green.svg)](https://openbizbooks.com/developers)
[![Free to start](https://img.shields.io/badge/Free-to%20start-brightgreen.svg)](https://openbizbooks.com)
[![CI](https://github.com/JoshLabs-App/openbizbooks-oss/actions/workflows/ci.yml/badge.svg)](https://github.com/JoshLabs-App/openbizbooks-oss/actions/workflows/ci.yml)

**Your AI bookkeeping colleague: Muse, ChatGPT and Claude do the entries, so you stop typing them in one by one. What we open-sourced is the software — not your ledger. Transparent, auditable, no backdoors; your books stay yours.**

**AI 时代的财务同事：Muse / ChatGPT / Claude 帮你记账，不再一条一条录入。开源的是软件，不是你的账本——透明可查、无后门，账本只属于你。**

**Muse + finance = an AI finance teammate. ChatGPT + finance and Claude + finance too.**

Your AI talks and operates; OpenBizBooks is the ledger underneath it. Connect
Muse, ChatGPT or Claude once over MCP, and the AI you already use can read
your books, draft entries from receipts and invoices, and prepare Canadian
payroll and tax worksheets — while every number is calculated by a strict,
deterministic accounting kernel, never by the language model.

Three layers, always:

1. **AI operates** — 69 MCP tools: read the ledger, propose entries, upload
   receipts, dry-run previews, proposal status.
2. **Kernel calculates** — GST/HST/PST/QST split by province with ITC rules,
   double-entry balanced to the cent, CPP/EI/payroll, T4/T4A, remittance
   worksheets. Integer cents, golden tests.
3. **Owner sets boundaries** — by default every AI proposal waits for your
   tap. Trust rules can auto-post small routine items within your limits, and
   an optional "Allow AI to post directly" switch exists (audited,
   batch-undoable, notified). Payroll, tax filing, deletes, external sends
   and settings changes always need the owner.

OpenBizBooks never generates payment links and never touches your money.

## Official cloud vs self-hosted

- **Official cloud ([openbizbooks.com](https://openbizbooks.com/))** — free to start. Managed sync,
  backups, email sign-in, push/email reminders, desktop apps for Mac/Windows,
  and updates handled for you. Most people should use this.
- **Self-hosted (this repo)** — run the web app, kernel and Cloudflare
  workers yourself. You operate it, you secure it, you back it up. AGPL-3.0:
  if you offer a modified version as a network service, you must offer its
  complete corresponding source to your users.

The OpenBizBooks name and logo are trademarks of JoshLabs and are **not**
covered by the AGPL license — see [TRADEMARK.md](TRADEMARK.md). Forks must
use their own name.

## Disclaimer

OpenBizBooks helps you keep records and prepare worksheets. It is not tax,
legal or accounting advice, and it does not file returns or pay anyone on
your behalf. Verify figures with a qualified professional before filing.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Tax-rule changes require an official
source citation plus tests. Security reports: [SECURITY.md](SECURITY.md).

---

# OpenBizBooks —— 给你的 AI 装上财务大脑和一本真账

**Muse + 财务 = AI 自动化财务同事，ChatGPT + 财务、Claude + 财务也一样。**

你的 AI 负责说话和操作，OpenBizBooks 是它底下的账本。把 Muse、ChatGPT 或
Claude 通过 MCP 连一次，你已经在用的 AI 就能读账、按小票发票拟录入、备加拿大
工资与税务工作表——每一个数字都由严苛的确定性记账内核计算，绝不让语言模型算账。

三层逻辑不变：**AI 操作**（69 个 MCP 工具）／**内核算钱**（按省分税、借贷配平到分、
CPP/EI/T4/T4A/汇缴工作表）／**老板定边界**（默认逐张确认；信任规则额度内自动；
可选「允许 AI 直接入账」开关，有审计可撤销会通知；发工资、报税、删除、对外发送、
改设置永远要老板确认）。OpenBizBooks 永不生成收款链接、永不经手你的钱。

## 官方云版 vs 自托管

- **官方云版（[openbizbooks.com](https://openbizbooks.com/)）**：免费开始。托管同步、备份、邮箱登录、
  推送/邮件提醒、Mac/Windows 桌面版与自动更新都替你打理。多数人用这个。
- **自托管（本仓库）**：自己跑 web 应用、内核与 Cloudflare workers，
  自己运营、自己保障安全、自己备份。AGPL-3.0：以网络服务形式提供修改版时，
  须向用户提供完整对应源代码。

OpenBizBooks 名称与标志为 JoshLabs 商标，不在 AGPL 授权内，见
[TRADEMARK.md](TRADEMARK.md)，分支须用自己的名字。

## 免责声明

OpenBizBooks 帮你记账和准备工作表，不构成税务、法律或会计建议，
不代你报税或付款。申报前请与合格专业人士核对数字。

## 贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)；税务规则改动须附官方来源与测试。
安全报告见 [SECURITY.md](SECURITY.md)。
