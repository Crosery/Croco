// ChatSession ties one CC instance to UI:
//   create -> acquire lock + heartbeat -> subscribe -> send -> render stream
// Caller wires up the active instance and provides MessageView / composer dom.

const HEARTBEAT_MS = 15000; // < ttl_seconds (30) * 1000

// Default Anthropic-line context windows. Identifiers like
// 'claude-opus-4-7[1m]' use the 1M variant; everything else gets 200k.
function modelMaxContext(model) {
  if (!model) return 200_000;
  if (model.includes('[1m]') || model.includes('-1m')) return 1_000_000;
  return 200_000;
}

function fmtTok(n) {
  if (n >= 1000) return (n / 1000).toFixed(n >= 10_000 ? 0 : 1) + 'k';
  return String(n);
}

export class ChatSession {
  constructor({ client, view, composer, headTitle, headMeta, headCtx }) {
    this.client = client;
    this.view = view;
    this.composer = composer;
    this.headTitle = headTitle;
    this.headMeta = headMeta;
    this.headCtx = headCtx || null;
    this.instance = null;
    this.hbTimer = null;
    this.busy = false;
    this.lockLost = false; // dedup the heartbeat-failed error
    // populated by the first system:init we see — { slash_commands, skills, tools }
    this.systemInfo = null;
    this.onSystemInfo = null; // optional callback when systemInfo first arrives
    this.onAttach = null;     // optional callback after a successful attach
    // 内存 transcript cache, sessionId -> messages. attach 时如果命中 cache 立即渲染,
    // 同时后台 fire transcript_structured RPC 走 diff 把新内容 append. 切回看过的
    // 会话不再有 RTT 白屏. detach 时把当前 lastMessages 存进 cache, 是 attach 已经
    // 渲染过的最新版本.
    this.transcriptCache = new Map();

    client.onNotification((method, params) => {
      // transcript.changed is keyed by sessionId, not instanceId — fired by
      // the jsonl watcher for any claude process writing to ~/.claude/projects
      // (including processes cc-server didn't spawn, like the user's terminal
      // claude). routed before the instanceId guard below.
      if (method === 'transcript.changed') { this.onTranscriptChanged(params); return; }
      if (!this.instance || params?.instanceId !== this.instance.id) return;
      if (method === 'stream.delta') this.onDelta(params);
      else if (method === 'stream.complete') this.onComplete(params);
      else if (method === 'session.lifecycle') this.onLifecycle(params);
    });
  }

  // jsonl on disk for the attached session has new content. reload transcript
  // unless we're mid-turn (own stream is rendering token-by-token; reloading
  // would clobber the partial DOM and make it flicker).
  onTranscriptChanged(params) {
    if (!this.instance?.sessionId) return;
    if (params?.sessionId !== this.instance.sessionId) return;
    if (this.busy) return;
    this.reloadTranscript();
  }

  // 50ms throttle so a burst of jsonl writes coalesces into one fetch.
  // diff-against-cache instead of repaint-all so DOM stays stable and the
  // user's scroll position + any expanded thinking/tool blocks survive.
  async reloadTranscript() {
    if (this.reloadPending) return;
    this.reloadPending = true;
    setTimeout(() => this.applyTranscriptDiff(), 50);
  }

  async applyTranscriptDiff() {
    this.reloadPending = false;
    if (!this.instance?.sessionId) return;
    let messages;
    try {
      messages = await this.client.call('project.transcript_structured', {
        sessionId: this.instance.sessionId,
      });
    } catch { return; }
    if (!Array.isArray(messages)) return;

    const prev = this.lastMessages || [];
    const root = this.view.root;
    const wasNearBottom = root.scrollHeight - root.scrollTop - root.clientHeight < 80;

    // pure-extension fast path: prev is a strict prefix of new (id-by-id).
    // append only the tail. this is the dominant case for live updates
    // (one new user/assistant message landing, sometimes a tool result).
    let isExtension = messages.length >= prev.length;
    if (isExtension) {
      for (let i = 0; i < prev.length; i++) {
        if (prev[i].id !== messages[i]?.id) { isExtension = false; break; }
      }
    }

    if (isExtension && messages.length === prev.length) {
      // length identical, ids identical — only mutation is in-place tool
      // result attachment to existing tool_use entries. update those bodies
      // without touching surrounding DOM. matches by tool details index.
      const toolResults = messages
        .filter((m) => m.type === 'tool_use')
        .map((m) => m.toolResultContent || '');
      this.view.backfillToolResults(toolResults);
    } else if (isExtension) {
      this.view.removeEmptyHint();
      for (let i = prev.length; i < messages.length; i++) {
        this.view.appendStructuredMessage(messages[i]);
      }
      // tool_results from prior messages may have been late-attached too
      const toolResults = messages
        .filter((m) => m.type === 'tool_use')
        .map((m) => m.toolResultContent || '');
      this.view.backfillToolResults(toolResults);
    } else {
      // prefix mismatch — fallback to full repaint (rare: deleted message
      // / sidebar swap / different session). preserves correctness.
      this.view.renderTranscript(messages);
    }

    this.lastMessages = messages;

    if (wasNearBottom) {
      requestAnimationFrame(() => { root.scrollTop = root.scrollHeight; });
    }
  }

