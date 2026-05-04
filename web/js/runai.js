// Runai tools tab. initRunai(client) → { refresh }.

import { $, el, fmtJson, toast } from './ui.js';

export function initRunai(client) {
  $('reload-runai').onclick = refresh;
  $('runai-call-btn').onclick = call;

  async function refresh() {
    try {
      const tools = await client.call('runai.tools');
      const cont = $('runai-tools');
      cont.innerHTML = '';
      if (!tools.length) {
        cont.appendChild(el('p', { class: 'muted' }, '（无工具或 runai 未就绪）'));
        return;
      }
      const tbody = el('tbody', {});
      for (const t of tools) {
        tbody.appendChild(el('tr', {},
          el('td', { class: 'mono' }, t.name || '?'),
          el('td', { class: 'muted' }, t.description || ''),
          el('td', {}, el('button', {
            class: 'small',
            onclick: () => {
              $('runai-tool').value = t.name;
              if (t.inputSchema) {
                try {
                  $('runai-args').value = JSON.stringify(buildSampleArgs(t.inputSchema), null, 2);
                } catch { /* ignore */ }
              }
            },
          }, '填入')),
        ));
      }
      cont.appendChild(el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, 'name'), el('th', {}, 'description'), el('th', {}))),
        tbody
      ));
    } catch (e) {
      toast('runai.tools 失败: ' + (e.message || JSON.stringify(e)), 'err');
    }
  }

  async function call() {
    const tool = $('runai-tool').value.trim();
    if (!tool) { toast('tool 必填', 'err'); return; }
    let args;
    try { args = JSON.parse($('runai-args').value); }
    catch { toast('args JSON 解析失败', 'err'); return; }
    try {
      const r = await client.call('runai.call', { tool, args });
      const cont = $('runai-result');
      cont.innerHTML = '';
      cont.appendChild(el('h2', {}, '结果'));
      cont.appendChild(el('pre', { class: 'json-block' }, fmtJson(r)));
    } catch (e) {
      toast('runai.call 失败: ' + (e.message || JSON.stringify(e)), 'err');
    }
  }

  return { refresh };
}

function buildSampleArgs(schema) {
  if (!schema || !schema.properties) return {};
  const out = {};
  for (const [k, v] of Object.entries(schema.properties)) {
    out[k] = v.default ?? (
      v.type === 'string' ? '' :
      v.type === 'number' ? 0 :
      v.type === 'boolean' ? false :
      null
    );
  }
  return out;
}
