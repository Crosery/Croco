import { renderMarkdown, enhanceCodeBlocks } from './renderer.js';

export class MessageView {
  constructor(rootEl) {
    this.root = rootEl;
    this.streamBlocks = new Map(); // index -> { type, el, bodyEl, buffer }
    this.clear();
  }

  clear() {
    this.root.innerHTML = '';
    this.streamBlocks.clear();
  }

  showEmpty(text) {
    this.clear();
    const hint = document.createElement('div');
    hint.className = 'empty-hint';
    hint.textContent = text;
    this.root.appendChild(hint);
  }

  appendUser(text) {
    this.removeEmptyHint();
    const div = document.createElement('div');
    div.className = 'msg user';
    div.textContent = text;
    this.root.appendChild(div);
    this.scrollBottom();
  }

  appendError(text) {
    this.removeEmptyHint();
    const div = document.createElement('div');
    div.className = 'msg system-error';
    div.textContent = text;
    this.root.appendChild(div);
    this.scrollBottom();
  }

  appendNotice(text) {
    this.removeEmptyHint();
    const div = document.createElement('div');
    div.className = 'msg system-notice';
    div.textContent = text;
    this.root.appendChild(div);
    this.scrollBottom();
  }

  // Turn-level status pill. Lifecycle:
  //   beginTurnStatus('等待响应')   -> shown right after user msg
  //   updateTurnStatus('思考中')    -> swap label as stream_event progresses
  //   endTurnStatus(resultMsg)      -> swap pill for the final meta line
  //                                    (or just remove if resultMsg is null)
  beginTurnStatus(label) {
    this.endTurnStatus(null); // clean any orphan
    this.removeEmptyHint();
    const pill = document.createElement('div');
    pill.className = 'msg status-pill';
    const dots = document.createElement('span');
    dots.className = 'status-dots';
    const txt = document.createElement('span');
    txt.className = 'status-text';
    txt.textContent = label;
    const elapsed = document.createElement('span');
    elapsed.className = 'status-elapsed';
    pill.appendChild(dots);
    pill.appendChild(txt);
    pill.appendChild(elapsed);
    this.root.appendChild(pill);
    this.statusPill = pill;
    this.statusStartedAt = Date.now();
    this.statusTimer = setInterval(() => {
      if (!this.statusPill) return;
      const s = ((Date.now() - this.statusStartedAt) / 1000).toFixed(1);
      elapsed.textContent = s + 's';
    }, 200);
    this.scrollBottom();
  }

  updateTurnStatus(label) {
    if (!this.statusPill) return;
    const txt = this.statusPill.querySelector('.status-text');
    if (txt) txt.textContent = label;
  }

  endTurnStatus(resultMsg) {
    if (this.statusTimer) { clearInterval(this.statusTimer); this.statusTimer = null; }
    if (this.statusPill) { this.statusPill.remove(); this.statusPill = null; }
    if (resultMsg) this.appendTurnResult(resultMsg);
  }

  // Token-level streaming: handle one stream_event from --include-partial-messages.
  // Event shapes (verified):
  //   message_start        : {type:'message_start', message:{...}}
  //   content_block_start  : {type:'content_block_start', index, content_block:{type:'text'|'thinking'|'tool_use', ...}}
  //   content_block_delta  : {type:'content_block_delta', index, delta:{type:'text_delta'|'thinking_delta'|'input_json_delta', text?, thinking?, partial_json?}}
  //   content_block_stop   : {type:'content_block_stop', index}
  //   message_delta        : metadata only
  //   message_stop         : end of one assistant turn
  handleStreamEvent(ev) {
    if (!ev) return;
    if (ev.type === 'message_start') {
      this.streamBlocks.clear();
    } else if (ev.type === 'content_block_start') {
      this.openBlock(ev.index, ev.content_block);
    } else if (ev.type === 'content_block_delta') {
      this.appendBlock(ev.index, ev.delta);
    } else if (ev.type === 'content_block_stop') {
      this.closeBlock(ev.index);
    } else if (ev.type === 'message_stop') {
      this.streamBlocks.clear();
    }
  }

  openBlock(index, contentBlock) {
    this.removeEmptyHint();
    const t = contentBlock?.type || 'text';
    if (t === 'text') {
      const el = document.createElement('div');
      el.className = 'msg asst markdown streaming';
      this.root.appendChild(el);
      this.streamBlocks.set(index, { type: 'text', el, bodyEl: el, buffer: '' });
    } else if (t === 'thinking') {
      const details = document.createElement('details');
      details.className = 'msg thinking streaming';
      details.open = true;
      const summary = document.createElement('summary');
      summary.textContent = '思考中';
      const body = document.createElement('div');
      body.className = 'thinking-body';
      details.appendChild(summary);
      details.appendChild(body);
      this.root.appendChild(details);
      this.streamBlocks.set(index, { type: 'thinking', el: details, bodyEl: body, buffer: '', summary });
    } else if (t === 'tool_use') {
      const details = document.createElement('details');
      details.className = 'msg tool streaming';
      const summary = document.createElement('summary');
      summary.innerHTML = `<span class="tool-name">${escapeHtml(contentBlock.name || '?')}</span>`;
      const pre = document.createElement('pre');
      pre.className = 'tool-input';
      const code = document.createElement('code');
      code.className = 'language-json';
      code.textContent = '';
      pre.appendChild(code);
      details.appendChild(summary);
      details.appendChild(pre);
      this.root.appendChild(details);
      this.streamBlocks.set(index, { type: 'tool_use', el: details, bodyEl: code, buffer: '', name: contentBlock.name });
    }
    this.scrollBottom();
  }