  // cacheKeySessionId: caller 已经知道真实 sessionId 时传进来 (典型: 切历史会话,
  // entry.sessionId 是 jsonl 上读出的真值). attach 这边 instance.sessionId 还是
  // placeholder 等 cli system:init, 但 cache 用 caller hint 直接 hit, 跳过 view.clear
  // 让用户立即看到内容. cli resume 在背景跑, 几秒后 sessionId update + RPC 完成.
  async attach(instance, cacheKeySessionId = null) {
    await this.detach();

    // 只有 sessionId 还是 placeholder (=== id, cli system:init 未发) 时才 await
    // session.list refresh; 其他情况 caller 一般已经从 list 拿过了, 直接 trust
    // instance 字段并行启动其他 RPC, 减一个 RTT.
    const needsRefresh = instance.sessionId === instance.id;
    if (needsRefresh) {
      try {
        const list = await this.client.call('session.list', { includeAll: true });
        const fresh = list.find((i) => i.id === instance.id);
        if (fresh) instance = fresh;
      } catch { /* fall back to caller-provided instance */ }
    }

    this.instance = instance;
    this.systemInfo = null;
    this.busy = false;
    this.lockLost = false;
    this.applyHeader(instance);

    // cache hit 立即渲染 (无 RTT), miss 显示 "载入中..." 等 transcript RPC.
    // hint 优先, 其次 instance.sessionId (refresh 后可能仍是 placeholder).
    const cacheKey = cacheKeySessionId || instance.sessionId;
    const cached = this.transcriptCache.get(cacheKey);
    let hadCachedRender = false;
    if (cached && cached.length > 0) {
      this.view.renderTranscript(cached);
      this.lastMessages = cached;
      const firstUser = cached.find((x) => x.role === 'user' && x.type === 'text');
      if (firstUser?.content) this.headTitle.textContent = firstUser.content.slice(0, 60).trim();
      hadCachedRender = true;
    } else {
      this.view.clear();
      this.lastMessages = [];
      this.view.showEmpty('载入中...');
    }

    // 全部并行 fire — 互不依赖. lock 失败决定是否 enableComposer; 其他 fire-and-forget.
    // transcript 优先用 cacheKey (真实 sessionId) 而非 instance.sessionId (可能 placeholder),
    // 否则 RPC 拿 placeholder 会读不到 jsonl.
    const transcriptSid = cacheKey;
    const transcriptP = this.client.call('project.transcript_structured', { sessionId: transcriptSid })
      .catch(() => null);
    const lockP = this.client.call('lock.acquire', { instanceId: instance.id })
      .then(() => { this.startHeartbeat(); return true; })
      .catch((e) => {
        console.warn('lock acquire failed (silent):', e?.message || e);
        return false;
      });
    const subscribeP = this.client.call('session.subscribe', { instanceId: instance.id, kind: 'both' })
      .catch((e) => console.warn('subscribe failed:', e?.message || e));
    const systemInfoP = this.client.call('session.system_info', { instanceId: instance.id })
      .catch(() => null);
    this.pullLastUsage();

    const messages = await transcriptP;
    if (messages && messages.length > 0) {
      // diff vs 已经渲染的 cache: 严格前缀就 append 尾部, 否则全量重渲. 全新会话
      // (cache miss) 直接 renderTranscript 替掉 "载入中" empty hint.
      if (hadCachedRender && messages.length >= cached.length && this.isPrefix(cached, messages)) {
        if (messages.length > cached.length) {
          for (let i = cached.length; i < messages.length; i++) {
            this.view.appendStructuredMessage(messages[i]);
          }
        }
        // 工具结果可能 backfill 到旧 entries, 按位补
        const toolResults = messages
          .filter((m) => m.type === 'tool_use')
          .map((m) => m.toolResultContent || '');
        this.view.backfillToolResults(toolResults);
      } else {
        this.view.renderTranscript(messages);
        const firstUser = messages.find((x) => x.role === 'user' && x.type === 'text');
        if (firstUser?.content) this.headTitle.textContent = firstUser.content.slice(0, 60).trim();
      }
      this.lastMessages = messages;
      this.transcriptCache.set(cacheKey, messages);
    } else if (!hadCachedRender) {
      this.view.showEmpty('已连接，开始对话');
    }

    await subscribeP;
    const info = await systemInfoP;
    if (info && !this.systemInfo) {
      this.systemInfo = {
        commands: info.commands || [],
        skills: info.skills || [],
        slash_commands: info.raw?.slash_commands || [],
        tools: info.raw?.tools || [],
        mcp_servers: info.raw?.mcp_servers || [],
      };
      if (this.onSystemInfo) this.onSystemInfo(this.systemInfo);
    }

    const lockOk = await lockP;
    if (lockOk) this.enableComposer();
    if (this.onAttach) this.onAttach(instance);
  }

