// 用途：登录时账本被另存（先记账后登录 / 换账号）后，给老板看的一次性说明弹窗（体检 H2）。从 sync-bar.mjs 拆出，保持单文件 ≤800 行。

export function announceSetAside({ modal, esc }, moved, lastAccount = '') {
  const m = moved[0];
  const total = moved.reduce((n, x) => n + x.transactions, 0);
  const [title, text] = m.localOnly
    ? ['换了账号，原来的账本已单独留在本机',
      `这台设备上次登录的是另一个账号${lastAccount ? `（${esc(lastAccount)}）` : ''}。它在本机的 ${moved.length} 本账（共 ${total} 笔）已另存为「${esc(m.name)}」${moved.length > 1 ? '等' : ''}，只留在这台设备上，不会上传到现在登录的账号，也一笔没丢。在左上角可以随时切换查看。`]
    : ['登录前记的账，已另存为新账本',
      `你登录前在这台设备上记的 ${m.transactions} 笔账，已另存为新账本「${esc(m.name)}」${moved.length > 1 ? `等 ${moved.length} 本` : ''}，一笔没丢。账号里原有的「${esc(m.cloudName)}」没有改动，也没有和本机的账合在一起。在左上角可以随时切换查看。`];
  modal('obb-set-aside', `
    <div style="font-weight:700;font-size:var(--fs-lg);">${title}</div>
    <div class="settings-note">${text}</div>
    <div style="display:flex;justify-content:flex-end;"><button class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-set-aside')">知道了</button></div>`);
}
