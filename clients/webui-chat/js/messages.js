import { renderMarkdown, enhanceCodeBlocks } from './renderer.js';

// Whether new tool / thinking <details> should open by default. Driven by the
// "工具 / 思考详情" radio in the settings modal; persisted in localStorage as
// 'collapsed' (default — user clicks summary to expand) or 'expanded'
// (everything pre-opened, user clicks to collapse). Read at each creation
// site so swapping the setting affects the next-rendered turns immediately
// without needing the messageView instance.
export function detailDefaultOpen() {
  return localStorage.getItem('cc-detail-default') === 'expanded';
}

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

  // Surgical clear for mid-stream reconnect: remove only the still-streaming
  // blocks (their content is partial and the new subscriber won't get the
  // missed message_stop) while keeping every completed message + scroll
  // position. After this, applyTranscriptDiff will append whatever the cli
  // has flushed to jsonl as a clean replacement for the dropped partials.
  dropStreamingBlocks() {
    for (const blk of this.streamBlocks.values()) {
      if (blk?.el?.isConnected) blk.el.remove();
    }
    this.streamBlocks.clear();
  }

  showEmpty(text) {
    this.clear();
    const hint = document.createElement('div');
    hint.className = 'empty-hint';
    hint.textContent = text;
    this.root.appendChild(hint);
  }

  appendUser(content) {
    this.removeEmptyHint();
    const div = document.createElement('div');
    div.className = 'msg user';
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          const stripped = stripConciergeContext(block.text);
          if (!stripped) continue;
          const t = document.createElement('div');
          t.textContent = stripped;
          div.appendChild(t);
        } else if (block.type === 'image' && block.source?.type === 'base64') {
          const img = document.createElement('img');
          img.className = 'user-image';
          img.src = `data:${block.source.media_type};base64,${block.source.data}`;
          img.alt = '';
          div.appendChild(img);
        }
      }
    } else {
      const stripped = stripConciergeContext(content ?? '');
      div.textContent = stripped;
    }
    // If everything got stripped (e.g. the very first concierge bootstrap
    // turn that's just persona + brief with no real user question), don't
    // append an empty bubble.
    if (!div.hasChildNodes() && !div.textContent) return;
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
      details.open = detailDefaultOpen();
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
      details.open = detailDefaultOpen();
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
      // Honor the user's "工具 / 思考详情" setting: collapsed by default,
      // pre-opened when the user picked 默认展开.
      blk.el.open = detailDefaultOpen();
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

  // Append a single ChatMessage from project.transcript_structured. Used by
  // the live-update path so we don't repaint the whole transcript when a new
  // jsonl line lands.
  appendStructuredMessage(m) {
    if (!m) return;
    if (m.role === 'user' && m.type === 'text') {
      // If transcript-parser kept image blocks alongside text, reconstruct
      // the content-block array so appendUser renders both.
      if (Array.isArray(m.images) && m.images.length > 0) {
        const blocks = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const img of m.images) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: img.mediaType, data: img.data },
          });
        }
        this.appendUser(blocks);
      } else {
        this.appendUser(m.content);
      }
    } else if (m.role === 'assistant' && m.type === 'text') {
      this.renderText(m.content);
    } else if (m.type === 'thinking') {
      this.renderThinking(m.content);
    } else if (m.type === 'tool_use') {
      this.renderToolUse({
        name: m.toolName || '?',
        input: m.toolInput || {},
        result: m.toolResultContent,
      });
    }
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
          result: m.toolResultContent,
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
    details.open = detailDefaultOpen();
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
    details.open = detailDefaultOpen();
    const summary = document.createElement('summary');
    summary.innerHTML = `<span class="tool-name">${escapeHtml(block.name || '?')}</span>`;
    const inputPre = document.createElement('pre');
    inputPre.className = 'tool-input';
    const inputCode = document.createElement('code');
    inputCode.className = 'language-json';
    inputCode.textContent = JSON.stringify(block.input || {}, null, 2);
    inputPre.appendChild(inputCode);
    details.appendChild(summary);
    details.appendChild(inputPre);
    if (typeof block.result === 'string' && block.result.length > 0) {
      details.appendChild(buildToolResultEl(block.result));
    }
    this.root.appendChild(details);
    enhanceCodeBlocks(details);
  }

  // Toggle every existing tool / thinking <details> to match the current
  // localStorage setting. Called from main.js when the user flips the radio
  // in the settings modal so the change is visible immediately on the
  // already-rendered transcript, not just on future blocks.
  applyDetailDefaultToAll() {
    const open = detailDefaultOpen();
    for (const el of this.root.querySelectorAll('details.msg.tool, details.msg.thinking')) {
      el.open = open;
    }
  }

  // Backfill tool results from jsonl after turn-end. The streaming side never
  // sends the user message that carries tool_result blocks (chat.js drops user
  // messages because they're echoes), so we splice them in from the parsed
  // transcript. Maps in DOM order: i-th tool details ↔ i-th tool_use entry.
  backfillToolResults(toolResults) {
    if (!Array.isArray(toolResults) || toolResults.length === 0) return;
    const nodes = this.root.querySelectorAll('details.msg.tool');
    nodes.forEach((details, i) => {
      const text = toolResults[i];
      if (typeof text !== 'string' || text.length === 0) return;
      if (details.querySelector('.tool-result')) return;
      details.appendChild(buildToolResultEl(text));
      enhanceCodeBlocks(details);
    });
  }

  // Fill empty .thinking-body nodes with plaintext from jsonl. Called after
  // turn-end because stream-json delivers thinking blocks encrypted (signature
  // only); the on-disk jsonl is the only source of plaintext. DOM order matches
  // jsonl write order — both are chronological — so we walk index by index.
  backfillThinking(thinkingTexts) {
    if (!Array.isArray(thinkingTexts) || thinkingTexts.length === 0) return;
    const nodes = this.root.querySelectorAll('details.msg.thinking');
    nodes.forEach((details, i) => {
      const body = details.querySelector('.thinking-body');
      if (!body) return;
      if (body.textContent.trim().length > 0) return;
      if (i < thinkingTexts.length) {
        body.textContent = thinkingTexts[i];
      }
    });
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

function buildToolResultEl(text) {
  const wrap = document.createElement('div');
  wrap.className = 'tool-result';
  const label = document.createElement('div');
  label.className = 'tool-result-label';
  label.textContent = '返回';
  const pre = document.createElement('pre');
  pre.className = 'tool-result-body';
  pre.textContent = text;
  wrap.appendChild(label);
  wrap.appendChild(pre);
  return wrap;
}

// Strip the <cc-concierge>...</cc-concierge> bootstrap block injected by
// main.js when the empty-state quick-ask creates the first session. The
// cli still receives the full block so the model has situational context;
// here we hide it from the chat history so the user never sees the long
// persona + sessions snapshot they didn't type.
function stripConciergeContext(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/<cc-concierge>[\s\S]*?<\/cc-concierge>\s*/g, '').trimStart();
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
