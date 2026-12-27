//! 用途：千人千面行业预设包（IndustryPack）——一句话职业识别、行业人话科目、预设商户记忆、胶囊自动装配与专属看板/快捷指令初始化。

use crate::book_admin::{get_book, update_book};
use crate::capsule_loader::CatalogCapsule;
use crate::errors::CoreError;
use crate::merchant_rules::upsert_merchant_rule;
use crate::module_registry::{install_or_update_module, is_module_enabled};
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy)]
pub struct IndustryAccountSpec {
    pub code: &'static str,
    pub name: &'static str,
    pub sub_kind: &'static str,
    pub report_line: &'static str,
    pub deductible: i64,
    pub itc_eligible: i64,
    pub meals_percent: i64,
}

#[derive(Debug, Clone, Copy)]
pub struct IndustrySlashSpec {
    pub slash: &'static str,
    pub label: &'static str,
    pub desc: &'static str,
    pub query: &'static str,
    pub text_filter: &'static str,
}

pub struct IndustryPackSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub subtitle: &'static str,
    pub recommended_modules: &'static [&'static str],
    pub accounts: &'static [IndustryAccountSpec],
    pub merchants: &'static [(&'static str, &'static str)],
    pub keywords: &'static [(&'static str, &'static str)],
    pub slash_commands: &'static [IndustrySlashSpec],
    pub pinned_chart_title: &'static str,
    pub pinned_chart_group_by: &'static str,
    pub pinned_chart_metric: &'static str,
    pub tips: &'static [&'static str],
    pub examples: &'static [&'static str],
}

