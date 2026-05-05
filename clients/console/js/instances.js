// 实例（运行中 CC 进程）管理。会话历史 tab 的"继续"按钮把 sessionId
// 透传到这里调 session.create resumeFromSessionId。
// initInstances(client) → { refresh, prefillResume(session) }

import { $, el, fmtTime, toast, showModal, closeModal } from './ui.js';

export function initInstances(client) {
  const subscribed = new Set();
  const locked = new Set();
  const streamBuffers = new Map(); // instanceId -> string

  $('reload-sessions').onclick = refresh;
  $('include-all').onchange = refresh;
  $('create-btn').onclick = create;

  async function create() {
    const cwd = $('create-cwd').value.trim();
    const model = $('create-model').value.trim();
    const resume = $('create-resume').value.trim();
    if (!cwd || !model) { toast('cwd & model 必填', 'err'); return; }
    try {
      const inst = await client.call('session.create', {
        cwd,
        model,
        ...(resume ? { resumeFromSessionId: resume } : {}),
      });
      toast('已创建 ' + inst.id, 'ok');
      refresh();
    } catch (e) {
      toast('session.create 失败: ' + (e.message || JSON.stringify(e)), 'err');
    }
  }

  async function refresh() {
    try {
      const list = await client.call('session.list', { includeAll: $('include-all').checked });
      const tbody = $('sessions-table').querySelector('tbody');
      tbody.innerHTML = '';
      for (const s of list) {
        const id = s.id;
        const isSubscribed = subscribed.has(id);
        const isLocked = locked.has(id);
        tbody.appendChild(el('tr', {},
          el('td', { class: 'mono', title: id }, id.slice(0, 8) + '…'),
          el('td', { class: 'mono' },
            el('div', { class: 'muted' }, s.cwd),
            el('div', {}, s.model)
          ),
          el('td', {}, el('span', { class: 'pill ' + s.status }, s.status)),
          el('td', { class: 'mono muted' }, s.sessionId ? s.sessionId.slice(0, 8) + '…' : '-'),
          el('td', {}, isLocked ? el('span', { class: 'pill active' }, '我持有') : el('span', { class: 'muted' }, '-')),
          el('td', { class: 'row-actions' },
            isSubscribed
              ? el('button', { class: 'small', onclick: () => unsubscribe(id) }, '取消订阅')
              : el('button', { class: 'small', onclick: () => subscribe(id) }, '订阅'),
            isLocked
              ? el('button', { class: 'small', onclick: () => releaseLock(id) }, '释放锁')
              : el('button', { class: 'small', onclick: () => acquireLock(id) }, '获取锁'),
            el('button', { class: 'small', onclick: () => promptSend(id) }, '发送'),
            el('button', { class: 'small', onclick: () => snapshotMetric(id) }, '快照'),
            s.status === 'active'
              ? el('button', { class: 'small danger', onclick: () => kill(id) }, '杀') : null,
          )
        ));
        if (isSubscribed && streamBuffers.has(id)) {
          tbody.appendChild(el('tr', {}, el('td', { colspan: 6 },
            el('div', { class: 'muted', style: { fontSize: '11px' } }, 'stream output:'),
            el('div', { class: 'stream-output', id: 'stream-' + id }, streamBuffers.get(id))
          )));
        }
      }
      if (!list.length) {
        tbody.appendChild(el('tr', {}, el('td', { colspan: 6, class: 'muted' }, '（无实例）')));
      }
    } catch (e) {
      toast('session.list 失败: ' + (e.message || JSON.stringify(e)), 'err');
    }
  }

  async function subscribe(id) {
    try {
      await client.call('session.subscribe', { instanceId: id, kind: 'both' });
      subscribed.add(id);
      streamBuffers.set(id, streamBuffers.get(id) || '');
      refresh();
    } catch (e) { toast('subscribe 失败: ' + (e.message || JSON.stringify(e)), 'err'); }
  }
  async function unsubscribe(id) {
    try {
      await client.call('session.unsubscribe', { instanceId: id });
      subscribed.delete(id);
      refresh();
    } catch (e) { toast('unsubscribe 失败: ' + (e.message || JSON.stringify(e)), 'err'); }
  }
  async function acquireLock(id) {
    try {
      const r = await client.call('lock.acquire', { instanceId: id });
      locked.add(id);
      toast('已获取锁，过期 ' + fmtTime(r.expiresAt), 'ok');
      refresh();
    } catch (e) { toast('acquire 失败: ' + (e.message || JSON.stringify(e)), 'err'); }
  }
  async function releaseLock(id) {
    try {
      await client.call('lock.release', { instanceId: id });
      locked.delete(id);
      refresh();
    } catch (e) { toast('release 失败: ' + (e.message || JSON.stringify(e)), 'err'); }
  }
  function promptSend(id) {
    const ta = el('textarea', { rows: 5, style: { width: '100%' } });
    const body = el('div', {});
    body.appendChild(el('p', { class: 'muted' }, '需要先持有锁。发送后通过 session.subscribe 看回复。'));
    body.appendChild(ta);
    body.appendChild(el('button', {
      class: 'primary',
      style: { marginTop: '8px' },
      onclick: async () => {
        const content = ta.value;
        if (!content.trim()) return;
        try {
          await client.call('session.send', { instanceId: id, content });
          toast('已发送', 'ok');
          closeModal();
        } catch (e) { toast('send 失败: ' + (e.message || JSON.stringify(e)), 'err'); }
      },
    }, '发送'));
    showModal('发送消息 - ' + id.slice(0, 8) + '…', body);
    setTimeout(() => ta.focus(), 0);
  }
  async function kill(id) {
    if (!confirm('确认 kill 实例 ' + id.slice(0, 8) + '…？')) return;
    try {
      await client.call('session.kill', { instanceId: id });
      toast('已 kill', 'ok');
      refresh();
    } catch (e) { toast('kill 失败: ' + (e.message || JSON.stringify(e)), 'err'); }
  }
  async function snapshotMetric(id) {
    try {
      const snap = await client.call('metric.snapshot', { instanceId: id });
      const { fmtJson } = await import('./ui.js');
      showModal('Metric - ' + id.slice(0, 8) + '…', el('pre', { class: 'json-block' }, fmtJson(snap)));
    } catch (e) { toast('snapshot 失败: ' + (e.message || JSON.stringify(e)), 'err'); }
  }

  function handleStream(method, params) {
    if (!params || !params.instanceId) return;
    const id = params.instanceId;
    if (!streamBuffers.has(id)) return;
    const line = method === 'stream.complete'
      ? `\n[complete code=${params.code ?? '?'}]\n`
      : formatDelta(params.delta) + '\n';
    streamBuffers.set(id, streamBuffers.get(id) + line);
    const out = $('stream-' + id);
    if (out) {
      out.textContent = streamBuffers.get(id);
      out.scrollTop = out.scrollHeight;
    }
  }

  function prefillResume(session) {
    $('create-cwd').value = session.cwd ?? '';
    $('create-resume').value = session.sessionId;
    $('create-cwd').focus();
  }

  return { refresh, handleStream, prefillResume };
}

function formatDelta(delta) {
  if (delta == null) return '';
  if (typeof delta === 'string') return delta;
  if (delta.type === 'assistant' && delta.message?.content) {
    return delta.message.content
      .map((c) => c.text || (c.type === 'tool_use' ? `[tool_use ${c.name}]` : ''))
      .join('');
  }
  if (delta.type === 'user' && delta.message?.content) {
    return '[user] ' + (typeof delta.message.content === 'string'
      ? delta.message.content
      : JSON.stringify(delta.message.content));
  }
  return JSON.stringify(delta);
}
