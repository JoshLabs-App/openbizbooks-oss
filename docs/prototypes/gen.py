# 生成静态预览原型（只用于选方案，不进产品代码）。运行：python3 gen.py，然后 ../../scripts/ui-shots.sh 风格截图。
CSS = """
*{box-sizing:border-box;margin:0}body{font-family:-apple-system,"SF Pro Text","PingFang SC",sans-serif;background:#d9d6d0;padding:28px;color:#1c1917}
.row{display:flex;gap:28px;justify-content:center}.col{width:390px}.cap{font:600 15px/1.3 -apple-system,"PingFang SC";margin:0 0 4px}.cap2{font:13px/1.4 "PingFang SC";color:#4a453f;margin:0 0 12px;height:36px}
.phone{width:390px;height:760px;border-radius:36px;overflow:hidden;position:relative;background:var(--bg);box-shadow:0 8px 30px #0003;display:flex;flex-direction:column}
.sb{height:44px;display:flex;justify-content:space-between;align-items:flex-end;padding:0 26px 6px;font:600 14px -apple-system}
.body{flex:1;overflow:hidden;padding:0 16px;position:relative}
.h1{font:700 28px/1.2 "PingFang SC";padding:12px 0 4px;color:var(--ink)}.sub{font-size:13px;color:var(--mute);margin-bottom:12px}
.card{background:var(--card);border-radius:var(--r);padding:16px;margin-bottom:12px;box-shadow:0 1px 3px #0000000d}
.lab{font-size:12px;color:var(--mute)}.big{font:700 34px/1.15 -apple-system;font-variant-numeric:tabular-nums;color:var(--ink)}
.inc{color:var(--inc)}.exp{color:var(--exp)}.tax{color:var(--taxc)}
.tri{display:flex;justify-content:space-between;margin-top:12px}.tri b{display:block;font:600 17px -apple-system;margin-top:2px}
.list{background:var(--card);border-radius:var(--r);overflow:hidden}
.li{display:flex;align-items:center;gap:12px;min-height:56px;padding:8px 16px;border-top:1px solid var(--line)}.li:first-child{border-top:0}
.ic{width:36px;height:36px;border-radius:50%;background:var(--soft);display:grid;place-items:center}.ic i{width:14px;height:14px;border-radius:4px;background:var(--acc)}
.li .m{flex:1}.li .t{font-size:15px;font-weight:500}.li .s{font-size:12px;color:var(--mute);margin-top:2px}.li .a{font:600 15px -apple-system;font-variant-numeric:tabular-nums}
.seg{display:flex;background:var(--soft);border-radius:10px;padding:3px;margin-bottom:12px}.seg span{flex:1;text-align:center;font:500 13px/32px "PingFang SC";border-radius:8px;color:var(--mute)}.seg .on{background:var(--card);color:var(--ink);box-shadow:0 1px 2px #0002}
.tabs{height:84px;background:var(--card);border-top:1px solid var(--line);display:flex;padding:8px 6px 0;position:relative}
.tab{flex:1;display:flex;flex-direction:column;align-items:center;gap:4px;font:500 11px "PingFang SC";color:var(--tabx)}.tab i{width:26px;height:26px;border-radius:8px;border:2px solid currentColor}.tab.on{color:var(--acc)}.tab.on i{background:currentColor}
.tab.plus{margin-top:-22px}.tab.plus i{width:56px;height:56px;border-radius:50%;background:var(--acc);border:0;box-shadow:0 4px 12px #0003;position:relative}.tab.plus i:after{content:"+";position:absolute;inset:0;display:grid;place-items:center;color:#fff;font:300 34px/1 -apple-system}
.fab{position:absolute;right:16px;bottom:16px;width:58px;height:58px;border-radius:50%;background:var(--acc);color:#fff;display:grid;place-items:center;font:300 36px/1 -apple-system;box-shadow:0 4px 12px #0003}
.btn{display:block;text-align:center;background:var(--acc);color:#fff;font:600 15px/46px "PingFang SC";border-radius:12px}
.bar{display:flex;align-items:center;gap:10px;background:var(--soft);border-radius:24px;height:48px;padding:0 16px;color:var(--mute);font-size:15px}.bar b{margin-left:auto;width:22px;height:22px;border-radius:11px;border:2px solid var(--mute)}
.tag{display:inline-block;font:500 11px/20px "PingFang SC";padding:0 8px;border-radius:10px;background:var(--soft);color:var(--acc)}
.av{width:72px;height:72px;border-radius:50%;background:var(--soft);margin:0 auto 6px;border:3px solid var(--card)}
.pf{display:flex;gap:8px;margin-bottom:12px}.pf div{flex:1;background:var(--card);border-radius:14px;padding:12px;text-align:center;font:600 13px "PingFang SC";color:var(--ink);box-shadow:0 1px 3px #0000000d}.pf div i{display:block;width:28px;height:28px;border-radius:50%;margin:0 auto 6px;background:var(--acc)}
.todo{display:flex;gap:12px;align-items:center;background:var(--card);border-radius:var(--r);padding:14px 16px;margin-bottom:10px}.todo .dot{width:10px;height:10px;border-radius:5px;background:var(--exp)}.todo .m{flex:1}.todo .t{font:600 15px "PingFang SC"}.todo .s{font-size:12px;color:var(--mute);margin-top:2px}.todo .go{font:600 13px "PingFang SC";color:var(--acc)}
.t-green{--bg:#F6F5F3;--card:#fff;--ink:#1c1917;--mute:#7a746d;--soft:#efeae2;--line:#f1ece4;--acc:#23503F;--inc:#1f7a4d;--exp:#b3261e;--taxc:#2a5fb0;--tabx:#a59f96;--r:16px}
.t-ink{--bg:#F3F5F9;--card:#fff;--ink:#14213d;--mute:#667085;--soft:#e8ecf4;--line:#edf0f5;--acc:#14213d;--inc:#0f8a7a;--exp:#d1493f;--taxc:#3b6bd6;--tabx:#98a2b3;--r:14px}
.t-ink .tag,.t-ink .tab.on{--acc:#c47f12}.t-ink .fab,.t-ink .btn,.t-ink .tab.plus i{background:#e8a33d;color:#14213d}.t-ink .tab.plus i:after{color:#14213d}
.t-mono{--bg:#fff;--card:#fff;--ink:#000;--mute:#8a8a8e;--soft:#f2f2f7;--line:#e5e5ea;--acc:#111;--inc:#248a3d;--exp:#d70015;--taxc:#0a60d6;--tabx:#8a8a8e;--r:12px}
.t-mono .card{box-shadow:none;border:1px solid var(--line)}.t-mono .list{border:1px solid var(--line)}.t-mono .ic{background:var(--soft)}
.note{max-width:1250px;margin:22px auto 0;font:14px/1.7 "PingFang SC";color:#2b2824;background:#ffffffaa;border-radius:12px;padding:14px 18px}
h2.title{text-align:center;font:700 22px "PingFang SC";margin:0 0 20px}
"""
SB='<div class="sb"><span>9:41</span><span>信号 电量</span></div>'
def phone(theme, inner, tabs): return f'<div class="phone {theme}">{SB}<div class="body">{inner}</div>{tabs}</div>'
def tabbar(items, plus=None):
    out=''
    for i,(n,on) in enumerate(items):
        if plus is not None and i==plus: out+='<div class="tab plus"><i></i><span style="color:var(--mute)">记一笔</span></div>'; continue
        out+=f'<div class="tab{" on" if on else ""}"><i></i>{n}</div>'
    return f'<div class="tabs">{out}</div>'
