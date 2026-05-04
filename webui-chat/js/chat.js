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
    try {
      await this.client.call('session.send', { instanceId: this.instance.id, content: text });
    } catch (e) {
      this.view.appendError('send failed: ' + (e.message || JSON.stringify(e)));
      this.busy = false;
      this.enableComposer();
    }
  }

  onDelta(params) {
    const m = params.message;
    if (!m) return;
    // user echo: client already rendered it locally on send
    if (m.type === 'user') return;
    // stream_event = token-level partial (--include-partial-messages)
    if (m.type === 'stream_event') {
      this.view.handleStreamEvent(m.event);
      return;
    }
    // full assistant message arrives at content_block_stop boundary;
    // partial path already rendered every char, so skip to avoid dupes.
    if (m.type === 'assistant') return;
  }

  onComplete(params) {
    const m = params.message;
    if (m && m.type === 'result') this.view.appendTurnResult(m);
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
    this.hbTimer = setInterval(async () => {
      if (!this.instance) return;
      try {
        await this.client.call('lock.heartbeat', { instanceId: this.instance.id });
      } catch (e) {
        this.view.appendError('lock heartbeat 失败，可能被抢占');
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
