// ChatSession ties one CC instance to UI:
//   create -> acquire lock + heartbeat -> subscribe -> send -> render stream
// Caller wires up the active instance and provides MessageView / composer dom.

const HEARTBEAT_MS = 15000; // < ttl_seconds (30) * 1000

export class ChatSession {
  constructor({ client, view, composer, headTitle, headMeta }) {
    this.client = client;
    this.view = view;
    this.composer = composer;
    this.headTitle = headTitle;
    this.headMeta = headMeta;
    this.instance = null;
    this.hbTimer = null;
    this.busy = false;
    this.lockLost = false; // dedup the heartbeat-failed error

    client.onNotification((method, params) => {
      if (!this.instance || params?.instanceId !== this.instance.id) return;
      if (method === 'stream.delta') this.onDelta(params);
      else if (method === 'stream.complete') this.onComplete(params);
      else if (method === 'session.lifecycle') this.onLifecycle(params);
    });
  }

  async attach(instance) {
    await this.detach();
    this.instance = instance;
    this.headTitle.textContent = instance.cwd.split('/').pop() || instance.cwd;
    this.headMeta.textContent = `${instance.model} · ${instance.id.slice(0, 8)}`;
    this.view.clear();
    this.view.showEmpty('已连接，开始对话');

    try {
      const lock = await this.client.call('lock.acquire', { instanceId: instance.id });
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
    if (m.type === 'stream_event') {
      const ev = m.event;
      // status pill follows the lifecycle of one turn
      if (ev?.type === 'message_start') this.view.updateTurnStatus('思考中');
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
    // replace the spinning pill with the final meta line atomically
    this.view.endTurnStatus(m && m.type === 'result' ? m : null);
    this.busy = false;
    this.enableComposer();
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
