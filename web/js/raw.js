// Raw RPC tab. initRaw(client).

import { $, el, fmtJson, toast } from './ui.js';

export function initRaw(client) {
  $('raw-call-btn').onclick = call;

  async function call() {
    const method = $('raw-method').value.trim();
    if (!method) { toast('method 必填', 'err'); return; }
    let params;
    try { params = JSON.parse($('raw-params').value || '{}'); }
    catch { toast('params JSON 解析失败', 'err'); return; }
    const cont = $('raw-result');
    try {
      const r = await client.call(method, params);
      cont.innerHTML = '';
      cont.appendChild(el('h2', {}, '结果'));
      cont.appendChild(el('pre', { class: 'json-block' }, fmtJson(r)));
    } catch (e) {
      cont.innerHTML = '';
      cont.appendChild(el('h2', {}, '错误'));
      cont.appendChild(el('pre', { class: 'json-block' }, fmtJson(e)));
    }
  }
}
