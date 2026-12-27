# 官方税包签名与直写 RPC 白名单（P0-6）

## 为什么

2026-12-26 深度分析发现两个后门：`taxpack.hotSwap` 可热换整包税表，
`isOfficial` 缺省为 true 且无签名校验（哈希是调用方自带自验的可选参数），
自制包自称官方即可让 5 个非官方税包隔离阻断点全部放行；约 90 个直写 RPC
本身不查 `callerOrigin`，身份靠参数自报，信任边界全在未核实的宿主白名单。

P0-6 的封堵分两层，内核层为准、宿主层注入：

1. **税包官方签名**：官方税包带 Ed25519 签名，内核验签通过才认官方身份。
2. **直写 RPC 白名单**：外部身份只能调只读/提议面 RPC，直写面仅限老板本机宿主；
   `callerOrigin` 由宿主在加载内核时绑定注入，参数自报不能升级。

## 税包签名格式

- 签名消息：`obb-taxpack/v1\n{packId}\n{version}\n{sha256hex(税包原始字节)}`
  （`crates/obb-core/src/taxpack.rs::taxpack_signature_message`，与
  `scripts/sign-taxpack.mjs` 逐字一致）。
- 签名信封放在税包目录 `manifest.json` 的 `signature` 字段：
  `{"alg":"ed25519","keyId":"...","sig":"<64 字节签名 hex>"}`；
  `taxpack.hotSwap` 参数带同形 `signature`。
- 公钥编译进内核 `OFFICIAL_TAXPACK_KEYS`（keyId → 32 字节原始公钥 hex）。
  当前钥匙：`obb-taxpack-ed25519-2026-1`。
- 内置税包同样验签（`EMBEDDED_TAXPACK_SIGNATURE` 常量与 manifest 同步）：
  税包字节改了未重签，官方身份自动失效，工资/T4 隔离阻断点拦截；
  税率表本身仍可读，销售税参考预览照常。测试套件会先于上线抓到未重签。
- 包内自报 `isOfficial` 一律忽略（反序列化跳过该字段，缺省 false），
  验签通过后内核才置官方身份。
- `hotSwap` 只接受官方签名包（官方 → 官方），无签名/错钥匙/篡改字节
  一律 `TAXPACK_SIGNATURE_INVALID` 拒绝且现有税包不变；自制与区域参考税包
  继续走销售税参考预览路径（`regional_pack.rs`），永不进官方注册表。
- `expectedSha256` 参数保留作下载完整性双检，但不再是信任依据。

## 密钥生成、保管与轮换

- **生成**：2026-12-26 在维护方受控进程内生成 Ed25519 钥匙对
  （`obb-taxpack-ed25519-2026-1`），公钥进内核代码，当前官方税包已签名。
- **保管**：私钥种子（32 字节）只存于维护方现有安全通道——Cloudflare 账号
  专用 KV 命名空间 `obb-taxpack-signing`（键名含 keyId），通过 Muse 的
  Cloudflare 连接器在进程内取用。私钥永不进仓库、文件、日志或聊天；
  签名脚本只从环境变量/stdin 读种子、用完即弃、不打印不落盘。
  已知边界：能读该 KV 的账号凭据即可签名，与能部署云端 Worker 的信任域
  相同量级；钥匙丢失或疑似泄露按轮换处理，不影响已上线税包的验签
  （旧公钥保留期间）。
- **日常签名**（税表更新时）：从安全通道取种子 →
  `node scripts/sign-taxpack.mjs` 更新 manifest 的 `contentSha256` 与
  `signature` → 同步内核 `EMBEDDED_TAXPACK_SIGNATURE` 常量 → 跑内核测试
  （验签与隔离阻断点用例）→ 随内核/网站包热更上线。
- **轮换**（年度或疑似泄露时）：
  1. 生成新钥匙对，种子存入同一 KV 命名空间（新键名），旧键保留；
  2. 新公钥加进 `OFFICIAL_TAXPACK_KEYS`（与旧公钥并存），用新钥匙重签税包，
     更新 manifest 与内置签名常量；
  3. 内核随热更上线后，旧钥匙签名的包仍可验（并存期）；
  4. 下一个版本周期移除旧公钥并删除 KV 旧键，轮换完成。
  钥匙全失时同轮换：新钥匙 + 新公钥 + 重签随内核一起上线即可恢复，
  因为内置税包与内核同包交付，不存在「旧包配新内核」的窗口。

## 直写 RPC 白名单与宿主身份

分类真源在 `crates/obb-core/src/rpc_gate.rs`：110 个 RPC 逐一分类为
外部可调（只读/无状态计算/提议收件箱，`EXTERNAL_RPCS`）与老板专用直写面
（`OWNER_ONLY_RPCS`，含 `taxpack.hotSwap`、`ledger.postJournal`、
`moduleDoc.transitionStatus`、同步与模块安装等）。集成测试拿四个 RPC
处理器的 match 臂与分类表逐一核对，新增 RPC 未分类即测试失败。

宿主身份绑定（`set_host_identity`，WASM/C ABI 导出，JS 包装器
`ObbKernel.load(source, { identity })`）：

- **老板本机宿主**（Web 工作台与本机 scratch 内核）绑 owner：直写照常；
  参数可降级标注外部来源（本机替外部 AI 出卡如实标注 client_id）。
- **外部宿主**（Worker 的 Remote MCP、CPA 门户、税包/胶囊校验、晨报内核）
  绑 `external_mcp`：绑定是天花板，参数自报 owner 一律降回外部身份，
  直写 RPC 被内核以 `DIRECT_RPC_FORBIDDEN` 拒绝；`tools.call` 内部继续按
  外部身份分工具权限（老板专用工具不可见不可调）。
- 绑定单调收紧：已绑外部后绑 owner 无效。WASM 每实例一份静态量，
  Worker 每次 load 新实例重新绑定。
- 未绑定宿主身份的嵌入方（原生 CLI、内核测试）视为可信本机进程：
  参数身份照旧生效，tools 面缺省仍是外部身份（fail-closed 不变）。
  原生壳若将来直连内核，必须在启动时绑 owner（`obb_core_set_host_identity`）。

暴露面核实结论（2026-12-26）：Worker 对外只有 MCP `tools/list`/`tools/call`
（宿主注入外部身份，无通用 RPC 透传）、CPA 链接固定 `cfo.cpaExport`、
老板会话的税包草案/胶囊合成固定校验 RPC；Web 内核在老板设备上，
云端意图落地只走 `tools.call` 提议卡，且老板专用工具
（`resolve_proposal`/`mark_delivery`）已在客户端意图落地层拦截，
云端 AI 不能借本机 owner 身份确认卡片。