HOMEB = lambda: ('<div class="h1">今天</div><div class="sub">12 月 20 日 · 周日</div>'
 '<div class="card"><div class="lab">本月净利润</div><div class="big inc">+$4,820.50</div><div class="tri"><div><span class="lab">收入</span><b class="inc">$12,300</b></div><div><span class="lab">支出</span><b class="exp">$7,479</b></div><div><span class="lab">税额</span><b class="tax">$1,598</b></div></div></div>'
 '<div class="todo"><div class="dot"></div><div class="m"><div class="t">2 张发票已逾期</div><div class="s">共 $3,200 待收</div></div><div class="go">催款</div></div>'
 '<div class="todo"><div class="dot" style="background:var(--taxc)"></div><div class="m"><div class="t">GST 1 月 31 日到期</div><div class="s">预计应缴 $1,240</div></div><div class="go">查看</div></div>'
 '<div class="todo"><div class="dot" style="background:var(--acc)"></div><div class="m"><div class="t">3 笔小票等你确认</div><div class="s">Bibi 已识别，点一下入账</div></div><div class="go">确认</div></div>')
def page(title, cols, note):
    c=''.join(f'<div class="col"><div class="cap">{a}</div><div class="cap2">{b}</div>{p}</div>' for a,b,p in cols)
    return f'<!doctype html><meta charset=utf-8><title>{title}</title><style>{CSS}</style><h2 class="title">{title}</h2><div class="row">{c}</div><div class="note">{note}</div>'
