// JSON-RPC over WebSocket client. Notifications + RPC responses go through
// the same onNotification stream (with synthetic '__req__' / '__resp__' for
// observability). Exposes connect / call / disconnect.

export class CcClient {
  constructor() {
    this.ws = null;
    this.clientId = localStorage.getItem('cc-client-id') || crypto.randomUUID();
    localStorage.setItem('cc-client-id', this.clientId);
    this.handlers = new Map();
    this.notificationListeners = [];
    this.statusListeners = [];
    this.nextId = 1;
  }

  connect(url) {
    return new Promise((resolve, reject) => {
      try {
        const u = new URL(url);
        u.searchParams.set('clientId', this.clientId);
        this.ws = new WebSocket(u.toString());
      } catch (e) {
        reject(e);
        return;
      }
      this.fireStatus('connecting');
      this.ws.onopen = () => {
        this.fireStatus('open');
        resolve();
      };
      this.ws.onclose = () => this.fireStatus('closed');
      this.ws.onerror = () => {
        this.fireStatus('closed');
        reject(new Error('ws error'));
      };
      this.ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.id !== undefined && msg.id !== null && this.handlers.has(msg.id)) {
          const h = this.handlers.get(msg.id);
          this.handlers.delete(msg.id);
          // cc-server wraps results in {ok, data} or {ok:false, reason, ...}.
          // Unwrap so callers get plain data; treat ok:false as rejection.
          if (msg.error) {
            h.reject(msg.error);
            this.fireNotification('__resp__', { id: msg.id, method: h.method, error: msg.error });
          } else {
            const r = msg.result;
            if (r && typeof r === 'object' && r.ok === false) {
              h.reject({ code: 0, message: r.reason || 'rpc error', data: r });
              this.fireNotification('__resp__', { id: msg.id, method: h.method, error: r });
            } else if (r && typeof r === 'object' && r.ok === true && 'data' in r) {
              h.resolve(r.data);
              this.fireNotification('__resp__', { id: msg.id, method: h.method, result: r.data });
            } else {
              h.resolve(r);
              this.fireNotification('__resp__', { id: msg.id, method: h.method, result: r });
            }
          }
        } else if (msg.method) {
          this.fireNotification(msg.method, msg.params);
        }
      };
    });
  }

  call(method, params) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('not connected'));
    }
    const id = this.nextId++;
    this.fireNotification('__req__', { id, method, params });
    return new Promise((resolve, reject) => {
      this.handlers.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  disconnect() {
    if (this.ws) this.ws.close();
  }

  onNotification(fn) {
    this.notificationListeners.push(fn);
  }

  onStatus(fn) {
    this.statusListeners.push(fn);
  }

  fireNotification(method, params) {
    for (const l of this.notificationListeners) {
      try { l(method, params); } catch (e) { console.error(e); }
    }
  }

  fireStatus(s) {
    for (const l of this.statusListeners) {
      try { l(s); } catch (e) { console.error(e); }
    }
  }
}
