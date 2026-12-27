// 用途：空状态唯一写法：线性图标 + 一句标题 + 一句说明 + 至多一个主动作。各页面不再各写一句灰字。
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** @param {{icon?:string,title:string,hint?:string,action?:{label:string,onclick:string}}} o  onclick 只放页面内写死的调用，不拼用户输入 */
export function emptyHtml({ icon = 'receipt', title, hint = '', action = null } = {}) {
  const ic = globalThis.window?.OBB?.icons?.render?.(icon, 24) || '';
  return `<div class="ui-empty" role="status"><span class="ui-empty-ic" aria-hidden="true">${ic}</span><strong class="ui-empty-t">${esc(title)}</strong>${hint ? `<span class="ui-empty-h">${esc(hint)}</span>` : ''}${action ? `<button type="button" class="ui-btn is-primary ui-pressable" onclick="${action.onclick}">${esc(action.label)}</button>` : ''}</div>`;
}
