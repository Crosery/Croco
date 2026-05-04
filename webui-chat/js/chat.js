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

    client.onNotification((method, params) => {
      if (!this.instance || params?.instanceId !== this.instance.id) return;
      if (method === 'stream.delta') this.onDelta(params);
      else if (method === 'stream.complete') this.onComplete(params);
      else if (method === 'session.lifecycle') this.onLifecycle(params);
    });
  }

  async attach(instance) {
    await this.detach();
    // refresh from session.list to pick up cli-assigned sessionId — the
    // initial InstanceMeta from session.create has a placeholder until the
    // child process emits the system:init event.
    try {
      const list = await this.client.call('session.list', { includeAll: true });
      const fresh = list.find((i) => i.id === instance.id);
      if (fresh) instance = fresh;
    } catch { /* fall back to caller-provided instance */ }

    this.instance = instance;
    this.systemInfo = null; // reset, new instance has fresh init
    // reset turn-level state so the previous chat's busy/pill don't leak
    // into this attach (was: switching mid-stream left busy=true and the
    // composer looked enabled but sendMessage silently dropped clicks)
    this.busy = false;
    this.lockLost = false;
    this.headTitle.textContent = instance.cwd.split('/').pop() || instance.cwd;
    this.headMeta.textContent = `${instance.model} · ${instance.id.slice(0, 8)}`;
    if (this.headCtx) this.headCtx.textContent = '';
    // sync the global model dropdown so it reflects what *this* instance is
    // running. silently no-op if the model isn't in the option list (legacy
    // / custom values from cli)
    if (this.composer.modelSelect) {
      const sel = this.composer.modelSelect;
      const has = [...sel.options].some((o) => o.value === instance.model);
      if (has) sel.value = instance.model;
    }

    // pull whatever's been written to disk for this session so the user
    // sees the existing conversation instead of a blank pane. fresh
    // instances will have an empty (or missing) jsonl — fall back silently.
    this.view.clear();
    let hadHistory = false;
    try {
      const messages = await this.client.call('project.transcript_structured', { sessionId: instance.sessionId });
      if (messages && messages.length > 0) {
        this.view.renderTranscript(messages);
        hadHistory = true;
      }
    } catch { /* missing jsonl: brand-new session, no history yet */ }
    if (!hadHistory) this.view.showEmpty('已连接，开始对话');

    try {
      await this.client.call('lock.acquire', { instanceId: instance.id });
      this.startHeartbeat();
    } catch (e) {
      this.view.appendError('lock acquire failed: ' + (e.message || JSON.stringify(e)));
      return;
    }
    await this.client.call('session.subscribe', { instanceId: instance.id, kind: 'both' });
    this.enableComposer();
  }

  async detach() {
    if (!this.instance) return;
    this.stopHeartbeat();
    // tear down any in-flight turn state so the next attach starts clean
    this.view.endTurnStatus(null);
    this.busy = false;
    try { await this.client.call('session.unsubscribe', { instanceId: this.instance.id }); } catch {}
    try { await this.client.call('lock.release', { instanceId: this.instance.id }); } catch {}
    this.instance = null;
    this.disableComposer();
  }

  async sendMessage(text) {
    if (!this.instance || this.busy) return;
    this.busy = true;
    this.disableComposer();
    this.view.appendUser(text);
    this.view.beginTurnStatus('等待响应');
    try {
      await this.client.call('session.send', { instanceId: this.instance.id, content: text });
    } catch (e) {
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
      // re-emitted at the start of every turn; only act on first
      if (!this.systemInfo) {
        this.systemInfo = {
          slash_commands: m.slash_commands || [],
          skills: m.skills || [],
          tools: m.tools || [],
          mcp_servers: m.mcp_servers || [],
        };
        if (this.onSystemInfo) this.onSystemInfo(this.systemInfo);
      }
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
  }

  updateContext(usage) {
    if (!this.headCtx || !this.instance) return;
    const used = (usage.input_tokens || 0)
               + (usage.cache_read_input_tokens || 0)
               + (usage.cache_creation_input_tokens || 0);
    const max = modelMaxContext(this.instance.model);
    const pct = Math.min(100, Math.round((used / max) * 100));
    this.headCtx.textContent = `ctx ${fmtTok(used)} / ${fmtTok(max)} · ${pct}%`;
    this.headCtx.classList.toggle('warn', pct >= 80);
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
        if (this.lockLost) {
          this.lockLost = false;
          this.view.appendNotice('lock 已恢复');
        }
      } catch (e) {
        // server probably restarted (bootstrap clears the locks table on
        // start). try a silent reacquire before scaring the user.
        try {
          await this.client.call('lock.acquire', { instanceId: this.instance.id });
          // success — keep going silently
        } catch (e2) {
          if (!this.lockLost) {
            this.lockLost = true;
            this.view.appendError('lock 已失效，可能被其他客户端抢占或服务端重启');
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
    this.composer.input.focus();
  }
  disableComposer() {
    this.composer.input.disabled = true;
    this.composer.send.disabled = true;
  }
}
