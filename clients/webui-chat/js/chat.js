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
      else if (method === 'session.turn') this.onTurn(params);
    });
  }

  // jsonl on disk for the attached session has new content. reload transcript
  // unless we're mid-turn (own stream is rendering token-by-token; reloading
  // would clobber the partial DOM and make it flicker).
  onTranscriptChanged(params) {
    if (!this.instance?.sessionId) return;
    if (params?.sessionId !== this.instance.sessionId) return;
    // 之前: if (this.busy) return; - 远程 busy 也被跳过, 看不到 jsonl 已写入的
    // 内容只能等 stream.delta. 但 stream.delta 偶发收不到 (订阅丢失) 时这条
    // jsonl-watcher 慢路径就是唯一同步通道, 不能 short-circuit.
    // 改成只在自己正在渲染 streamBlock 时跳过 (避免 jsonl repaint 覆盖 partial).
    // 远程 turn 没自己 send 过, streamBlocks 由 broadcast 收到的 delta 填; 也算
    // 自己渲染中, 也要跳过避免双重 render. busy 字段不再参与判断.
    if (this.view.streamBlocks.size > 0) return;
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
    // server 报这个 instance 在 turn 中 (远程或自己之前 send 还没结束) → 直接
    // 进 busy 状态: 锁 input + 把发送按钮显示成 中断, 用户切回会话能立即看到
    // 进度并能点中断; 等 stream.complete 自然 reset busy.
    this.busy = !!instance.inTurn;
    // 比对 currentTurnClientId 判定是不是自己发的 turn (切走再切回同一会话时
    // 区分 "等待响应" vs "远程进行中"). undefined / null / 不等都视为远程.
    this.busyByMine = !!instance.inTurn
      && !!instance.currentTurnClientId
      && instance.currentTurnClientId === this.client.clientId;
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

    // 全部并行 fire — 互不依赖.
    // transcript 优先用 cacheKey (真实 sessionId) 而非 instance.sessionId (可能 placeholder),
    // 否则 RPC 拿 placeholder 会读不到 jsonl.
    // 不再 attach-time acquire lock: server 改成 per-turn lock 模型, 多端浏览
    // 不抢锁, 只在 send 时 server 检查 currentTurnClientId. attach 直接 enable composer.
    const transcriptSid = cacheKey;
    const transcriptP = this.client.call('project.transcript_structured', { sessionId: transcriptSid })
      .catch(() => null);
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

    if (this.busy) {
      this.disableComposer('busy');
      this.view.beginTurnStatus(this.busyByMine ? '等待响应' : '远程进行中');
    } else {
      this.enableComposer();
    }
    if (this.onAttach) this.onAttach(instance);
  }

  // server broadcast 'session.turn' status busy/idle 时同步本地 UI. 别的 client
  // 在同一 instance 上 send -> 本端立即切 busy + 显示中断 / 远程进行中; 它那边
  // turn 结束 -> 本端切回 idle.
  onTurn(params) {
    if (!this.instance || params?.instanceId !== this.instance.id) return;
    if (params.status === 'busy') {
      // 防御性 re-subscribe: cc-server bootstrap 时 DELETE FROM subscriptions
      // 清表, 本来 reattach 路径会重新调 session.subscribe, 但偶发 race
      // (visibility hook 没触发 / onclose 漏掉) 这个 client 没补上, 远程 turn
      // 来时收不到 stream.delta 只能靠 jsonl-watcher 慢路径. server 端 subscribe
      // 用 INSERT OR REPLACE 是幂等的, 重复调没副作用.
      this.client.call('session.subscribe', { instanceId: this.instance.id, kind: 'both' }).catch(() => {});
      const mine = params.clientId && params.clientId === this.client.clientId;
      if (this.busy) {
        // 自己刚 send 过 / 已经在 busy, 但更新 byMine + status pill 文案保持一致
        this.busyByMine = !!mine;
        this.view.beginTurnStatus(mine ? '等待响应' : '远程进行中');
        return;
      }
      this.busy = true;
      this.busyByMine = !!mine;
      this.disableComposer('busy');
      this.view.beginTurnStatus(mine ? '等待响应' : '远程进行中');
    } else if (params.status === 'idle') {
      // 不主动 reset busy: 自己 turn 结束走 stream.complete (onComplete reset),
      // 远程 turn 结束自己也 onComplete 收到 (订阅 stream). 但万一收不到 result
      // 只收到 turn idle (比如订阅时机错过), 这里兜底.
      if (this.busy) {
        this.busy = false;
        this.busyByMine = false;
        this.view.endTurnStatus(null);
        this.enableComposer();
      }
    }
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
    // detach 不再 release lock: per-turn 模型下 lock 由 server 在 turn 结束 / 进程退出时自动清, client 无 lock 状态可释放.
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

    // 不再 reattach 时 acquire lock: per-turn 模型下不需要持锁. 只重订阅 stream 事件.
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
    this.enableComposer();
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
      // RPC 4030 'turn in progress: another client is using this session' —
      // per-turn lock 被另一个 client (其他设备 / 终端 cli ) 占着. 等对方
      // turn 结束 server 那边的 currentTurnClientId 自动清, 用户再 send 即可.
      this.view.endTurnStatus(null);
      const msg = e?.message || JSON.stringify(e);
      if (e?.code === 4030 || /turn in progress/i.test(msg)) {
        this.view.appendError('send failed: 另一处正在使用此会话, 等对方 turn 结束再发');
      } else {
        this.view.appendError('send failed: ' + msg);
      }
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

  // Heartbeat 留作 noop: per-turn lock 由 server 在 turn 结束 / 进程退出自动清,
  // 不再需要 client 心跳维持. 方法保留是防止 detach 等老代码路径调用炸; 真要
  // 删等几个 release 后 grep 没人引再清.
  startHeartbeat() { /* per-turn lock 不需要客户端心跳 */ }
  stopHeartbeat() { if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; } }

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