# 导航
n5=tabbar([('此刻',1),('记账',0),('发票',0),('工资',0),('报税',0)])
n4=tabbar([('今天',1),('账本',0),('',0),('单据',0),('报税',0)],plus=2)
n3=tabbar([('今天',1),('账本',0),('报税',0)])
home=HOMEB()
open('nav.html','w').write(page('导航方案',[
 ('方案 A · 五栏优化（现状整理）','此刻 / 记账 / 发票 / 工资 / 报税，沿用现有习惯，只统一页头与按钮',phone('t-green',home,n5)),
 ('方案 B · 四栏 + 居中「记一笔」','发票和工资合并为「单据」；记一笔是全 App 最大的按钮，任何页面一指到达',phone('t-green',home,n4)),
 ('方案 C · 三栏 + 悬浮「记一笔」','今天 / 账本 / 报税；发票工资收进账本里的分段；最简但改动最大',phone('t-green',home+'<div class="fab">+</div>',n3))],
 '推荐 B：记一笔是最高频动作，值得居中；发票和工资同属「开单」，合并后不会少功能，底栏从 5 个减到 4 个更清爽。A 风险最低；C 最简但「发票/工资」被藏深一层，对承包商这类天天开单的用户偏慢。'))
# 品牌
def ledger():
    rows=[('Costco','食品杂货 · 今天','-$86.40','exp'),('张先生 · 水管维修','发票 #1042 · 昨天','+$1,200.00','inc'),('Shell 加油站','车辆 · 12 月 18 日','-$62.10','exp'),('Home Depot','材料 · 12 月 17 日','-$214.35','exp'),('李太太 · 浴室翻新','发票 #1041 · 12 月 15 日','+$3,400.00','inc')]
    l=''.join(f'<div class="li"><div class="ic"><i></i></div><div class="m"><div class="t">{a}</div><div class="s">{b}</div></div><div class="a {c}">{d}</div></div>' for a,b,d,c in rows)
    return ('<div class="h1">账本</div><div class="seg"><span>总览</span><span class="on">明细</span><span>分类</span></div>'
     '<div class="card"><div class="lab">2026 年 12 月 · 净利润</div><div class="big inc">+$4,820.50</div></div><div class="list">'+l+'</div><div class="fab">+</div>')
