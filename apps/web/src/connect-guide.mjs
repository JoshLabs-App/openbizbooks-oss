// 用途：App 内连接引导（Muse / Claude / ChatGPT 分平台截图级步骤 + 排障 + 首个提问示例）。
// 文案中文真源、英文走 i18n 词典；真实账号连接由用户在各平台操作，这里只给步骤。

const MCP_URL = 'https://cloud.openbizbooks.com/mcp';

const PLATFORMS = [
  {
    id: 'muse', name: 'Muse',
    steps: [
      '打开 Muse 的设置，找到「连接器 / Connectors」',
      '点「添加连接器 / Add connector」，选择自定义 MCP 连接器',
      `粘贴 MCP 地址：${MCP_URL}`,
      '连接方式选 OAuth（不要选静态令牌，除非你明确要用高级模式）',
      '浏览器会打开 OpenBizBooks 授权页：输入登录邮箱，点「发送登录邮件」',
      '在邮件里点「确认登录」，再点和授权页上一样的数字',
      '选择要连接的账本和权限（只读查账 / 只读+提议记账），点批准',
      '回到 Muse，用下面的示例提问验证连接',
    ],
  },
  {
    id: 'claude', name: 'Claude',
    steps: [
      '打开 Claude 设置（Settings），进入「Connectors / 连接器」',
      '点「Add custom connector / 添加自定义连接器」',
      `名称填 OpenBizBooks，地址粘贴：${MCP_URL}`,
      '保存后点 Connect，浏览器打开 OpenBizBooks 授权页',
      '输入登录邮箱，点「发送登录邮件」；在邮件里点确认，再点和授权页一样的数字',
      '选择账本和权限（建议先只读，确认无误再开提议记账），点批准',
      '回到 Claude 新开对话，启用 OpenBizBooks 连接器，用示例提问验证',
    ],
  },
  {
    id: 'chatgpt', name: 'ChatGPT',
    steps: [
      '打开 ChatGPT 设置，进入「Connectors / Apps（连接器）」；如看不到，先在设置里开启开发者模式（Developer mode）',
      '点「Create / Add（新建连接器）」，类型选 MCP server',
      `名称填 OpenBizBooks，MCP 地址粘贴：${MCP_URL}`,
      '鉴权方式选 OAuth，保存后点 Connect',
      '浏览器打开 OpenBizBooks 授权页：输入登录邮箱，点「发送登录邮件」',
      '在邮件里点「确认登录」，再点和授权页上一样的数字',
      '选择账本和权限，点批准；回到 ChatGPT 启用该连接器，用示例提问验证',
    ],
  },
];

const FIRST_PROMPTS = [
  '用 OpenBizBooks 看一下我这个月花了多少钱，按类别列出来。',
  '帮我记一笔：昨天在 Home Depot 买材料花了 113（含税），先给我看确认卡，不要直接入账。',
  '我现在有哪些发票还没收到钱？按到期日排。',
  '这期 GST/HST 要交多少？截止日是哪天？',
];

const TROUBLESHOOTING = [
  ['连接时报 401 / 未授权', '多半是授权过期或被撤销：在该平台断开后重新 Connect，走一遍邮箱数字点选批准；或在本页「已连接」里检查状态。'],
  ['AI 说只能看不能记', '连接时只给了「只读查账」。重新授权并勾选「提议记账」，或在下方生成带提议权限的静态令牌（高级）。'],
  ['AI 读不到账 / 说没有备份', '先在手机或网页打开 OpenBizBooks 登录并等同步完成（账本备份到云端后外部 AI 才能读）；新账本至少同步一次。'],
  ['AI 说已记好，但账本里没有', '提议不等于入账：卡片要等你在这里确认。看「待确认」卡片或让 AI 查 get_proposal_status；排队 7 天未确认会过期。'],
  ['数字点选点错了', '点错数字会整条作废（防钓鱼）。重新点「发送登录邮件」，用新邮件再点一次正确数字即可。'],
  ['想停掉某个 AI 的访问', '在本页「已连接」点撤销，立即生效；该 AI 马上读不到账、也提不了卡。'],
];

export function connectGuideHtml(esc) {
  const platformHtml = PLATFORMS.map((p) => `
    <details style="margin-top:var(--space-2);">
      <summary style="cursor:pointer;font-weight:700;">连接 ${esc(p.name)}（一步一步）</summary>
      <ol style="margin:var(--space-2) 0 0;padding-left:20px;line-height:1.7;">
        ${p.steps.map((s) => `<li>${esc(s)}</li>`).join('')}
      </ol>
    </details>`).join('');
  return `
    <div class="m-section" style="margin-top:var(--space-3);">
      <div class="m-section-label">连接引导（Muse / Claude / ChatGPT）</div>
      <div class="m-group">
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-sub">三个平台都用同一个 MCP 地址 + OAuth 授权，不用复制令牌。授权时只保留数字点选登录：邮件里点确认，再点和授权页一样的数字。</span>
          <span class="m-cell-label" style="font-family:var(--font-mono);word-break:break-all;">${MCP_URL}</span>
        </div>
        <button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.copyMcpUrlUi()">复制地址</button>
        </div>
        <div class="m-cell"><div class="m-cell-body">${platformHtml}</div></div>
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-label" style="font-weight:700;">连好后先这样问</span>
          ${FIRST_PROMPTS.map((q) => `<span class="m-cell-sub">· ${esc(q)}</span>`).join('')}
          <span class="m-cell-sub">记住：AI 提议的记账都会先变成待确认卡，你确认后才入账；工资、税务、删除、对外发送永远要你亲自确认。</span>
        </div></div>
        <div class="m-cell"><div class="m-cell-body">
          <span class="m-cell-label" style="font-weight:700;">常见问题</span>
          ${TROUBLESHOOTING.map(([q, a]) => `<span class="m-cell-sub"><strong>${esc(q)}</strong>：${esc(a)}</span>`).join('')}
        </div></div>
      </div>
    </div>`;
}
