// 会话历史 tab。扁平展示所有 project 的所有 session，左 list 右 detail。
// initHistory(client, { onResume }) → { refresh, refreshIfActive }

import { $, el, fmtRelative, fmtTime, toast } from './ui.js';
import { renderMessages } from './transcript.js';

export function initHistory(client, { onResume } = {}) {
  let allSessions = [];
  let selectedSessionId = null;

  $('history-reload').onclick = () => loadAll();
  $('history-search').oninput = (e) => applyFilter(e.target.value);

  async function loadAll() {
    try {
      allSessions = await client.call('project.sessions_all');
      applyFilter($('history-search').value);
      $('history-count').textContent = `共 ${allSessions.length} 条`;
    } catch (e) {
      toast('session 列表加载失败: ' + (e.message || JSON.stringify(e)), 'err');
    }
  }

  function applyFilter(query) {
    const q = (query || '').trim().toLowerCase();
    const list = $('history-list');
    list.innerHTML = '';
    const filtered = q
      ? allSessions.filter((s) =>
          (s.cwd && s.cwd.toLowerCase().includes(q)) ||
          (s.firstUserPreview && s.firstUserPreview.toLowerCase().includes(q)) ||
          s.sessionId.toLowerCase().includes(q)
        )
      : allSessions;

    for (const s of filtered) {
      const isActive = s.sessionId === selectedSessionId;
      list.appendChild(el('div', {
        class: 'history-item' + (isActive ? ' active' : ''),
        onclick: () => selectSession(s),
      },
        el('div', { class: 'history-cwd', title: s.cwd },
          s.cwd,
          s.cwdIsLossy ? el('span', { class: 'pill lossy', title: 'cwd 来自目录解码，可能不准' }, ' lossy') : null
        ),
        el('div', { class: 'history-preview' }, s.firstUserPreview ?? el('span', { class: 'muted' }, '（无预览）')),
        el('div', { class: 'history-meta' },
          el('span', { class: 'muted' }, `${s.messageCount} 条`),
          el('span', { class: 'muted' }, ' · '),
          el('span', { class: 'muted', title: fmtTime(s.mtime) }, fmtRelative(s.mtime)),
        )
      ));
    }
    if (!filtered.length) {
      list.appendChild(el('div', { class: 'muted', style: { padding: '12px' } }, q ? '无匹配' : '（无会话）'));
    }
  }

  function selectSession(session) {
    selectedSessionId = session.sessionId;
    applyFilter($('history-search').value);
    loadDetail(session);
  }

  async function loadDetail(session) {
    const detail = $('history-detail');
    detail.innerHTML = '';
    detail.appendChild(el('div', { class: 'muted', style: { padding: '14px' } }, '加载中...'));

    try {
      const messages = await client.call('project.transcript_structured', { sessionId: session.sessionId });
      detail.innerHTML = '';
      detail.appendChild(el('div', { class: 'history-detail-header' },
        el('div', { class: 'mono', style: { fontSize: '12px' } }, session.cwd ?? '(unknown cwd)'),
        el('div', { class: 'muted', style: { fontSize: '11px' } },
          `${session.messageCount} 条消息 · ${fmtTime(session.mtime)} · `,
          el('span', { class: 'mono' }, session.sessionId.slice(0, 8) + '…')
        ),
        el('div', { class: 'detail-actions' },
          el('button', { class: 'small', onclick: () => copyToClipboard(session.sessionId) }, '复制 sessionId'),
          el('button', { class: 'primary small', onclick: () => onResume?.(session) }, '继续此会话'),
        )
      ));
      const list = el('div', { class: 'msg-list' });
      detail.appendChild(list);
      renderMessages(messages, list);
    } catch (e) {
      detail.innerHTML = '';
      detail.appendChild(el('div', { class: 'muted', style: { padding: '14px' } },
        '加载失败: ' + (e.message || JSON.stringify(e))
      ));
    }
  }

  return { refresh: loadAll };
}

function copyToClipboard(text) {
  if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(() => toast('已复制', 'ok'));
  } else {
    toast('浏览器不支持 clipboard', 'err');
  }
}