  applyHeader(instance) {
    const cwdLast = (instance.cwd.split('/').pop()) || instance.cwd;
    const shortModel = instance.model.replace('claude-', '').replace(/-202\d+/, '');
    this.headTitle.textContent = cwdLast;
    this.headMeta.textContent = `${cwdLast}  ·  ${shortModel}  ·  ${instance.id.slice(0, 8)}`;
    if (this.headCtx) this.headCtx.textContent = '';
    if (this.composer.modelSelect) {
      const sel = this.composer.modelSelect;
      const has = [...sel.options].some((o) => o.value === instance.model);
      if (has) sel.value = instance.model;
    }
  }

  isPrefix(a, b) {
    if (a.length > b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i].id !== b[i]?.id) return false;
    }
    return true;
  }

  async detach() {
    if (!this.instance) return;
    this.stopHeartbeat();
    // tear down any in-flight turn state so the next attach starts clean
    this.view.endTurnStatus(null);
    this.busy = false;
    // Snapshot 离开时最新的 transcript 进 cache, 切回时立刻渲染 (无 RTT 白屏).
    if (this.instance.sessionId && Array.isArray(this.lastMessages) && this.lastMessages.length > 0) {
      this.transcriptCache.set(this.instance.sessionId, this.lastMessages);
    }
    try { await this.client.call('session.unsubscribe', { instanceId: this.instance.id }); } catch {}
    try { await this.client.call('lock.release', { instanceId: this.instance.id }); } catch {}
    this.instance = null;
    this.disableComposer();
  }

  // Cheap re-attach for ws reconnect: rebuild server-side state (lock +
  // subscriber) without clearing the view. The DOM + scroll position stay
  // put; `applyTranscriptDiff` appends anything the jsonl gained while we
  // were offline. Falls back to a full attach if the instance no longer
  // exists server-side (lock acquire fails non-silently).
  async reattach() {
    if (!this.instance) return;
    // If the ws dropped while a turn was streaming (Android backgrounding
    // mid-output is the canonical trigger), the cli kept running and wrote
    // message_stop / result to jsonl while we were offline — so
    // stream.complete will never arrive on the new socket. Two things stay
    // broken if we don't reset here: (1) busy=true mutes onTranscriptChanged
    // forever (it skips when busy), so the live-update path is dead until
    // the user manually re-attaches; (2) the streaming DOM has a
    // half-rendered assistant block whose final content is now in jsonl,
    // but applyTranscriptDiff's id-prefix path would just append the tail
    // and leave a duplicated partial above it. So: clear in-flight turn
    // state, then if anything was streaming do a full repaint from jsonl
    // to drop the partial; otherwise the cheap diff is fine.
    const wasStreaming = this.busy || this.view.streamBlocks.size > 0;
    this.busy = false;
    this.view.endTurnStatus(null);

    let lockOk = false;
    try {
      await this.client.call('lock.acquire', { instanceId: this.instance.id });
      this.startHeartbeat();
      lockOk = true;
    } catch (e) {
      console.warn('reattach lock acquire failed:', e?.message || e);
    }
    try {
      await this.client.call('session.subscribe', { instanceId: this.instance.id, kind: 'both' });
    } catch (e) {
      console.warn('reattach subscribe failed:', e?.message || e);
    }
    this.pullLastUsage();
    if (wasStreaming) {
      // OLD behaviour was view.renderTranscript(messages) which calls
      // view.clear() first — wipes every prior message DOM, then redraws
      // from jsonl. But jsonl on the server is *behind* the live stream
      // (cli writes after content_block_stop), and the new ws subscriber
      // can't replay the stream events that landed before reconnect. So
      // the user saw "model 输出到一半全部被清掉" — assistant in flight
      // disappeared and didn't come back because (a) the stream events
      // were dropped on the old socket, (b) the half-rendered DOM got
      // wiped, (c) jsonl was missing the tail.
      // Fix: drop only the streaming blocks (their content is unreliable),
      // keep completed messages, then diff against jsonl which appends
      // whatever the cli managed to flush. The user sees the partial
      // assistant block disappear and reappear with whatever's on disk —
      // far less jarring than the whole conversation blinking out.
      this.view.dropStreamingBlocks();
    }
    await this.applyTranscriptDiff();
    try {
      const info = await this.client.call('session.system_info', { instanceId: this.instance.id });
      if (info) {
        this.systemInfo = {
          commands: info.commands || [],
          skills: info.skills || [],
          slash_commands: info.raw?.slash_commands || [],
          tools: info.raw?.tools || [],
          mcp_servers: info.raw?.mcp_servers || [],
        };
        if (this.onSystemInfo) this.onSystemInfo(this.systemInfo);
      }
    } catch { /* keep previous systemInfo */ }
    if (lockOk) this.enableComposer();
  }

  async sendMessage(text) {
    if (!this.instance || this.busy) return;
    this.busy = true;
    this.disableComposer('busy');
    this.view.appendUser(text);
    this.view.beginTurnStatus('等待响应');
    try {
      await this.client.call('session.send', { instanceId: this.instance.id, content: text });
    } catch (e) {
      // RPC 4030 = "must hold lock to send". Common races: (a) heartbeat
      // missed and TTL swept while idle, (b) cc-server restart cleared the
      // locks table, (c) another client took the lock. Try lock.acquire +
      // resend once before surfacing — if (a)/(b), acquire by same clientId
      // succeeds idempotently and the user never sees an error; if (c) the
      // acquire itself raises and we report the conflict.
      const looksLikeLock = e?.code === 4030 || /must hold lock|holds the lock/i.test(e?.message || '');
      if (looksLikeLock) {
        try {
          await this.client.call('lock.acquire', { instanceId: this.instance.id });
          this.lockLost = false;
          await this.client.call('session.send', { instanceId: this.instance.id, content: text });
          return;
        } catch (e2) {
          this.view.endTurnStatus(null);
          this.view.appendError('send failed: 锁被其他客户端持有，等对方放手或换会话');
          this.busy = false;
          this.enableComposer();
          return;
        }
      }
      this.view.endTurnStatus(null);
      this.view.appendError('send failed: ' + (e.message || JSON.stringify(e)));
      this.busy = false;
      this.enableComposer();
    }
  }

  onDelta(params) {
    const m = params.message;
    if (!m) return;
    if (m.type === 'user') return;
    if (m.type === 'system' && m.subtype === 'init') {
      // cli re-emits system:init every turn. We must NOT re-derive
      // commands/skills here from raw `slash_commands` minus `skills` —
      // claude reports loop / schedule / claude-api etc. under skills, but
      // those are SDK/plugin entries that belong in the 命令 picker, not
      // the 技能 picker. Only the server (skill-meta.ts:enrichSystemInit)
      // can do that split because it walks ~/.claude/skills/ on disk.
      // So: stash raw fields, then re-pull server-enriched info async.
      // Until the RPC lands, keep the previous (correctly enriched)
      // systemInfo so the picker doesn't flicker into a wrong state.
      const prev = this.systemInfo;
      this.systemInfo = {
        commands: prev?.commands || [],
        skills: prev?.skills || [],
        slash_commands: m.slash_commands || [],
        tools: m.tools || [],
        mcp_servers: m.mcp_servers || [],
      };
      if (this.instance) {
        this.client.call('session.system_info', { instanceId: this.instance.id })
          .then((info) => {
            if (!info) return;
            this.systemInfo = {
              commands: info.commands || [],
              skills: info.skills || [],
              slash_commands: info.raw?.slash_commands || m.slash_commands || [],
              tools: info.raw?.tools || m.tools || [],
              mcp_servers: info.raw?.mcp_servers || m.mcp_servers || [],
            };
            if (this.onSystemInfo) this.onSystemInfo(this.systemInfo);
          })
          .catch(() => { /* keep prev systemInfo on RPC failure */ });
      }
      if (this.onSystemInfo) this.onSystemInfo(this.systemInfo);
      return;
    }
    if (m.type === 'stream_event') {
      const ev = m.event;
      // status pill follows the lifecycle of one turn
      if (ev?.type === 'message_start') {
        this.view.updateTurnStatus('思考中');
        // ctx is locked in at message_start — update the pill immediately
        // instead of waiting for stream.complete
        if (ev.message?.usage) this.updateContext(ev.message.usage);
      }
      else if (ev?.type === 'content_block_start') {
        const t = ev.content_block?.type;
        if (t === 'thinking') this.view.updateTurnStatus('思考中');
        else if (t === 'text') this.view.updateTurnStatus('回答中');
        else if (t === 'tool_use') this.view.updateTurnStatus('调用工具 ' + (ev.content_block.name || '?'));
      }
      this.view.handleStreamEvent(ev);
      return;
    }
    if (m.type === 'assistant') return;
  }

  onComplete(params) {
    const m = params.message;
    this.view.endTurnStatus(m && m.type === 'result' ? m : null);
    if (m && m.type === 'result' && m.usage) this.updateContext(m.usage);
    this.busy = false;
    this.enableComposer();
    // claude's stream-json output ships thinking blocks encrypted (signature
    // only, no plaintext thinking_delta). the jsonl on disk has plaintext.
    // pull it after turn-end and fill the empty thinking-body DOM nodes.
    this.backfillThinkingFromTranscript();
  }

  async backfillThinkingFromTranscript() {
    if (!this.instance?.sessionId) return;
    try {
      const messages = await this.client.call('project.transcript_structured', {
        sessionId: this.instance.sessionId,
      });
      if (!Array.isArray(messages)) return;
      const thinkingTexts = messages
        .filter((m) => m.type === 'thinking')
        .map((m) => m.content || '');
      this.view.backfillThinking(thinkingTexts);
      // tool results live on the user-side message that streams between
      // assistant turns; chat.js ignores user messages so the streaming DOM
      // never gets them. parseTranscript pairs tool_use ↔ tool_result and
      // exposes them as toolResultContent on the tool_use entries.
      const toolResults = messages
        .filter((m) => m.type === 'tool_use')
        .map((m) => m.toolResultContent || '');
      this.view.backfillToolResults(toolResults);
      // sync transcript cache so the watcher-driven diff path sees the
      // streaming-rendered turn as already-applied and won't re-append it.
      this.lastMessages = messages;
    } catch { /* jsonl may not be flushed yet for very fresh sessions */ }
  }

  // Reverse-scan the raw transcript for the most recent usage record so the
  // ctx pill can show the current token budget the instant a chat is opened
  // (without it the pill stays empty until the next turn completes).
  async pullLastUsage() {
    if (!this.instance) return;
    try {
      const entries = await this.client.call('project.transcript', { sessionId: this.instance.sessionId });
      if (!Array.isArray(entries)) return;
      for (let i = entries.length - 1; i >= 0; i--) {
        const r = entries[i].raw;
        if (!r || typeof r !== 'object') continue;
        if (r.type === 'result' && r.usage) { this.updateContext(r.usage); return; }
        if (r.type === 'assistant' && r.message?.usage) { this.updateContext(r.message.usage); return; }
      }
    } catch { /* no jsonl yet for fresh session */ }
  }

  updateContext(usage) {
    if (!this.headCtx || !this.instance) return;
    const used = (usage.input_tokens || 0)
               + (usage.cache_read_input_tokens || 0)
               + (usage.cache_creation_input_tokens || 0);
    const max = modelMaxContext(this.instance.model);
    // Sanity guard: a single message can't legitimately have used > max,
    // since "used" is everything fed to the model on this request and max is
    // the model's context window. Observed in the wild on Android: ctx pill
    // briefly showed `2065k / 1000k · 100%` with no jsonl record matching.
    // When this happens, log the offending payload so we can chase the
    // upstream (cli stream-json glitch / event mis-attribution / other) and
    // skip the update so the pill keeps the previous correct value.
    if (used > max * 1.5) {
      console.warn('updateContext: used > 1.5x max, skipping update', {
        used, max, model: this.instance.model, usage,
      });
      return;
    }
    const rawPct = Math.round((used / max) * 100);
    const pctText = rawPct > 100 ? `>${100}%` : `${rawPct}%`;
    this.headCtx.textContent = `ctx ${fmtTok(used)} / ${fmtTok(max)} · ${pctText}`;
    this.headCtx.classList.toggle('warn', rawPct >= 80);
  }

  onLifecycle(params) {
    if (params.status === 'dead') {
      this.view.appendError('实例已退出');
      this.disableComposer();
    }
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.lockLost = false;
    this.hbTimer = setInterval(async () => {
      if (!this.instance) return;
      try {
        await this.client.call('lock.heartbeat', { instanceId: this.instance.id });
        if (this.lockLost) this.lockLost = false; // silent recovery — internal state, no UI noise
      } catch (e) {
        // server probably restarted (bootstrap clears the locks table on
        // start). try a silent reacquire before scaring the user.
        try {
          await this.client.call('lock.acquire', { instanceId: this.instance.id });
          // success — keep going silently
        } catch (e2) {
          if (!this.lockLost) {
            this.lockLost = true;
            // Silent — same rationale as lock.acquire failure on attach.
            // session.send will surface a 4030 if the user tries to send
            // while the lock is held by another client.
            console.warn('lock heartbeat + reacquire both failed (silent):', e2?.message || e2);
          }
        }
      }
    }, HEARTBEAT_MS);
  }

  stopHeartbeat() {
    if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
  }

  enableComposer() {
    this.composer.input.disabled = false;
    this.composer.send.disabled = false;
    this.composer.send.classList.remove('is-interrupt');
    this.composer.send.textContent = '发送';
    if (this.composer.cmdPickerBtn) this.composer.cmdPickerBtn.disabled = false;
    if (this.composer.skillPickerBtn) this.composer.skillPickerBtn.disabled = false;
    this.composer.input.focus();
  }
  disableComposer(reason) {
    // 'busy'  : a turn is in flight. Lock input + pickers to prevent stacking
    //           turns / staging chips mid-stream, but keep the send button
    //           clickable as an "interrupt" toggle (handler in main.js checks
    //           chat.busy and routes to chat.interrupt() instead of submit()).
    // (other) : no instance / detached / dead — keep input + send + pickers
    //           enabled so the empty-state quick-ask flow works and the
    //           picker fallback (globalSystemInfo) is still reachable.
    if (reason === 'busy') {
      this.composer.input.disabled = true;
      if (this.composer.cmdPickerBtn) this.composer.cmdPickerBtn.disabled = true;
      if (this.composer.skillPickerBtn) this.composer.skillPickerBtn.disabled = true;
      this.composer.send.disabled = false;
      this.composer.send.classList.add('is-interrupt');
      this.composer.send.textContent = '中断';
    } else {
      this.composer.input.disabled = false;
      this.composer.send.disabled = false;
      this.composer.send.classList.remove('is-interrupt');
      this.composer.send.textContent = '发送';
      if (this.composer.cmdPickerBtn) this.composer.cmdPickerBtn.disabled = false;
      if (this.composer.skillPickerBtn) this.composer.skillPickerBtn.disabled = false;
    }
  }

  // Send SIGINT 给 cli 子进程, 等价终端 ctrl+C, 让 claude 中断当前 turn 但进程
  // 不退出. server 那边: 不 set killedByUser, 万一某些 cli 版本对 SIGINT 是 exit,
  // bootstrap auto-resume 会拉新进程 + resume 同 sessionId. busy / disableComposer
  // 状态由后续 stream.complete 或 lifecycle 事件自然 reset, 不在这里立即 reset.
  async interrupt() {
    if (!this.instance) return;
    try {
      await this.client.call('session.interrupt', { instanceId: this.instance.id });
      this.view.appendNotice('已请求中断');
    } catch (e) {
      this.view.appendError('中断失败: ' + (e.message || JSON.stringify(e)));
    }
  }
}
