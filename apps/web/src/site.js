// 用途：OpenBizBooks 官网交互脚本（中英双语、深浅主题、微粒物理场、自动轮播舞台、聚光卡片与试玩演示）。
(function () {
  'use strict';

  var ZH = {
    'title.index': 'OpenBizBooks · 你的 AI 财务同事',
    'title.dev': 'OpenBizBooks 开发者文档 · AI 财务同事 MCP 接口',
    'title.privacy': '隐私政策 · OpenBizBooks',
    'title.terms': '服务条款 · OpenBizBooks',
    'title.support': '帮助与支持 · OpenBizBooks',
    'skip': '跳到正文',
    'nav.diff': '为什么不是一回事',
    'nav.together': '3.0 共事方式',
    'nav.try': '试着交代一句',
    'nav.grows': '按需生长',
    'nav.dev': '开发者 MCP',
    'cta.tryNav': '试聊一句 ↗',
    'cta.open': '打开应用',
    'cta.try': '试着交代一笔活',
    'cta.heroOpen': '免费开始，请进你的生意 →',
    'ann.badge': '零图片服务器',
    'ann.text': '所有票据原图直进你自己的 Google 硬盘，绝不入我们的服务器。',
    'ann.cta': '查看实时分流 →',
    'hero.subbrand': '· 你的 AI 财务同事',
    'hero.h1': '<span class="line-pre">给你的 AI 装上财务大脑和一本真账。</span>Muse + 财务、ChatGPT + 财务、Claude + 财务——<span class="grad-word">真正会记账的 AI 财务同事</span>',
    'hero.lede': '你的 AI 负责说话和操作，OpenBizBooks 是它底下的账本。严苛的记账内核算准每一分钱，边界由你定——逐张点确认，或者信任后打开直接入账。',
    'hero.t1': '免费开始',
    'hero.t2': '断网照常秒开',
    'hero.t3': '账本存在你本地设备',
    'hero.t4': '票据直进你的 Google 硬盘（0 张进我们服务器）',
    'sc.t1': '主动盯盘，没事不烦你', 'sc.s1': '早间备妥催款与留税待批',
    'sc.t2': '票据直进你的 Google 硬盘', 'sc.s2': '绝不进入我们的服务器',
    'sc.t3': 'AI 听人话，引擎算硬账', 'sc.s3': '446 项测试 · 记住你的习惯',
    'sc.t4': '底账与手工台面随时摊开', 'sc.s4': '13 周现金预测 · 绝非黑盒',
    's0.badge': '08:00 自动巡检完毕',
    's0.title': '眼里有活：不用你提问，先把要紧事干妥等你点头。',
    's0.desc': '自己盯着逾期应收款、报税截止日与疑似刷重的扣款；账面一切正常时安静闭嘴，绝不拿一堆报表打扰你跑生意。',
    's0.hint': '点击右侧任意按钮可直接体验「老板 1 秒拍板」→',
    'h.1t': 'Lee Renovations 尾款逾期 14 天', 'h.1p': '温和催款信已拟好 · 到账自动核销 #INV-104', 'h.1b': '批复发送',
    'h.2t': '本季 HST 1 月 31 日申报截止', 'h.2p': '代收 2,340.00 − 进项抵扣 1,264.68 · 建议单独留出', 'h.2b': '核对留存',
    'h.3t': '发现两笔同日同金额 Costco 扣款', 'h.3p': '同一天同金额 · 极可能重复入账', 'h.3b': '删掉一笔',
    'h.ok': '确认入账', 'h.done': '已批复 ✓',
    's1.badge': '零图片服务器架构 · drive.file',
    's1.title': '所有票据直进你自己的 Google 硬盘，绝不入我们的服务器。',
    's1.desc': '别家软件把你的小票和发票全锁在他们云端；OpenBizBooks 从你的手机或浏览器直接把原图传进你自己的 Google Drive，我们服务器存 0 张图。',
    's1.hint': '● 仅用 drive.file 最小权限，App 甚至看不到你网盘里的其他私人文件。',
    'svg.src': '拍小票 / 发账单', 'svg.src2': '本地设备端提取',
    'svg.drv': '你的 Google 硬盘 ✓', 'svg.drv2': '100% 原图归你掌控',
    'svg.srv': 'OpenBizBooks 服务器', 'svg.srv2': '0 张图片（物理阻断）',
    's2.badge': '双脑严格隔离 · 446 项黄金测试',
    's2.title': '你随口交代一句，他按你的规矩算准每一分钱。',
    's2.desc': 'AI 只负责听懂人话，绝不碰加减乘除；本地账本引擎按分精确拆税配平并锁定已发发票。你在卡片上改一次分类，他当场记住你的习惯。',
    's2.hint': '● 首次见面仅 5 道可跳过选择题，1 分钟报到上岗，免配会计科目表。',
    's2.mem': '✓ 同事记忆已生效：Costco → 自动归入「工程材料」',
    's2.r1': '5310 工程材料（不含税净额）', 's2.r1s': '精确按分拆分 · 借贷分毫不差',
    's2.r2': '2210 可抵扣进项税 (Ontario HST 13%)', 's2.r2s': '含税总额 184.60 借贷完美配平 ✓',
    's3.badge': '透明账面 · AI 与全手工双通',
    's3.title': '好同事绝不搞聊天黑盒，底账与手工台面随时摊开。',
    's3.desc': '不想聊天时，随时切到「账本」查看 13 周现金走势、支出排行与欠款账龄；5 列闪电记账键盘与五合一手工表单一应俱全，每笔数字都能点回原始小票。',
    's3.hint': '● 断网 0ms 照常秒开，按需开启多设备加密同步。',
    's3.k1': '手头可用现金', 's3.k2': '30 天动态预测', 's3.k3': '资金周转水位', 's3.k3v': '现金充裕 ✓',
    'd.eyebrow': '1.0 录入员  →  2.0 指令员  →  3.0 财务同事',
    'd.title': '为什么我们跟市面上的记账软件、AI 助理都不是一回事？',
    'd.lede': '1.0 省了算盘，2.0 省了打字，只有 3.0 财务同事真正替老板省了心。',
    'e1.tag': '1.0 传统财务软件', 'e1.title': '你给软件当「录入员」', 'e1.sub': '全靠你自己填表、翻账、记税期',
    'e1.p1': '你不打开录凭证、选科目，它就原地不动',
    'e1.p2': '甩一堆借贷报表和会计术语让你夜里自己啃',
    'e1.p3': '所有票据原图锁在软件商自家服务器里',
    'e1.foot': '模式：等待人工录入',
    'e2.tag': '2.0 AI 时代的财务助理', 'e2.title': '你给助理当「指令员」', 'e2.sub': '推一下才动一下，算术还可能瞎编',
    'e2.p1': '只是老软件套聊天框，你不提问它就沉默装死',
    'e2.p2': '忙起来忘了下指令，照样错过税期、漏催尾款',
    'e2.p3': '让大模型直接做加减乘除，含税拆分经常出错',
    'e2.foot': '模式：被动等待指令',
    'e3.tag': '3.0 OpenBizBooks · 你的 AI 财务同事', 'e3.title': '懂行同事并肩共事，你当「拍板老板」', 'e3.sub': '知道做什么 · 知道怎么做 · 一起共事 · 你交代并审批',
    'e3.p1': '<b>知道做什么</b>：主动盯现金、催逾期、算留税，没事绝不打扰',
    'e3.p2': '<b>知道怎么做</b>：AI 听人话，独立引擎整数分算硬账（446 项测试）',
    'e3.p3': '<b>跟你一起共事</b>：1 分钟报到，改一次分类永久记住，看板随时摊开',
    'e3.p4': '<b>票据归你自己</b>：票据直进你自己的 Google 硬盘，绝不入我们服务器',
    'e3.foot': '● 主动盯盘运行中 · 0 张图进服务器',
    'try.eyebrow': '10 秒在线试共事',
    'try.title': '随口交代一笔开销，或者问个生意决策。',
    'try.lede': '直接在浏览器里体验一家安省装修公司的样例账本，不上传也不保存任何内容。',
    'try.label': '跟你的财务同事交代一句', 'try.go': '发送',
    'try.note': '演示数字（安省 HST 13%）。在正式应用里，回答全部来自你自己的账本，每一分钱都由确定性引擎按整数分核算。',
    'try.err': '先输入一句话试试。',
    'grows.eyebrow': '跟着生意一起成长',
    'grows.title': '生意到哪一步，就给同事加上哪项职责。',
    'grows.lede': '刚起步只管收支就够；等需要开发票、跑工地或发工资时，点一下就能扩充职责。收起某项功能，过往账目原封不动。',
    'tool.inv': '开发票', 'tool.invd': '开具发票、跟进并自动核销收款',
    'tool.mil': '记里程', 'tool.mild': '工地行程自动折算税务抵扣',
    'tool.pay': '发工资', 'tool.payd': '加拿大与美国工资单及代扣税',
    'tool.map': '客户地图', 'tool.mapd': '在地图上看清客户与工地分布',
    'tool.ast': '设备与贷款', 'tool.astd': '固定资产折旧与贷款还款计划',
    'tool.tax': '本地税规包', 'tool.taxd': '内置加美税制，其他地区按需添加',
    'dev.eyebrow': '开放 MCP 团队协作',
    'dev.t': '能和你常用的 Claude、ChatGPT、Cursor 打配合。',
    'dev.p': '通过 MCP 接入你顺手的外部 AI。它们可以查账、递交分录草稿，由你的 OpenBizBooks 财务同事统一用引擎核算把关，放进审批箱等你点头。',
    'dev.link': '查看开发者文档',
    'final.t': '免费开始，请一位懂行的 3.0 财务同事，你专心把生意做大。',
    'foot.note': 'OpenBizBooks 帮你管好账目记录，不构成税务或法律建议。',
    'shelf.on': '已开启', 'shelf.off': '添加',
    'shelf.added': '已开启「{x}」，你的财务同事现在开始接手这项工作。',
    'shelf.removed': '已收起「{x}」，过往所有记录原样保留。',
    'theme.toDark': '切换为深色模式', 'theme.toLight': '切换为浅色模式',
    /* developers.html */
    'devdoc.eyebrow': '开发者 · MCP 开放协议',
    'devdoc.title': '让外部 AI 工具和你的财务同事安全打配合。',
    'devdoc.lede': 'OpenBizBooks 同时提供本地与云端 MCP 服务。Claude、ChatGPT、Cursor 等外部工具可以读取账本、递交分录草稿，由确定性内核逐分钱校验后放入老板的审批收件箱。',
    'devdoc.c1t': '连接即自省', 'devdoc.c1p': '连接后先调 get_system_manifest：一次拿齐账本画像、已启用模块工具、权限分级与今日同事预警。',
    'devdoc.c2t': 'AI 绝不自己算数', 'devdoc.c2p': '只需传入原始金额。含税拆分、合计、里程分档与复式借贷分录全部由 obb-core 内核按整数分计算。',
    'devdoc.c3t': '写入一律进审批收件箱', 'devdoc.c3p': '写操作绝不直接改动余额或同步日志，提案暂存在独立的 ai_proposals 收件箱，由老板在端内确认后入账。',
    'devdoc.c4t': '试跑预览与自愈提示', 'devdoc.c4p': '所有写工具支持 dry_run 预览配平后的分录；校验拦截会返回 recoveryHint 与 suggestedTool 引导 AI 自愈。',
    'devdoc.tools': 'MCP 工具清单',
    'devdoc.th1': '工具名', 'devdoc.th2': '职责说明', 'devdoc.th3': '权限级别',
    'devdoc.r1': '获取账本画像、已启用模块工具清单与今日预警',
    'devdoc.r2': '按商家、客户、科目、月份或金额检索与汇总账目',
    'devdoc.r3': '查看单据明细行、可执行状态流转与硬锁状态',
    'devdoc.r4': '查询现金流走势预测、应收账龄、同期损益对比与应留税款',
    'devdoc.r10': '列出当前等待老板确认的提案卡片',
    'devdoc.r5': '起草支出卡片（内核自动拆税并套用已记住的商家分类规则）',
    'devdoc.r6': '起草收入或收款卡片，自动匹配核销未付发票',
    'devdoc.r9': '提议记住某个常去商家的默认分类习惯',
    'devdoc.r8': '提议开启或收起功能模块（开发票、记里程等）',
    'devdoc.r7': '签发、作废或重开正式单据（必须由老板本人确认）',
    'devdoc.t0': '只读', 'devdoc.t1': '起草提案', 'devdoc.t2': '老板必审',
    'devdoc.connect': '本地连接方式',
    'devdoc.connectp': '在仓库根目录直接启动本地 MCP 服务（stdio，JSON-RPC）：',
    /* demo answers */
    'a.who': '你的 3.0 财务同事',
    'a.affordNo': '现在还差一点。扣掉周五工资、房租和预留税款，能自由支配的是 {free}，还差 {short}。',
    'a.affordLee': '等 Lee Renovations 把逾期 14 天的 {lee} 付清，买完还能剩 {after}。咱们先把催款发出去？',
    'a.affordBoth': '得等两位客户的应收款都到账才稳妥，到时买完还剩 {after}。建议先把两笔款催一下。',
    'a.affordNever': '这个月先别急着买。就算两笔客户欠款全收回来，也还差 {short}。可以考虑分期，或者下个月再看。',
    'a.affordYes': '没问题。扣掉周五工资、房租和预留税款之后，买完手上还能剩 {after}。',
    'a.owe': '目前有两位客户共欠你 {total}：',
    'a.oweLee': 'Lee Renovations，已逾期 14 天', 'a.owePark': 'Park Dental，还有 5 天到期',
    'a.oweTip': '给 Lee 的催款提醒我写好了，现在批复发出去吗？',
    'a.tax': '截至今天，净应缴 HST 共 {owe}（1 月 31 日截止）。这笔钱建议先单独留好别动。',
    'a.taxColl': '开票代收的 HST', 'a.taxItc': '采购可抵扣的 HST（进项）', 'a.taxOwe': '净应留税款',
    'a.audit': '我刚顺手帮你扫了一遍本月账目，有三件事留个心：',
    'a.audit1': '11 月 14 日有两笔一模一样的 Costco 扣款（184.60），多半是刷重了。',
    'a.audit2': '你去了 6 趟客户工地但还没记里程，大约少算了 {mile} 的税务抵扣。',
    'a.audit3': 'Park Dental 的平均回款周期从 18 天拖到了 31 天，下次接单建议先收定金。',
    'a.expense': '已按整数分拆好进项税生成审批卡，核对无误点一下确认即可：', 'a.expTotal': '含税合计',
    'a.fuel': '车辆 · 油费', 'a.meals': '餐饮招待', 'a.general': '日常经营支出',
    'a.hst': 'HST 13%（可抵扣进项税）',
    'a.unknown': '在正式应用里，我会直接查你自己的账本回答这个问题。网页演示支持点选上方快捷示例，或直接输入「加油 65」体验拆税审批。',
    'a.confirm': '确认入账', 'a.done': '已入账，借贷分录配平 ✓',
    'mw.eyebrow': '财务中间层',
    'mw.title': '你的 AI 是嘴和手，OpenBizBooks 是账本。',
    'mw.lede': '把 Muse、ChatGPT 或 Claude 连一次，你已经在用的 AI 就能读账、按小票和发票拟录入、备工资与税务工作表——而每一个数字都由严苛记账内核计算，绝不让语言模型算账。',
    'mw.l1tag': '第一层 · AI 操作',
    'mw.l1t': 'Muse / ChatGPT / Claude 负责说话',
    'mw.l1p1': '随口交代：「把这张 Home Depot 小票记上」「谁还欠我钱？」',
    'mw.l1p2': '69 个 MCP 工具：读账、提议录入、上传小票、查提议状态',
    'mw.l1p3': '先 dry-run 预览——AI 真正提议前什么都不排队',
    'mw.l1foot': '三家共用一个 MCP 地址',
    'mw.l2tag': '第二层 · 内核算钱',
    'mw.l2t': '确定性引擎负责算术',
    'mw.l2p1': 'GST/HST/PST/QST 按省分税、ITC 规则、借贷配平到分',
    'mw.l2p2': '加拿大工资：CPP/EI/个税、工资单、T4/T4A 与汇缴工作表',
    'mw.l2p3': '已发发票锁定；每笔改动都有审计记录',
    'mw.l2foot': '整数分计算，黄金测试锁定',
    'mw.l3tag': '第三层 · 老板定边界',
    'mw.l3t': 'AI 能自己做多少，你说了算',
    'mw.l3p1': '默认：每张 AI 提议卡都等你在 App 里点确认',
    'mw.l3p2': '信任规则可在你设的额度内自动入账日常小额',
    'mw.l3p3': '可选「允许 AI 直接入账」开关——有审计、可整批撤销、会通知你',
    'mw.l3p4': '发工资、报税、删除、对外发送、改设置永远要你亲自确认',
    'mw.l3foot': '高风险动作永不自动',
    'mw.ctitle': '三步连上你的 AI',
    'mw.clede': '1. 在 Muse、ChatGPT 或 Claude 里添加自定义连接器，填 MCP 地址 https://cloud.openbizbooks.com/mcp。2. 用邮箱登录，点选与邮件相同的数字——不用密码、不用输验证码。3. 批准连接（只读或读+提议），然后直接让你的 AI 记账。随时可在 App 里撤销。',
    'mw.promise': '免费开始。我们永不生成收款链接、永不经手你的钱——发票不带收款链接，服务器就算被攻破也发不出错误收款链接。Mac 与 Windows 桌面版齐备，待确认卡有系统通知提醒。',
    'devdoc.remote': '连接 Muse / ChatGPT / Claude（远程 MCP）',
    'devdoc.remotep': '在你的 AI 应用里添加自定义连接器并填下面的 MCP 地址，用邮箱点选数字登录，批准只读或读+提议权限。三家共用同一地址；随时在「设置 → 外部 AI 连接」撤销。',
    'devdoc.remotep2': '可以先试：「我这个月账面怎么样？」「把这张小票记上」「列出等我确认的提议」。提议进入老板待确认；老板打开直接入账后可直达账本——发工资、报税、删除、对外发送、改设置永远要老板确认。',
  };

  var EN = {
    'h.done': 'Approved ✓',
    'try.err': 'Type a prompt or expense first.',
    'shelf.on': 'On', 'shelf.off': 'Add',
    'shelf.added': '{x} enabled. Your teammate now handles it.',
    'shelf.removed': '{x} hidden. Every past record stays intact.',
    'theme.toDark': 'Switch to dark mode', 'theme.toLight': 'Switch to light mode',
    'a.who': 'Your 3.0 finance teammate',
    'a.affordNo': "Not quite yet. After Friday's payroll, rent and the tax set-aside you have {free} free, so you're {short} short.",
    'a.affordLee': "Once Lee Renovations pays the {lee} they owe (14 days late), you'll still have {after} left after buying it. Let's send that reminder first.",
    'a.affordBoth': "We'd want both open invoices paid first—then you'd have {after} left after buying it.",
    'a.affordNever': "I'd hold off this month. Even after both clients pay, you'd still be {short} short. Consider financing or waiting until next month.",
    'a.owe': 'Two clients currently owe you {total}:',
    'a.oweLee': 'Lee Renovations, 14 days late', 'a.owePark': 'Park Dental, due in 5 days',
    'a.oweTip': 'Polite reminder for Lee is drafted. Approve sending it?',
    'a.tax': "You've got {owe} in net HST owing so far, due January 31. Keep that cash set aside.",
    'a.taxColl': 'HST collected on sales', 'a.taxItc': 'HST paid on expenses (claimable)', 'a.taxOwe': 'Net tax to set aside',
    'a.audit': 'Three things stood out when I checked this month:',
    'a.audit1': 'Two Costco charges on Nov 14 for the exact same 184.60—likely a duplicate.',
    'a.audit2': "You visited client sites 6 times with no mileage logged—roughly {mile} in missed deductions.",
    'a.audit3': 'Park Dental now takes 31 days to pay, up from 18. Worth asking for a deposit next job.',
    'a.expense': 'Drafted and tax-split in integer cents—waiting for your OK:', 'a.expTotal': 'Total',
    'a.fuel': 'Vehicle · fuel', 'a.meals': 'Meals & client hospitality', 'a.general': 'Operating expense',
    'a.hst': 'HST 13% (claimable ITC)',
    'a.unknown': "In the app I'll answer that straight from your own books. Try one of the sample chips above—or type an expense like \"Shell gas 65\".",
    'a.confirm': 'Approve', 'a.done': 'Booked. Debits and credits balanced ✓'
  };

  /* Sample business, all in integer cents */
  var S = { cash: 960000, payroll: 418000, rent: 200000, hstCollected: 234000, hstItc: 126468, lee: 226000, park: 114000, missedKm: 228, mileRate: 73 };
  S.hstOwe = S.hstCollected - S.hstItc;
  S.free = S.cash - S.payroll - S.rent - S.hstOwe;

  var lang = 'en';
  var root = document.documentElement;
  var original = {};
  var lastQ = '';

  function store(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function load(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function t(key) {
    if (lang === 'zh' && ZH[key] != null) return ZH[key];
    if (EN[key] != null) return EN[key];
    return original[key] || key;
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function $(id) { return document.getElementById(id); }
  function fmt(cents, sign) {
    var a = Math.abs(cents);
    var s = String(Math.floor(a / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + ('0' + (a % 100)).slice(-2);
    if (sign === '+') return '+' + s;
    if (sign === '-') return '−' + s;
    return (cents < 0 ? '−' : '') + s;
  }
  function money(c) { return '<b class="num">' + fmt(c) + '</b>'; }
  function fill(str, vars) { return esc(str).replace(/\{(\w+)\}/g, function (_, k) { return vars[k]; }); }
  function parseCents(str) {
    var m = String(str).match(/^(\d+)(?:\.(\d{1,2}))?$/);
    if (!m) return null;
    return parseInt(m[1], 10) * 100 + parseInt(((m[2] || '') + '00').slice(0, 2), 10);
  }
  function inclusiveTax(gross, pct) { var den = 100 + pct; return Math.floor((gross * pct * 2 + den) / (den * 2)); }

  function applyLang(next) {
    lang = next === 'zh' ? 'zh' : 'en';
    store('obb_lang', lang);
    root.setAttribute('lang', lang === 'zh' ? 'zh-CN' : 'en');
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      var k = el.getAttribute('data-i18n');
      if (!(k in original)) original[k] = el.tagName === 'TITLE' ? document.title : el.innerHTML;
      var val = lang === 'zh' && ZH[k] != null ? ZH[k] : original[k];
      if (el.tagName === 'TITLE') document.title = val;
      else if (el.namespaceURI === 'http://www.w3.org/2000/svg') el.textContent = val;
      else el.innerHTML = val;
    });
    document.querySelectorAll('[data-approve].is-done').forEach(function (b) { b.textContent = t('h.done'); });
    document.querySelectorAll('.chip[data-ex]').forEach(function (c) {
      c.textContent = lang === 'zh' ? c.getAttribute('data-ex-zh') : c.getAttribute('data-ex');
    });
    var btn = $('btn-lang');
    if (btn) {
      btn.textContent = lang === 'zh' ? 'EN' : '中文';
      btn.setAttribute('aria-label', lang === 'zh' ? 'Switch to English' : '切换为简体中文');
    }
    updateThemeLabel();
    refreshShelf();
    var input = $('try-text');
    if (input) {
      if (input.dataset.touched !== '1') input.value = lang === 'zh' ? '这个月买得起 3000 元的工具吗？' : 'Can I afford a $3,000 tool this month?';
      answer(input.dataset.touched === '1' && lastQ ? lastQ : input.value);
    }
  }

  function updateThemeLabel() {
    var b = $('btn-theme');
    if (b) b.setAttribute('aria-label', root.getAttribute('data-theme') === 'dark' ? t('theme.toLight') : t('theme.toDark'));
  }
  function toggleTheme() {
    var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    store('obb_theme', next);
    updateThemeLabel();
  }

  /* ---------- Antigravity Mouse-Reactive Financial Particle Field ---------- */
  function wireParticles() {
    var canvas = $('particle-canvas'), hero = $('hero-area');
    if (!canvas || !hero || !canvas.getContext) return;
    var ctx = canvas.getContext('2d');
    var mouse = { x: -9999, y: -9999 };
    var palette = ['#10B981', '#0EA5A4', '#2563EB', '#3B82F6', '#EF4444', '#F59E0B'];
    var pts = [];

    function resize() {
      var r = hero.getBoundingClientRect();
      var dpr = window.devicePixelRatio || 1;
      canvas.width = r.width * dpr;
      canvas.height = r.height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!pts.length && r.width > 0) {
        var count = r.width < 640 ? 44 : 84;
        for (var i = 0; i < count; i++) {
          var x = Math.random() * r.width, y = Math.random() * r.height;
          pts.push({ ox: x, oy: y, x: x, y: y, vx: 0, vy: 0, ang: Math.random() * 6.28, spin: (Math.random() - 0.5) * 0.014, len: 3.5 + Math.random() * 4.5, col: palette[i % palette.length], ph: Math.random() * 6.28 });
        }
      }
    }
    window.addEventListener('resize', resize);
    resize();

    hero.addEventListener('mousemove', function (e) {
      var r = hero.getBoundingClientRect();
      mouse.x = e.clientX - r.left;
      mouse.y = e.clientY - r.top;
    });
    hero.addEventListener('mouseleave', function () { mouse.x = -9999; mouse.y = -9999; });

    var tick = 0;
    function frame() {
      var w = hero.clientWidth, h = hero.clientHeight;
      ctx.clearRect(0, 0, w, h);
      var cx = w / 2, cy = h / 2;
      var rx = Math.max(150, Math.min(w * 0.36, 380));
      for (var i = 0; i < pts.length; i++) {
        var p = pts[i];
        var tx = p.ox + Math.cos(tick * 0.7 + p.ph) * 9;
        var ty = p.oy + Math.sin(tick * 0.6 + p.ph) * 9;
        var norm = Math.hypot((tx - cx) / rx, (ty - cy) / 185);
        var alpha = norm < 0.92 ? 0 : (norm < 1.25 ? ((norm - 0.92) / 0.33) * 0.74 : 0.74);

        var dx = p.x - mouse.x, dy = p.y - mouse.y, d = Math.hypot(dx, dy);
        if (d < 145 && d > 0.1) {
          var f = (145 - d) / 145;
          p.vx += (dx / d) * f * 2.0 - (dy / d) * f * 0.4;
          p.vy += (dy / d) * f * 2.0 + (dx / d) * f * 0.4;
        }
        p.vx = (p.vx + (tx - p.x) * 0.045) * 0.86;
        p.vy = (p.vy + (ty - p.y) * 0.045) * 0.86;
        p.x += p.vx; p.y += p.vy;
        p.ang += p.spin + (Math.abs(p.vx) + Math.abs(p.vy)) * 0.02;

        if (alpha > 0.02) {
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.translate(p.x, p.y);
          ctx.rotate(p.ang);
          ctx.strokeStyle = p.col;
          ctx.lineWidth = 2.2;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(-p.len / 2, 0);
          ctx.lineTo(p.len / 2, 0);
          ctx.stroke();
          ctx.restore();
        }
      }
      tick += 0.02;
      if (!window.matchMedia || !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        requestAnimationFrame(frame);
      }
    }
    frame();
  }

  /* ---------- Auto-Cycling 4-Scene Showcase & Cursor Spotlight ---------- */
  function wireShowcase() {
    var sec = $('showcase'), stage = $('stage-card');
    if (!sec || !stage) return;
    var tabs = sec.querySelectorAll('.c-tab');
    var scenes = sec.querySelectorAll('.scene');
    var cur = 0, paused = false;

    function show(idx) {
      cur = (idx + scenes.length) % scenes.length;
      tabs.forEach(function (tb, i) {
        var on = i === cur;
        tb.classList.toggle('active', on);
        tb.setAttribute('aria-selected', on ? 'true' : 'false');
        if (on) {
          var bar = tb.querySelector('.c-prog > i');
          if (bar) { bar.style.animation = 'none'; void bar.offsetWidth; bar.style.animation = ''; }
        }
      });
      scenes.forEach(function (sc, i) { sc.classList.toggle('active', i === cur); });
    }

    tabs.forEach(function (tb) {
      tb.addEventListener('click', function () { show(parseInt(tb.getAttribute('data-scene-idx'), 10)); });
    });
    var jump = $('btn-jump-vault');
    if (jump) {
      jump.addEventListener('click', function () {
        show(1);
        sec.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    }
    sec.addEventListener('mouseenter', function () { paused = true; });
    sec.addEventListener('mouseleave', function () { paused = false; });
    sec.addEventListener('focusin', function () { paused = true; });
    sec.addEventListener('focusout', function () { paused = false; });
    if (!window.matchMedia || !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setInterval(function () { if (!paused) show(cur + 1); }, 4400);
    }

    stage.addEventListener('mousemove', function (e) {
      var r = stage.getBoundingClientRect();
      stage.style.setProperty('--mx', (e.clientX - r.left) + 'px');
      stage.style.setProperty('--my', (e.clientY - r.top) + 'px');
    });

    document.querySelectorAll('.spot-card').forEach(function (card) {
      card.addEventListener('mousemove', function (e) {
        var r = card.getBoundingClientRect();
        card.style.setProperty('--cx', (e.clientX - r.left) + 'px');
        card.style.setProperty('--cy', (e.clientY - r.top) + 'px');
      });
    });

    document.querySelectorAll('[data-approve]').forEach(function (b) {
      b.addEventListener('click', function () {
        b.classList.add('is-done');
        b.textContent = t('h.done');
        b.setAttribute('aria-disabled', 'true');
      });
    });
  }

  /* ---------- Interactive Sandbox Demo ---------- */
  function firstAmount(s) {
    var m = s.replace(/(\d),(?=\d{3})/g, '$1').match(/(\d+(?:\.\d{1,2})?)\s*(k\b|千|万)?/i);
    if (!m) return null;
    var c = parseCents(m[1]);
    if (c == null) return null;
    if (m[2]) c *= /万/.test(m[2]) ? 10000 : 1000;
    return c;
  }
  function lines(rows) {
    return '<dl class="lines">' + rows.map(function (r) {
      return '<div' + (r.total ? ' class="total"' : '') + '><dt>' + esc(r.label) + '</dt><dd class="num ' + (r.cls || '') + '">' + r.value + '</dd></div>';
    }).join('') + '</dl>';
  }
  function bubble(inner) {
    return '<div class="msg"><p class="msg-who"><span class="ai-dot" aria-hidden="true"></span>' + esc(t('a.who')) + '</p>' + inner + '</div>';
  }

  function answer(q) {
    var out = $('try-result'), err = $('try-error');
    if (!out) return;
    q = (q || '').trim();
    if (!q) { err.textContent = t('try.err'); err.hidden = false; return; }
    err.hidden = true;
    lastQ = q;
    var s = q.toLowerCase(), amt = firstAmount(s), html;

    if (/(afford|buy|purchase|买得起|买|购买|添置)/.test(s) && amt) {
      var after = S.free - amt;
      if (after >= 0) html = '<p>' + fill(t('a.affordYes'), { after: money(after) }) + '</p>';
      else if (after + S.lee >= 0) html = '<p>' + fill(t('a.affordNo'), { free: money(S.free), short: money(-after) }) + '</p><p style="margin-top:8px">' + fill(t('a.affordLee'), { lee: money(S.lee), after: money(after + S.lee) }) + '</p>';
      else if (after + S.lee + S.park >= 0) html = '<p>' + fill(t('a.affordNo'), { free: money(S.free), short: money(-after) }) + '</p><p style="margin-top:8px">' + fill(t('a.affordBoth'), { after: money(after + S.lee + S.park) }) + '</p>';
      else html = '<p>' + fill(t('a.affordNever'), { short: money(-(after + S.lee + S.park)) }) + '</p>';
    } else if (/(owe|owing|unpaid|receivable|overdue|欠|应收|没付|逾期)/.test(s)) {
      html = '<p>' + fill(t('a.owe'), { total: money(S.lee + S.park) }) + '</p>' +
        lines([{ label: t('a.oweLee'), value: fmt(S.lee, '+'), cls: 'amt-income' }, { label: t('a.owePark'), value: fmt(S.park, '+'), cls: 'amt-income' }]) +
        '<p style="margin-top:10px">' + esc(t('a.oweTip')) + '</p>';
    } else if (/(tax|hst|gst|vat|税)/.test(s)) {
      html = '<p>' + fill(t('a.tax'), { owe: money(S.hstOwe) }) + '</p>' +
        lines([{ label: t('a.taxColl'), value: fmt(S.hstCollected), cls: 'amt-tax' }, { label: t('a.taxItc'), value: fmt(-S.hstItc), cls: 'amt-tax' }, { label: t('a.taxOwe'), value: fmt(S.hstOwe), total: true }]);
    } else if (/(wrong|odd|weird|check|duplicate|mistake|audit|不对|异常|重复|检查|问题)/.test(s)) {
      html = '<p>' + esc(t('a.audit')) + '</p><ol class="audit"><li>' + esc(t('a.audit1')) + '</li><li>' + fill(t('a.audit2'), { mile: money(S.missedKm * S.mileRate) }) + '</li><li>' + esc(t('a.audit3')) + '</li></ol>';
    } else if (amt && amt > 0) {
      var tax = inclusiveTax(amt, 13);
      var cat = /(gas|fuel|shell|esso|petro|加油|油费)/.test(s) ? 'a.fuel' : /(lunch|dinner|meal|coffee|吃饭|午餐|晚餐|咖啡)/.test(s) ? 'a.meals' : 'a.general';
      html = '<p>' + esc(t('a.expense')) + '</p>' +
        lines([{ label: t(cat), value: fmt(amt - tax, '-'), cls: 'amt-expense' }, { label: t('a.hst'), value: fmt(tax), cls: 'amt-tax' }, { label: t('a.expTotal'), value: fmt(amt), total: true }]) +
        '<div class="p-actions" style="margin-top:12px"><button class="btn btn-primary btn-sm" type="button" data-confirm>' + esc(t('a.confirm')) + '</button></div>' +
        '<div class="p-done" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg><span>' + esc(t('a.done')) + '</span></div>';
    } else {
      html = '<p>' + esc(t('a.unknown')) + '</p>';
    }
    out.innerHTML = bubble(html);
  }

  function wireDemo() {
    var form = $('try-form'), input = $('try-text');
    if (!form) return;
    form.addEventListener('submit', function (e) { e.preventDefault(); input.dataset.touched = '1'; answer(input.value); });
    input.addEventListener('input', function () { input.dataset.touched = '1'; $('try-error').hidden = true; });
    document.querySelectorAll('.chip[data-ex]').forEach(function (c) {
      c.addEventListener('click', function () {
        input.value = lang === 'zh' ? c.getAttribute('data-ex-zh') : c.getAttribute('data-ex');
        input.dataset.touched = '1';
        answer(input.value);
      });
    });
    $('try-result').addEventListener('click', function (e) {
      var b = e.target.closest('[data-confirm]');
      if (!b) return;
      var box = b.closest('.msg');
      b.parentNode.style.display = 'none';
      var d = box.querySelector('.p-done');
      if (d) d.hidden = false;
    });
  }

  function refreshShelf() {
    document.querySelectorAll('.tool').forEach(function (b) {
      var s = b.querySelector('.t-state');
      if (s) s.setAttribute('data-label', b.classList.contains('on') ? t('shelf.on') : t('shelf.off'));
    });
  }
  function wireShelf() {
    var shelf = $('shelf');
    if (!shelf) return;
    shelf.addEventListener('click', function (e) {
      var b = e.target.closest('.tool');
      if (!b) return;
      var on = !b.classList.contains('on');
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      $('shelf-note').textContent = t(on ? 'shelf.added' : 'shelf.removed').replace('{x}', b.querySelector('.t-name').textContent);
      refreshShelf();
    });
  }

  function init() {
    var lb = $('btn-lang');
    if (lb) lb.addEventListener('click', function () { applyLang(lang === 'zh' ? 'en' : 'zh'); });
    var tb = $('btn-theme');
    if (tb) tb.addEventListener('click', toggleTheme);
    wireParticles();
    wireShowcase();
    wireDemo();
    wireShelf();
    applyLang(load('obb_lang') || 'en');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
