// 实时事件 log。订阅 client 通知，渲染到 #events-list。
// initEvents(client) → { setFilter }.

import { $, el, fmtJson, showModal } from './ui.js';

const MAX_EVENTS = 200;

export function initEvents(client) {
  const eventsList = $('events-list');
  let filterRpc = true;
  let filterBroadcast = true;

  $('filter-rpc').onchange = (e) => (filterRpc = e.target.checked);
  $('filter-broadcast').onchange = (e) => (filterBroadcast = e.target.checked);
  $('clear-events').onclick = () => (eventsList.innerHTML = '');

  client.onNotification((method, params) => {
    let kind = 'broadcast';
    let display = method;
    if (method === '__req__') {
      kind = 'req';
      display = `→ ${params.method}#${params.id}`;
    } else if (method === '__resp__') {
      kind = params.error ? 'error' : 'resp';
      display = `← ${params.method}#${params.id}` + (params.error ? ` ${params.error.code}` : '');
    }
    if ((kind === 'req' || kind === 'resp' || kind === 'error') && !filterRpc) return;
    if (kind === 'broadcast' && !filterBroadcast) return;

    const ts = new Date().toLocaleTimeString();
    const summary = params ? JSON.stringify(params).slice(0, 200) : '';
    const row = el('div', { class: `ev ${kind}`, style: { cursor: 'pointer' } },
      el('span', { class: 'ts' }, ts),
      el('span', { class: 'method' }, display),
      el('span', { class: 'mono muted' }, summary),
    );
    row.onclick = () => showModal(display, el('pre', { class: 'json-block' }, fmtJson(params)));
    eventsList.appendChild(row);
    while (eventsList.childNodes.length > MAX_EVENTS) {
      eventsList.removeChild(eventsList.firstChild);
    }
    eventsList.scrollTop = eventsList.scrollHeight;
  });
}