const CONTRACTOR_ACCOUNTS: &[IndustryAccountSpec] = &[
    IndustryAccountSpec { code: "8320", name: "主材与五金物料", sub_kind: "materials", report_line: "8320", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8518", name: "外包与散工人工", sub_kind: "subcontractor", report_line: "8518", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8911", name: "工地设备与工具租赁", sub_kind: "operating", report_line: "8910", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8690", name: "工程商业险与牌照", sub_kind: "operating", report_line: "8690", deductible: 1, itc_eligible: 0, meals_percent: 100 },
];

const FOOD_ACCOUNTS: &[IndustryAccountSpec] = &[
    IndustryAccountSpec { code: "8320", name: "食材酒水进货", sub_kind: "cogs", report_line: "8320", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8812", name: "餐盒打包与一次性耗材", sub_kind: "supplies", report_line: "8810", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8521", name: "外卖平台抽成与推广", sub_kind: "operating", report_line: "8521", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8910", name: "店面房租与水电燃气", sub_kind: "operating", report_line: "8910", deductible: 1, itc_eligible: 1, meals_percent: 100 },
];

const BEAUTY_ACCOUNTS: &[IndustryAccountSpec] = &[
    IndustryAccountSpec { code: "8320", name: "美护产品与门店耗材", sub_kind: "materials", report_line: "8320", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8518", name: "技师手工提成与外包", sub_kind: "subcontractor", report_line: "8518", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8910", name: "门店房租与水电物业", sub_kind: "operating", report_line: "8910", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8521", name: "团购平台与拓客推广", sub_kind: "operating", report_line: "8521", deductible: 1, itc_eligible: 1, meals_percent: 100 },
];

const RIDESHARE_ACCOUNTS: &[IndustryAccountSpec] = &[
    IndustryAccountSpec { code: "9282", name: "加油充电与洗车保养", sub_kind: "mileage", report_line: "9281", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8690", name: "营运车险与路桥停车", sub_kind: "operating", report_line: "8690", deductible: 1, itc_eligible: 0, meals_percent: 100 },
    IndustryAccountSpec { code: "8710", name: "平台服务费与抽成", sub_kind: "operating", report_line: "8710", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8812", name: "手机流量与车内物料", sub_kind: "supplies", report_line: "8810", deductible: 1, itc_eligible: 1, meals_percent: 100 },
];

const SERVICES_ACCOUNTS: &[IndustryAccountSpec] = &[
    IndustryAccountSpec { code: "8518", name: "项目外包与协作费", sub_kind: "subcontractor", report_line: "8518", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8521", name: "广告投放与获客推广", sub_kind: "operating", report_line: "8521", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8860", name: "会计法务与行业协会", sub_kind: "operating", report_line: "8860", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8910", name: "工作室与居家办公分摊", sub_kind: "operating", report_line: "8910", deductible: 1, itc_eligible: 1, meals_percent: 100 },
];

const ECOMMERCE_ACCOUNTS: &[IndustryAccountSpec] = &[
    IndustryAccountSpec { code: "8320", name: "商品采购与拿货成本", sub_kind: "cogs", report_line: "8320", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "9275", name: "头程物流快递与海外仓", sub_kind: "operating", report_line: "9275", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8521", name: "平台佣金与站内投流", sub_kind: "operating", report_line: "8521", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8812", name: "包装纸箱与退换损耗", sub_kind: "supplies", report_line: "8810", deductible: 1, itc_eligible: 1, meals_percent: 100 },
];

const RETAIL_ACCOUNTS: &[IndustryAccountSpec] = &[
    IndustryAccountSpec { code: "8320", name: "店内商品进货成本", sub_kind: "cogs", report_line: "8320", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8910", name: "铺面房租与水电网络", sub_kind: "operating", report_line: "8910", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8710", name: "POS 刷卡手续费", sub_kind: "operating", report_line: "8710", deductible: 1, itc_eligible: 0, meals_percent: 100 },
    IndustryAccountSpec { code: "8812", name: "包装袋与陈列耗材", sub_kind: "supplies", report_line: "8810", deductible: 1, itc_eligible: 1, meals_percent: 100 },
];

const LANDLORD_ACCOUNTS: &[IndustryAccountSpec] = &[
    IndustryAccountSpec { code: "8960", name: "房屋维修与家电更换", sub_kind: "operating", report_line: "8960", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8910", name: "物业管理费、地税与水暖", sub_kind: "operating", report_line: "8910", deductible: 1, itc_eligible: 1, meals_percent: 100 },
    IndustryAccountSpec { code: "8690", name: "房东保险与按揭利息", sub_kind: "operating", report_line: "8690", deductible: 1, itc_eligible: 0, meals_percent: 100 },
    IndustryAccountSpec { code: "8518", name: "保洁布草与托管服务费", sub_kind: "subcontractor", report_line: "8518", deductible: 1, itc_eligible: 1, meals_percent: 100 },
];

pub const INDUSTRY_PACKS: &[IndustryPackSpec] = &[
    IndustryPackSpec {
        id: "contractor",
        label: "装修 / 工程承包",
        subtitle: "电工、水管暖通、木工油漆、屋顶园艺、工程队",
        recommended_modules: &["mod-invoicing", "mod-mileage", "mod-projects"],
        accounts: CONTRACTOR_ACCOUNTS,
        merchants: &[("home depot", "8320"), ("rona", "8320"), ("lowe's", "8320"), ("sherwin-williams", "8320"), ("sunbelt rentals", "8911"), ("shell", "9281"), ("petro-canada", "9281")],
        keywords: &[("主材", "8320"), ("电线", "8320"), ("开关", "8320"), ("管材", "8320"), ("阀门", "8320"), ("水泥", "8320"), ("木料", "8320"), ("油漆", "8320"), ("瓷砖", "8320"), ("五金", "8320"), ("外包", "8518"), ("分包", "8518"), ("散工", "8518"), ("工钱", "8518"), ("租设备", "8911"), ("脚手架", "8911"), ("牌照", "8690"), ("工程险", "8690"), ("加油", "9281"), ("油费", "9281")],
        slash_commands: &[
            IndustrySlashSpec { slash: "/主材", label: "主材与五金开销", desc: "今年买材料花了多少", query: "今年主材花了多少", text_filter: "主材" },
            IndustrySlashSpec { slash: "/分包", label: "外包与散工支出", desc: "今年分包人工合计", query: "今年外包花了多少", text_filter: "外包" },
        ],
        pinned_chart_title: "今年各分类工程成本分布",
        pinned_chart_group_by: "category",
        pinned_chart_metric: "expense",
        tips: &[
            "去工地、跑建材城的行车里程都能抵税，出门顺手记一趟。",
            "给分包师傅结算人工记得留好对方姓名和收据，年底报 T5018 / 1099-NEC 用得上。",
        ],
        examples: &["Home Depot 买主材 380 含税", "开车去工地 35 公里"],
    },
    IndustryPackSpec {
        id: "food",
        label: "餐饮 / 咖啡私厨",
        subtitle: "餐馆外卖、奶茶咖啡、烘焙甜品、家庭私房菜、餐车",
        recommended_modules: &["mod-recurring"],
        accounts: FOOD_ACCOUNTS,
        merchants: &[("sysco", "8320"), ("gordon food", "8320"), ("t&t", "8320"), ("大统华", "8320"), ("restaurant depot", "8320"), ("uline", "8812"), ("uber eats", "8521"), ("doordash", "8521"), ("fantuan", "8521"), ("饭团", "8521")],
        keywords: &[("进菜", "8320"), ("买菜", "8320"), ("食材", "8320"), ("牛肉", "8320"), ("猪肉", "8320"), ("海鲜", "8320"), ("牛奶", "8320"), ("茶叶", "8320"), ("面粉", "8320"), ("酒水", "8320"), ("餐盒", "8812"), ("打包盒", "8812"), ("吸管", "8812"), ("纸杯", "8812"), ("抽成", "8521"), ("外卖平台", "8521"), ("房租", "8910"), ("燃气", "8910"), ("水电", "8910")],
        slash_commands: &[
            IndustrySlashSpec { slash: "/食材", label: "食材酒水进货", desc: "本月进货成本合计", query: "这个月食材花了多少", text_filter: "食材" },
            IndustrySlashSpec { slash: "/打包", label: "餐盒与耗材开销", desc: "打包盒与一次性用品", query: "今年餐盒花了多少", text_filter: "餐盒" },
        ],
        pinned_chart_title: "今年食材、房租与平台抽成占比",
        pinned_chart_group_by: "category",
        pinned_chart_metric: "expense",
        tips: &[
            "超市买的生鲜基础食材大多零税率（0% GST），但餐盒、清洁剂含税可抵进项税，小票分开看更准。",
            "外卖平台打款通常是扣掉抽成后的净额，把平台抽成单独记一笔才不会少算成本。",
        ],
        examples: &["批发进食材 560 免税", "买打包餐盒 180 含税"],
    },
    IndustryPackSpec {
        id: "beauty",
        label: "美业 / 门店服务",
        subtitle: "美甲美睫、理发造型、美容皮肤管理、按摩理疗、宠物美容",
        recommended_modules: &["mod-recurring"],
        accounts: BEAUTY_ACCOUNTS,
        merchants: &[("sally beauty", "8320"), ("sephora", "8320"), ("cosmoprof", "8320"), ("groupon", "8521")],
        keywords: &[("甲油", "8320"), ("睫毛", "8320"), ("染膏", "8320"), ("洗护", "8320"), ("精油", "8320"), ("美容耗材", "8320"), ("一次性床单", "8320"), ("提成", "8518"), ("手工费", "8518"), ("技师", "8518"), ("房租", "8910"), ("物业", "8910"), ("团购", "8521"), ("小红书推广", "8521")],
        slash_commands: &[
            IndustrySlashSpec { slash: "/耗材", label: "美护产品与耗材", desc: "今年门店耗材进货", query: "今年美护耗材花了多少", text_filter: "耗材" },
            IndustrySlashSpec { slash: "/提成", label: "技师提成与外包", desc: "手工提成结算合计", query: "今年提成花了多少", text_filter: "提成" },
        ],
        pinned_chart_title: "最近 6 个月门店营业额与成本走势",
        pinned_chart_group_by: "month",
        pinned_chart_metric: "both",
        tips: &[
            "客人给的现金和电子转账收入建议按日或按周汇总入账，和银行流水对得上最省心。",
            "门店固定房租和水电网可以在「工具箱 → 周期账单」里设好到期提醒。",
        ],
        examples: &["进甲油胶耗材 320 含税", "今日门店营业收款 980"],
    },
    IndustryPackSpec {
        id: "rideshare",
        label: "网约车 / 货运配送",
        subtitle: "Uber / Lyft 司机、同城闪送、卡车货运、搬家车队",
        recommended_modules: &["mod-mileage"],
        accounts: RIDESHARE_ACCOUNTS,
        merchants: &[("shell", "9282"), ("esso", "9282"), ("petro-canada", "9282"), ("chevron", "9282"), ("husky", "9282"), ("tesla supercharger", "9282"), ("407 etr", "8690"), ("jiffy lube", "9282")],
        keywords: &[("加油", "9282"), ("汽油", "9282"), ("柴油", "9282"), ("充电", "9282"), ("洗车", "9282"), ("换机油", "9282"), ("轮胎", "9282"), ("保养", "9282"), ("修车", "9282"), ("车险", "8690"), ("保险", "8690"), ("高速费", "8690"), ("停车费", "8690"), ("抽成", "8710"), ("平台费", "8710"), ("话费", "8812"), ("手机支架", "8812")],
        slash_commands: &[
            IndustrySlashSpec { slash: "/油费", label: "加油充电与养车", desc: "今年油电与保养支出", query: "今年加油保养花了多少", text_filter: "加油" },
            IndustrySlashSpec { slash: "/车险", label: "营运车险与高速停车", desc: "保险与路桥停车合计", query: "今年车险停车花了多少", text_filter: "车险" },
        ],
        pinned_chart_title: "最近 6 个月跑车收入与养车支出对比",
        pinned_chart_group_by: "month",
        pinned_chart_metric: "both",
        tips: &[
            "网约车（Uber/Lyft）在加拿大从第一块钱起就属于必须登记 GST/HST 的营运业务，油费和保养里的税都能抵回。",
            "每天收车记下营运公里数，里程抵扣往往是跑车师傅最大的一笔合法省税项。",
        ],
        examples: &["今天跑车 120 公里", "Shell 加油 68 含税"],
    },
    IndustryPackSpec {
        id: "services",
        label: "专业服务 / 自由职业",
        subtitle: "设计摄影、IT 开发、咨询顾问、地产保险经纪、家教培训",
        recommended_modules: &["mod-invoicing", "mod-recurring"],
        accounts: SERVICES_ACCOUNTS,
        merchants: &[("adobe", "8811"), ("figma", "8811"), ("openai", "8811"), ("github", "8811"), ("cloudflare", "8811"), ("google ads", "8521"), ("meta ads", "8521"), ("linkedin", "8811")],
        keywords: &[("外包", "8518"), ("修图", "8518"), ("剪辑", "8518"), ("翻译", "8518"), ("协作", "8518"), ("投流", "8521"), ("广告", "8521"), ("推广", "8521"), ("名片", "8521"), ("会计师", "8860"), ("律师", "8860"), ("年费", "8860"), ("协会", "8860"), ("房租", "8910"), ("工作室", "8910"), ("宽带", "8910"), ("订阅", "8811"), ("软件", "8811")],
        slash_commands: &[
            IndustrySlashSpec { slash: "/客户榜", label: "各客户收入排行", desc: "看哪位客户贡献最高", query: "今年按客户看收入", text_filter: "" },
            IndustrySlashSpec { slash: "/软件", label: "软件与订阅开销", desc: "今年 SaaS 工具总花费", query: "今年软件订阅花了多少", text_filter: "软件" },
        ],
        pinned_chart_title: "今年各客户收入贡献排行",
        pinned_chart_group_by: "counterparty",
        pinned_chart_metric: "income",
        tips: &[
            "自由职业进项支出少，如果年营业额在 $400,000 以内，用「简易计税法」通常能合法少交几百到几千块销售税。",
            "在家办公可按办公区面积比例抵扣部分水电暖、网络和房租（居家办公分摊）。",
        ],
        examples: &["开票 Acme 2000", "Adobe 软件订阅 45 含税"],
    },
    IndustryPackSpec {
        id: "ecommerce",
        label: "电商 / 跨境批发",
        subtitle: "Amazon / Shopify 卖家、TikTok 带货、海外仓一件代发、团购批发",
        recommended_modules: &["mod-recurring"],
        accounts: ECOMMERCE_ACCOUNTS,
        merchants: &[("shopify", "8811"), ("amazon", "8521"), ("canada post", "9275"), ("ups", "9275"), ("fedex", "9275"), ("dhl", "9275"), ("chit chats", "9275"), ("stallion express", "9275"), ("uline", "8812"), ("meta ads", "8521"), ("tiktok", "8521")],
        keywords: &[("拿货", "8320"), ("采购", "8320"), ("货款", "8320"), ("补货", "8320"), ("运费", "9275"), ("快递", "9275"), ("物流", "9275"), ("头程", "9275"), ("海运", "9275"), ("清关", "9275"), ("海外仓", "9275"), ("仓储费", "9275"), ("佣金", "8521"), ("投流", "8521"), ("广告", "8521"), ("纸箱", "8812"), ("气泡膜", "8812"), ("胶带", "8812")],
        slash_commands: &[
            IndustrySlashSpec { slash: "/拿货", label: "采购拿货成本", desc: "今年进货总支出", query: "今年拿货采购花了多少", text_filter: "采购" },
            IndustrySlashSpec { slash: "/物流", label: "物流快递与仓储", desc: "头程尾程运费合计", query: "今年物流运费花了多少", text_filter: "物流" },
        ],
        pinned_chart_title: "今年拿货、物流与投流成本结构",
        pinned_chart_group_by: "category",
        pinned_chart_metric: "expense",
        tips: &[
            "发往境外的出口订单通常属于零税率（Zero-rated），不用收海外买家 GST/HST，但境内采购和打包费付的税照样能全额退回。",
            "把采购货款、物流运费、平台投流拆成三个科目看，哪款产品真赚钱一眼就清。",
        ],
        examples: &["Chit Chats 寄件运费 145 含税", "工厂补货采购 2800"],
    },
    IndustryPackSpec {
        id: "retail",
        label: "实体小店 / 零售",
        subtitle: "便利店、花店、服装买手店、烟酒杂货、文具礼品店",
        recommended_modules: &["mod-recurring"],
        accounts: RETAIL_ACCOUNTS,
        merchants: &[("costco", "8320"), ("uline", "8812"), ("square", "8710"), ("moneris", "8710"), ("clover", "8710"), ("stripe", "8710")],
        keywords: &[("进货", "8320"), ("批发", "8320"), ("补货", "8320"), ("鲜花", "8320"), ("货款", "8320"), ("房租", "8910"), ("铺租", "8910"), ("电费", "8910"), ("水电", "8910"), ("刷卡费", "8710"), ("手续费", "8710"), ("包装袋", "8812"), ("礼盒", "8812"), ("收银纸", "8812")],
        slash_commands: &[
            IndustrySlashSpec { slash: "/进货", label: "商品进货成本", desc: "今年店内进货总计", query: "今年进货花了多少", text_filter: "进货" },
            IndustrySlashSpec { slash: "/铺租", label: "铺面房租与水电", desc: "固定门店开销合计", query: "今年房租水电花了多少", text_filter: "房租" },
        ],
        pinned_chart_title: "最近 6 个月门店营收与进货支出对比",
        pinned_chart_group_by: "month",
        pinned_chart_metric: "both",
        tips: &[
            "POS 机刷卡手续费属于免税金融服务费（不含 GST/HST），单独归类方便年底跟收单行年终账单核对。",
            "年末盘点一下还没卖掉的库存金额告诉会计师，报税时只算已售出商品的成本。",
        ],
        examples: &["批发商进货 1600 含税", "今日门店收银 1180"],
    },
    IndustryPackSpec {
        id: "landlord",
        label: "房东收租 / 民宿",
        subtitle: "住宅长租、Airbnb 民宿短租、商铺厂房出租、托管二房东",
        recommended_modules: &["mod-recurring", "mod-assets"],
        accounts: LANDLORD_ACCOUNTS,
        merchants: &[("home depot", "8960"), ("rona", "8960"), ("ikea", "8960"), ("airbnb", "8518"), ("enbridge", "8910"), ("hydro", "8910")],
        keywords: &[("维修", "8960"), ("修水管", "8960"), ("换锁", "8960"), ("刷墙", "8960"), ("家电", "8960"), ("物业费", "8910"), ("管理费", "8910"), ("地税", "8910"), ("水暖", "8910"), ("燃气", "8910"), ("房东险", "8690"), ("房屋保险", "8690"), ("利息", "8690"), ("保洁", "8518"), ("清洁费", "8518"), ("布草", "8518"), ("托管", "8518")],
        slash_commands: &[
            IndustrySlashSpec { slash: "/维修", label: "房屋维修与保养", desc: "今年修缮支出合计", query: "今年维修花了多少", text_filter: "维修" },
            IndustrySlashSpec { slash: "/物业", label: "物业费、地税与水暖", desc: "持有房产固定成本", query: "今年物业地税花了多少", text_filter: "物业" },
        ],
        pinned_chart_title: "最近 6 个月租金收入与养房成本走势",
        pinned_chart_group_by: "month",
        pinned_chart_metric: "both",
        tips: &[
            "普通住宅长租免征销售税（不可抵进项税），但少于 30 天的 Airbnb 短租和商业铺面出租通常需要按规计征销售税。",
            "日常小修小补当年全额抵扣；换屋顶、大电器等大额改良可在「工具箱 → 固定资产」里按年计提折旧。",
        ],
        examples: &["收到 203 室房租 2400 免税", "请师傅修暖气 280 含税"],
    },
    IndustryPackSpec {
        id: "other",
        label: "其他个体生意",
        subtitle: "通用小微个体户、工作室、副业与混合经营",
        recommended_modules: &["mod-invoicing"],
        accounts: &[],
        merchants: &[],
        keywords: &[("吃饭", "8523"), ("咖啡", "8523"), ("餐", "8523"), ("打印", "8810"), ("文具", "8810"), ("办公", "8810"), ("软件", "8811"), ("订阅", "8811"), ("加油", "9281"), ("油费", "9281"), ("停车", "9281")],
        slash_commands: &[],
        pinned_chart_title: "最近 6 个月收支趋势",
        pinned_chart_group_by: "month",
        pinned_chart_metric: "both",
        tips: &[
            "记账不用背会计名词：有小票就拍，没小票说一句花了多少钱，改过一次分类我就会记住。",
        ],
        examples: &["Staples 买办公用品 65 含税", "收到客户款 1500"],
    },
];

pub fn find_pack(id: &str) -> &'static IndustryPackSpec {
    INDUSTRY_PACKS
        .iter()
        .find(|p| p.id == id)
        .unwrap_or_else(|| INDUSTRY_PACKS.last().unwrap())
}

fn clean_trade_label(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    for pat in [
        "把账本改成", "切换行业：", "切换行业:", "切换行业", "行业改成", "改成",
        "我是做", "我是开", "我是跑", "我是干", "我主要做", "我们是做", "我们做",
        "我开了一家", "我开了个", "我做的是", "我开的是", "我是名", "我是一名", "我是个", "我是",
        "我做", "我开", "我跑", "我干",
    ] {
        if let Some(rest) = s.strip_prefix(pat) {
            s = rest.trim().to_string();
            break;
        }
    }
    for suf in ["模式的", "模式", "生意的", "行业的", "的账本", "的"] {
        if s.chars().count() > 3 {
            if let Some(stem) = s.strip_suffix(suf) {
                s = stem.trim().to_string();
                break;
            }
        }
    }
    s.chars().take(60).collect::<String>().trim().to_string()
}

fn subtrade_account_override(low: &str) -> Option<(&'static str, &'static str)> {
    let rules: &[(&[&str], (&str, &str))] = &[
        (&["电工", "弱电", "electric"], ("8320", "线缆开关与电工主材")),
        (&["水管", "水暖", "暖通", "空调", "plumb", "hvac"], ("8320", "管材阀门与暖通主材")),
        (&["木工", "油漆", "瓷砖", "地板", "屋顶", "园艺", "装修", "reno", "paint", "roof", "landscap"], ("8320", "木料油漆与装修主材")),
        (&["奶茶", "咖啡", "饮品", "bubble tea", "cafe", "coffee"], ("8320", "茶叶奶浆与饮品原料")),
        (&["烘焙", "蛋糕", "甜品", "面包", "bakery"], ("8320", "面粉乳品与烘焙原料")),
        (&["美甲", "美睫", "nail", "lash"], ("8320", "甲油胶与美睫耗材")),
        (&["理发", "美发", "发廊", "barber", "hair"], ("8320", "染烫洗护与美发耗材")),
        (&["宠物", "猫", "狗", "pet", "groom"], ("8320", "洗护用品与宠物耗材")),
    ];
    for (needles, ov) in rules {
        if needles.iter().any(|n| low.contains(n)) {
            return Some(*ov);
        }
    }
    None
}

/// Resolves free-text trade description + optional explicit industry ID into `(pack, clean_trade_label, account_name_override)`.
pub fn resolve_trade_description(
    trade_text: &str,
    explicit_industry: Option<&str>,
) -> (&'static IndustryPackSpec, String, Option<(&'static str, &'static str)>) {
    let label = clean_trade_label(trade_text);
    let low = label.to_lowercase();

    let inferred = if !low.is_empty() {
        let map: &[(&str, &[&str])] = &[
            ("contractor", &["装修", "电工", "水管", "水暖", "暖通", "空调", "木工", "油漆", "屋顶", "园艺", "除雪", "门窗", "瓷砖", "地板", "焊工", "建筑", "工程", "承包", "包工", "handyman", "electric", "plumb", "hvac", "roof", "contract", "reno", "landscap"]),
            ("food", &["餐", "饭店", "外卖", "私厨", "私房菜", "奶茶", "咖啡", "烘焙", "甜品", "蛋糕", "烧烤", "火锅", "面馆", "小吃", "餐车", "厨房", "restaurant", "cafe", "coffee", "bakery", "catering", "food"]),
            ("beauty", &["美甲", "美睫", "美容", "美发", "理发", "发廊", "纹绣", "皮肤", "按摩", "推拿", "理疗", "养生", "spa", "瑜伽", "普拉提", "健身", "宠物美容", "宠物店", "salon", "nail", "barber", "massage", "pet"]),
            ("rideshare", &["uber", "lyft", "网约车", "跑车", "出租车", "专车", "代驾", "送餐", "闪送", "跑腿", "配送", "卡车", "货运", "拉货", "搬家", "车队", "delivery", "truck", "driver", "moving", "courier"]),
            ("ecommerce", &["电商", "跨境", "亚马逊", "amazon", "shopify", "tiktok", "独立站", "网店", "淘宝", "代购", "团购", "微商", "一件代发", "海外仓", "批发电商", "ecommerce"]),
            ("landlord", &["房东", "收租", "出租", "民宿", "airbnb", "短租", "长租", "二房东", "公寓出租", "商铺出租", "landlord", "rental"]),
            ("retail", &["便利店", "超市", "小店", "杂货", "花店", "鲜花", "服装店", "买手店", "烟酒", "礼品店", "文具店", "实体店", "门市", "retail", "shop", "florist", "boutique"]),
            ("services", &["设计", "摄影", "摄像", "剪辑", "自媒体", "博主", "网红", "开发", "程序员", "软件", "咨询", "顾问", "翻译", "律所", "律师", "会计", "家教", "培训", "老师", "音乐", "经纪", "地产", "保险", "保洁", "清洁", "freelanc", "design", "photo", "consult", "agency", "coach", "tutor", "realtor"]),
        ];
        map.iter()
            .find(|(_, kws)| kws.iter().any(|k| low.contains(k)))
            .map(|(id, _)| *id)
    } else {
        None
    };

    let chosen_id = match (explicit_industry.filter(|s| !s.is_empty()), inferred) {
        (Some(exp), _) if exp != "other" => exp,
        (_, Some(inf)) => inf,
        (Some(exp), None) => exp,
        (None, None) => "other",
    };
    let pack = find_pack(chosen_id);
    let override_pair = subtrade_account_override(&low);
    (pack, label, override_pair)
}

pub fn catalog_json() -> Value {
    let items: Vec<Value> = INDUSTRY_PACKS.iter().map(|p| json!({
        "id": p.id, "label": p.label, "subtitle": p.subtitle,
        "recommendedModules": p.recommended_modules,
        "accounts": p.accounts.iter().map(|a| json!({ "code": a.code, "name": a.name, "reportLine": a.report_line })).collect::<Vec<_>>(),
        "slashCommands": p.slash_commands.iter().map(|c| json!({ "slash": c.slash, "label": c.label, "query": c.query })).collect::<Vec<_>>(),
        "tips": p.tips, "examples": p.examples,
    })).collect();
    json!({ "packs": items })
}

pub fn preview_industry_pack(trade_text: &str, explicit_industry: Option<&str>) -> Value {
    let (pack, trade_label, ov) = resolve_trade_description(trade_text, explicit_industry);
    let accounts: Vec<Value> = pack.accounts.iter().map(|a| {
        let name = match ov { Some((c, custom)) if c == a.code => custom, _ => a.name };
        json!({ "code": a.code, "name": name, "subKind": a.sub_kind, "reportLine": a.report_line })
    }).collect();
    json!({
        "industry": pack.id, "industryLabel": pack.label, "subtitle": pack.subtitle,
        "tradeLabel": trade_label,
        "displayLabel": if trade_label.is_empty() { pack.label.to_string() } else { trade_label },
        "recommendedModules": pack.recommended_modules, "accounts": accounts,
        "slashCommands": pack.slash_commands.iter().map(|c| json!({ "slash": c.slash, "label": c.label, "desc": c.desc, "query": c.query })).collect::<Vec<_>>(),
        "pinnedChartTitle": pack.pinned_chart_title, "tips": pack.tips, "examples": pack.examples,
    })
}

fn upsert_industry_account(
    conn: &DbConn,
    book_id: &str,
    spec: &IndustryAccountSpec,
    override_name: Option<&str>,
    device_id: &str,
    now: &str,
) -> Result<String, CoreError> {
    let acc_id = format!("{book_id}:{}", spec.code);
    let target_name = override_name.unwrap_or(spec.name);
    let existing = conn.query_json_rows(
        "SELECT id, name, is_system FROM accounts WHERE book_id = ? AND code = ?",
        &[book_id.into(), spec.code.into()],
    )?;
    if existing.is_empty() {
        conn.execute(
            r#"INSERT INTO accounts
               (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
                deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
                is_system, archived, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'expense', ?, 'debit', ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)"#,
            &[
                acc_id.as_str().into(),
                book_id.into(),
                spec.code.into(),
                target_name.into(),
                spec.sub_kind.into(),
                spec.report_line.into(),
                spec.deductible.into(),
                spec.itc_eligible.into(),
                spec.meals_percent.into(),
                now.into(),
                now.into(),
            ],
        )?;
        record_entity_mutation(conn, book_id, "account", &acc_id, "upsert", device_id, now)?;
        return Ok(target_name.to_string());
    }
    let cur_id = existing[0].get("id").and_then(|v| v.as_str()).unwrap_or(&acc_id).to_string();
    let cur_name = existing[0].get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let is_sys = existing[0].get("is_system").and_then(|v| v.as_i64()).unwrap_or(0) == 1;
    let known_preset = INDUSTRY_PACKS
        .iter()
        .flat_map(|p| p.accounts.iter().map(|a| a.name))
        .chain([
            "线缆开关与电工主材", "管材阀门与暖通主材", "木料油漆与装修主材",
            "茶叶奶浆与饮品原料", "面粉乳品与烘焙原料", "甲油胶与美睫耗材",
            "染烫洗护与美发耗材", "洗护用品与宠物耗材",
        ])
        .any(|n| n == cur_name);
    if (is_sys || known_preset) && cur_name != target_name {
        conn.execute(
            "UPDATE accounts SET name = ?, sub_kind = ?, report_line = ?, is_system = 0, archived = 0, updated_at = ? WHERE id = ?",
            &[target_name.into(), spec.sub_kind.into(), spec.report_line.into(), now.into(), cur_id.as_str().into()],
        )?;
        record_entity_mutation(conn, book_id, "account", &cur_id, "upsert", device_id, now)?;
        return Ok(target_name.to_string());
    }
    Ok(cur_name)
}

fn ensure_cash_account_if_needed(
    conn: &DbConn,
    book_id: &str,
    money_channels: &[String],
    device_id: &str,
    now: &str,
) -> Result<bool, CoreError> {
    if !money_channels.iter().any(|c| c == "cash") {
        return Ok(false);
    }
    let has_cash = conn
        .query_i64(
            "SELECT COUNT(*) FROM accounts WHERE book_id = ? AND (sub_kind = 'cash' OR code = '1010')",
            &[book_id.into()],
        )?
        .unwrap_or(0)
        > 0;
    if has_cash {
        return Ok(false);
    }
    let acc_id = format!("{book_id}:1010");
    conn.execute(
        r#"INSERT INTO accounts
           (id, book_id, code, name, kind, sub_kind, normal_side, report_line,
            deductible, itc_eligible, meals_percent, opening_balance_cents, balance_cents,
            is_system, archived, created_at, updated_at)
           VALUES (?, ?, '1010', '备用现金 / 零钱箱', 'asset', 'cash', 'debit', '', 0, 0, 100, 0, 0, 0, 0, ?, ?)"#,
        &[acc_id.as_str().into(), book_id.into(), now.into(), now.into()],
    )?;
    record_entity_mutation(conn, book_id, "account", &acc_id, "upsert", device_id, now)?;
    Ok(true)
}

/// Atomically applies an `IndustryPack` + owner onboarding profile + capsules + synced workspace presets.
pub fn apply_industry_pack(
    conn: &DbConn,
    book_id: &str,
    p: &Value,
    capsules: &[CatalogCapsule],
    device_id: &str,
    now: &str,
) -> Result<Value, CoreError> {
    let dry_run = p.get("dryRun").and_then(|v| v.as_bool()).unwrap_or(false);
    let trade_text = p.get("tradeText").or_else(|| p.get("tradeLabel")).and_then(|v| v.as_str()).unwrap_or("");
    let explicit_ind = p.get("industry").and_then(|v| v.as_str());
    let (pack, trade_label, ov) = resolve_trade_description(trade_text, explicit_ind);

    let run = |db: &DbConn| -> Result<Value, CoreError> {
        let current = get_book(db, book_id)?;
        let mut seeded_accounts = Vec::new();
        for spec in pack.accounts {
            let ov_name = match ov {
                Some((c, custom)) if c == spec.code => Some(custom),
                _ => None,
            };
            let final_name = upsert_industry_account(db, book_id, spec, ov_name, device_id, now)?;
            seeded_accounts.push(json!({ "code": spec.code, "name": final_name, "reportLine": spec.report_line }));
        }

        let channels: Vec<String> = p
            .get("moneyChannels")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_else(|| {
                current["profile"]["moneyChannels"]
                    .as_array()
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default()
            });
        let cash_account_created = ensure_cash_account_if_needed(db, book_id, &channels, device_id, now)?;

        let mut enabled_modules = Vec::new();
        for mod_id in pack.recommended_modules {
            if is_module_enabled(db, book_id, mod_id)? {
                enabled_modules.push((*mod_id).to_string());
                continue;
            }
            if let Some(cap) = capsules.iter().find(|c| c.spec.id == *mod_id) {
                let mut spec = cap.spec.clone();
                spec.enabled = true;
                for dep in &spec.dependencies {
                    if !is_module_enabled(db, book_id, dep)? {
                        if let Some(dep_cap) = capsules.iter().find(|c| c.spec.id == *dep) {
                            let mut dspec = dep_cap.spec.clone();
                            dspec.enabled = true;
                            install_or_update_module(db, book_id, &dspec, Some(dep_cap.raw_content.as_bytes()), device_id, now, true)?;
                        }
                    }
                }
                install_or_update_module(db, book_id, &spec, Some(cap.raw_content.as_bytes()), device_id, now, true)?;
                enabled_modules.push((*mod_id).to_string());
            }
        }

        let mut seeded_rules = 0usize;
        for (merchant_pat, acct_code) in pack.merchants {
            let has_verified = db
                .query_i64(
                    "SELECT COUNT(*) FROM merchant_rules WHERE book_id = ? AND merchant_pattern = ? AND verified = 1",
                    &[book_id.into(), (*merchant_pat).into()],
                )?
                .unwrap_or(0)
                > 0;
            if !has_verified {
                upsert_merchant_rule(db, book_id, merchant_pat, acct_code, None, "", false, device_id, now)?;
                seeded_rules += 1;
            }
        }

        let cur_ws = current.get("workspace").cloned().unwrap_or_else(|| json!({}));
        let mut pins: Vec<Value> = cur_ws
            .get("pinnedCharts")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|x| x.get("source").and_then(|v| v.as_str()) != Some("industry_pack"))
            .collect();
        if pack.id != "other" {
            let range = if pack.pinned_chart_group_by == "month" {
                json!({ "kind": "lastMonths", "n": 6 })
            } else {
                json!({ "kind": "thisYear" })
            };
            let mut args = json!({ "group_by": pack.pinned_chart_group_by });
            if pack.pinned_chart_metric == "expense" {
                args["entry_kind"] = json!("expense");
            }
            pins.push(json!({
                "id": format!("ind-pin-{}", pack.id),
                "title": pack.pinned_chart_title,
                "args": args,
                "metric": pack.pinned_chart_metric,
                "range": range,
                "source": "industry_pack"
            }));
        }

        let mut cmds: Vec<Value> = cur_ws
            .get("savedCommands")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|x| x.get("source").and_then(|v| v.as_str()) != Some("industry_pack"))
            .collect();
        for sc in pack.slash_commands {
            let mut q_args = json!({ "scope": "transactions" });
            if !sc.text_filter.is_empty() {
                q_args["text"] = json!(sc.text_filter);
            } else {
                q_args["group_by"] = json!("counterparty");
            }
            cmds.push(json!({
                "id": format!("ind-cmd-{}-{}", pack.id, sc.slash.trim_start_matches('/')),
                "slash": sc.slash,
                "label": sc.label,
                "desc": sc.desc,
                "query": sc.query,
                "custom": true,
                "source": "industry_pack",
                "parsed": {
                    "tool": "query_ledger",
                    "args": q_args,
                    "summary": sc.label,
                    "chart": if sc.text_filter.is_empty() {
                        json!({ "title": sc.label, "metric": "income", "range": { "kind": "thisYear" } })
                    } else {
                        Value::Null
                    }
                }
            }));
        }

        let mut profile_patch = json!({
            "industry": pack.id,
            "tradeLabel": trade_label,
            "onboarded": true,
        });
        if let Some(v) = p.get("ownerName").and_then(|v| v.as_str()) {
            profile_patch["ownerName"] = json!(v);
        }
        if let Some(v) = p.get("colleagueName").and_then(|v| v.as_str()) {
            profile_patch["colleagueName"] = json!(v);
        }
        if p.get("moneyChannels").is_some() {
            profile_patch["moneyChannels"] = json!(channels);
        }
        let mut book_changes = json!({
            "profile": profile_patch,
            "workspace": {
                "pinnedCharts": pins,
                "savedCommands": cmds,
            }
        });
        if let Some(tr) = p.get("taxRegistered").and_then(|v| v.as_bool()) {
            book_changes["taxRegistered"] = json!(tr);
        }
        let updated_book = update_book(db, book_id, &book_changes, device_id, now)?;

        Ok(json!({
            "dryRun": dry_run,
            "industry": pack.id,
            "industryLabel": pack.label,
            "tradeLabel": trade_label,
            "displayLabel": if trade_label.is_empty() { pack.label.to_string() } else { trade_label.clone() },
            "accountsSeeded": seeded_accounts,
            "cashAccountCreated": cash_account_created,
            "modulesEnabled": enabled_modules,
            "merchantRulesSeeded": seeded_rules,
            "slashCommands": pack.slash_commands.iter().map(|c| c.slash).collect::<Vec<_>>(),
            "pinnedChartTitle": pack.pinned_chart_title,
            "tips": pack.tips,
            "examples": pack.examples,
            "book": updated_book,
        }))
    };

    if dry_run {
        conn.execute("SAVEPOINT obb_ind_dryrun", &[])?;
        let res = run(conn);
        let _ = conn.execute("ROLLBACK TO SAVEPOINT obb_ind_dryrun", &[]);
        let _ = conn.execute("RELEASE SAVEPOINT obb_ind_dryrun", &[]);
        res
    } else {
        conn.in_transaction(run)
    }
}

/// Infers an industry-appropriate expense account when a book has configured an `IndustryPack`
/// and neither explicit `expense_account` nor `merchant_rules` matched.
pub fn infer_industry_expense_account(
    conn: &DbConn,
    book_id: &str,
    merchant: &str,
    memo: &str,
) -> Result<Option<(String, String)>, CoreError> {
    let combined = format!("{merchant} {memo}").trim().to_lowercase();
    if combined.is_empty() {
        return Ok(None);
    }
    let raw = conn
        .query_string("SELECT metadata_json FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or_default();
    let meta: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    let industry = meta
        .get("profile")
        .and_then(|p| p.get("industry"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if industry.is_empty() {
        return Ok(None);
    }
    let pack = find_pack(industry);
    for (kw, code) in pack.keywords.iter().chain(find_pack("other").keywords.iter()) {
        if combined.contains(&kw.to_lowercase()) {
            let exists = conn
                .query_i64(
                    "SELECT COUNT(*) FROM accounts WHERE book_id = ? AND code = ? AND archived = 0",
                    &[book_id.into(), (*code).into()],
                )?
                .unwrap_or(0)
                > 0;
            if exists {
                return Ok(Some(((*code).to_string(), format!("industry_pack:{industry}:{kw}"))));
            }
        }
    }
    Ok(None)
}
