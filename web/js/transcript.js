// Render structured ChatMessage[] into bubbles. Self-contained: callers pass
// a container; we replace its contents.

import { el, fmtJson } from './ui.js';

export function renderMessages(messages, container) {
  container.innerHTML = '';
  if (!messages.length) {
    container.appendChild(el('div', { class: 'muted' }, '（无消息）'));
    return;
  }
  for (const m of messages) {
    container.appendChild(renderOne(m));
  }
}

function renderOne(m) {
  if (m.role === 'user') return userBubble(m);
  if (m.type === 'tool_use') return toolBubble(m);
  if (m.type === 'thinking') return thinkingBubble(m);
  return assistantBubble(m);
}

function userBubble(m) {
  return el('div', { class: 'msg msg-user' },
    el('div', { class: 'msg-role' }, '你'),
    el('div', { class: 'msg-content' }, m.content)
  );
}

function assistantBubble(m) {
  return el('div', { class: 'msg msg-assistant' },
    el('div', { class: 'msg-role' }, 'Claude'),
    el('div', { class: 'msg-content' }, m.content)
  );
}

function thinkingBubble(m) {
  return el('details', { class: 'msg msg-thinking' },
    el('summary', {}, '思考过程'),
    el('div', { class: 'msg-content' }, m.content)
  );
}

function toolBubble(m) {
  const inputStr = m.toolInput !== undefined ? fmtJson(m.toolInput) : '';
  const result = m.toolResultContent ?? '';
  const completed = m.toolCompleted;
  return el('details', { class: 'msg msg-tool' },
    el('summary', {},
      el('span', { class: 'tool-name' }, m.toolName ?? 'tool'),
      el('span', { class: completed ? 'tool-status ok' : 'tool-status pending' },
        completed ? '✓ 完成' : '… 进行中'
      )
    ),
    el('div', { class: 'tool-input-label' }, '输入'),
    el('pre', { class: 'tool-input' }, inputStr),
    result
      ? [el('div', { class: 'tool-result-label' }, '结果'),
         el('pre', { class: 'tool-result' }, result)]
      : null
  );
}