  appendBlock(index, delta) {
    const blk = this.streamBlocks.get(index);
    if (!blk) return;
    let chunk = '';
    if (delta?.text) chunk = delta.text;
    else if (delta?.thinking) chunk = delta.thinking;
    else if (delta?.partial_json) chunk = delta.partial_json;
    if (!chunk) return;
    blk.buffer += chunk;
    if (blk.type === 'text') {
      // streaming markdown: re-render the whole buffer at most once per frame.
      // marked tolerates incomplete fenced code (treats trailing ``` as
      // unclosed and leaves it inline) so this is safe for partial input.
      if (!blk.pendingRender) {
        blk.pendingRender = true;
        requestAnimationFrame(() => {
          blk.pendingRender = false;
          if (!blk.bodyEl.isConnected) return;
          blk.bodyEl.innerHTML = renderMarkdown(blk.buffer);
          enhanceCodeBlocks(blk.bodyEl);
        });
      }
    } else {
      blk.bodyEl.textContent = blk.buffer;
    }
    this.scrollBottom();
  }

  closeBlock(index) {
    const blk = this.streamBlocks.get(index);
    if (!blk) return;
    blk.el.classList.remove('streaming');
    if (blk.type === 'text') {
      blk.el.innerHTML = renderMarkdown(blk.buffer);
      enhanceCodeBlocks(blk.el);
    } else if (blk.type === 'thinking') {
      blk.summary.textContent = '思考过程';
      // keep open so users can read the full reasoning trace; matches
      // tokenicode where thinking content stays visible after the turn.
      blk.el.open = true;
    } else if (blk.type === 'tool_use') {
      // pretty-print the now-complete JSON
      try {
        const parsed = JSON.parse(blk.buffer || '{}');
        blk.bodyEl.textContent = JSON.stringify(parsed, null, 2);
      } catch { /* keep raw partial_json */ }
      enhanceCodeBlocks(blk.el);
    }
    this.streamBlocks.delete(index);
    this.scrollBottom();
  }

  appendAssistant(sdkMessage) {
    this.removeEmptyHint();
    const blocks = sdkMessage?.message?.content || [];
    for (const b of blocks) {
      if (b.type === 'text') this.renderText(b.text || '');
      else if (b.type === 'thinking') this.renderThinking(b.thinking || '');
      else if (b.type === 'tool_use') this.renderToolUse(b);
    }
    this.scrollBottom();
  }

  // Render historical ChatMessage[] from project.transcript_structured (read-only)
  // Suppress per-msg fade-in animation while loading existing history — otherwise
  // a long transcript visibly waterfalls in. animation re-enables for new
  // streaming msgs after the next animation frame.
  renderTranscript(messages) {
    this.clear();
    if (!messages || messages.length === 0) {
      this.showEmpty('此会话无消息');
      return;
    }
    this.root.classList.add('static-load');
    for (const m of messages) {
      if (m.role === 'user' && m.type === 'text') {
        this.appendUser(m.content);
      } else if (m.role === 'assistant' && m.type === 'text') {
        this.renderText(m.content);
      } else if (m.type === 'thinking') {
        this.renderThinking(m.content);
      } else if (m.type === 'tool_use') {
        this.renderToolUse({
          name: m.toolName || '?',
          input: m.toolInput || {},
        });
      }
    }
    // jump to bottom without smooth scroll, then re-enable animations
    requestAnimationFrame(() => {
      this.root.scrollTop = this.root.scrollHeight;
      requestAnimationFrame(() => this.root.classList.remove('static-load'));
    });
  }

  appendTurnResult(resultMsg) {
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const dur = (resultMsg.duration_ms / 1000).toFixed(1);
    const cost = resultMsg.total_cost_usd?.toFixed(4) ?? '?';
    const tok = resultMsg.usage?.output_tokens ?? '?';
    meta.style.alignSelf = 'flex-start';
    meta.textContent = `${dur}s · ${tok} tok · $${cost}`;
    this.root.appendChild(meta);
    this.scrollBottom();
  }

  renderText(text) {
    const div = document.createElement('div');
    div.className = 'msg asst markdown';
    div.innerHTML = renderMarkdown(text);
    enhanceCodeBlocks(div);
    this.root.appendChild(div);
  }

  renderThinking(text) {
    const details = document.createElement('details');
    details.className = 'msg thinking';
    details.open = true; // tokenicode-style: thinking visible by default
    const summary = document.createElement('summary');
    summary.textContent = '思考过程';
    const body = document.createElement('div');
    body.className = 'thinking-body';
    body.textContent = text;
    details.appendChild(summary);
    details.appendChild(body);
    this.root.appendChild(details);
  }

  renderToolUse(block) {
    const details = document.createElement('details');
    details.className = 'msg tool';
    const summary = document.createElement('summary');
    summary.innerHTML = `<span class="tool-name">${escapeHtml(block.name || '?')}</span>`;
    const body = document.createElement('pre');
    body.className = 'tool-input';
    const code = document.createElement('code');
    code.className = 'language-json';
    code.textContent = JSON.stringify(block.input || {}, null, 2);
    body.appendChild(code);
    details.appendChild(summary);
    details.appendChild(body);
    this.root.appendChild(details);
    enhanceCodeBlocks(details);
  }

  removeEmptyHint() {
    const h = this.root.querySelector('.empty-hint');
    if (h) h.remove();
  }

  scrollBottom() {
    requestAnimationFrame(() => {
      this.root.scrollTop = this.root.scrollHeight;
    });
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