tb=tabbar([('今天',0),('账本',1),('',0),('单据',0),('报税',0)],plus=2)
open('brand.html','w').write(page('品牌色 / 视觉风格方案',[
 ('风格 A · 翡翠暖白（现有，微调）','深绿主色 + 暖灰底，亲切、不像银行；用户已熟悉，换新成本最低',phone('t-green',ledger(),tb)),
 ('风格 B · 墨蓝 + 琥珀','深墨蓝文字与导航，琥珀色只给「记一笔」；更像专业财务工具，可信感强',phone('t-ink',ledger(),tb)),
 ('风格 C · 纯净系统风','白底近黑，几乎无色，仅金额用语义色；最接近 iOS 自带 App，最「原生」，但缺品牌记忆点',phone('t-mono',ledger(),tb))],
 '推荐 A 微调（保留翡翠绿，把底色统一成一个暖灰、卡片去重阴影）：用户已有认知，且「绿 = 收入」与品牌绿同色，会和收入语义撞色——这是 A 的唯一缺点，微调时品牌绿需明显偏深，以区别于收入绿。若 JOSHUA 想要「像专业财务」换新感觉，选 B。金额颜色（收入绿 / 支出红 / 税额蓝）三种风格都不变。'))
# 首页
chat=('<div class="av"></div><div style="text-align:center;font:600 15px \'PingFang SC\';margin-bottom:12px">Bibi</div>'
 '<div class="card" style="background:var(--soft)"><div class="lab">Bibi</div><div style="font-size:17px;line-height:1.5;margin-top:6px">你好，我是你的财务助手 Bibi。今天有 3 笔小票等你确认，要现在看吗？</div><div style="display:flex;gap:8px;margin-top:14px"><span class="tag" style="line-height:32px;padding:0 14px">看看</span><span class="tag" style="line-height:32px;padding:0 14px">稍后</span></div></div>')
bar='<div style="position:absolute;left:16px;right:16px;bottom:14px"><div class="bar">发消息<b></b></div></div>'
three='<div style="position:absolute;left:16px;right:16px;bottom:14px" class="pf"><div><i></i>说一句</div><div><i></i>拍一张</div><div><i></i>记一笔</div></div>'
tbh=tabbar([('今天',1),('账本',0),('',0),('单据',0),('报税',0)],plus=2)
hb=HOMEB()
hc=('<div class="h1">今天</div><div class="sub">本月净利润 <b class="inc">+$4,820.50</b> · 可用 $9,310</div>'
 '<div class="todo"><div class="dot"></div><div class="m"><div class="t">2 张发票已逾期</div><div class="s">共 $3,200，点一下替你写催款信</div></div><div class="go">催款</div></div>'
 '<div class="todo"><div class="dot" style="background:var(--acc)"></div><div class="m"><div class="t">3 笔小票等你确认</div><div class="s">Bibi 已识别</div></div><div class="go">确认</div></div>'
 '<div class="todo"><div class="dot" style="background:var(--taxc)"></div><div class="m"><div class="t">GST 1 月 31 日到期</div><div class="s">预计应缴 $1,240</div></div><div class="go">查看</div></div>'
 '<div class="todo"><div class="dot" style="background:var(--inc)"></div><div class="m"><div class="t">今天没有新的异常</div><div class="s">账已对平，税额已清</div></div></div>')
open('home.html','w').write(page('首页形态方案',[
 ('首页 A · 对话为主（现状）','Bibi 头像 + 对话气泡 + 底部输入栏；像聊天软件，数字要点进别处才看到',phone('t-green',chat+bar,n5)),
 ('首页 B · 仪表盘','先看本月净利和收支税三数，再是待办；Bibi 退到底部输入栏',phone('t-green',hb+bar.replace('bottom:14px','bottom:6px'),tbh)),
 ('首页 C · 待办流 + 三键','一屏就是「今天要做什么」；底部固定 说一句 / 拍一张 / 记一笔，最适合单手',phone('t-green',hc+three.replace('bottom:14px','bottom:6px'),tabbar([('今天',1),('账本',0),('单据',0),('报税',0)])))],
 '推荐 B：老板打开 App 第一件事是看「我这月赚了多少、有什么要处理」，先给数字再给待办；Bibi 仍在底部随时可问。若 JOSHUA 想要「AI 同事」作为卖点，选 C（待办流就是 Bibi 的主动提醒）。A 保留聊天感但数字藏得深，这正是「网页/聊天软件感」的来源之一。'))
