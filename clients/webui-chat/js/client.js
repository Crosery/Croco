// JSON-RPC over WebSocket client. Notifications + RPC responses go through
// the same onNotification stream (with synthetic '__req__' / '__resp__' for
// observability). Exposes connect / call / disconnect.
//
// Auto-reconnect: onclose triggers exponential backoff (1/2/4/8/16/30s,
// capped at 30s). Pending in-flight RPC handlers are rejected with
// 'disconnected' on close so callers don't hang forever. visibilitychange
// short-circuits the backoff — coming back to the foreground attempts an
// immediate reconnect instead of waiting out the timer. Status listeners
// see 'connecting' / 'open' / 'closed' / 'reconnecting' so the UI gates
// composer + model select while ws is down.

// crypto.randomUUID is gated behind secure-context (https / localhost / file).
// cc-android loads this bundle from http://<lan-ip>:port which is NOT a secure
// context, so randomUUID is undefined there. Fall back to a manual v4 using
// crypto.getRandomValues (which IS available everywhere).
function generateUuidV4() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const b = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(b);
  } else {
    for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  }
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];

export class CcClient {
  constructor() {
    this.ws = null;
    this.url = null;
    this.desired = false;          // true between connect() and disconnect()
    this.reconnectAttempt = 0;     // index into RECONNECT_DELAYS_MS
    this.reconnectTimer = null;
    this.visibilityHookInstalled = false;
    this.clientId = localStorage.getItem('cc-client-id') || generateUuidV4();
    localStorage.setItem('cc-client-id', this.clientId);
    this.handlers = new Map();
    this.notificationListeners = [];
    this.statusListeners = [];
    this.nextId = 1;
  }

  connect(url) {
    this.url = url;
    this.desired = true;
    this.installVisibilityHook();
    return this.openSocket();
  }

  installVisibilityHook() {
    if (this.visibilityHookInstalled) return;
    if (typeof document === 'undefined') return;
    this.visibilityHookInstalled = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      if (!this.desired) return;
      // Android WebView 在后台被系统冻结时, 底层 TCP 可能已经被运营商或系统
      // 静默回收, 但 WebSocket.readyState 可能仍报 OPEN 一段时间. 用户回前台
      // 时 transcript.changed 等事件不再到达, 表面看起来连着但其实已断.
      // 修法: 不信任 readyState, 主动 close 触发 onclose -> scheduleReconnect.
      // 真没断的话只是多一次秒级重连, 比"以为连着但其实没收事件"好得多.
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try { this.ws.close(4000, 'visibility-resume'); } catch { /* ignore */ }
        return; // onclose 会 scheduleReconnect, 这里不重复发起
      }
      // Already disconnected or connecting: cancel pending backoff timer + try immediately.
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.reconnectAttempt = 0;
      this.openSocket().catch(() => { /* onclose schedules the next round */ });
    });
  }

  openSocket() {
    return new Promise((resolve, reject) => {
      let u;
      try {
        u = new URL(this.url);
        u.searchParams.set('clientId', this.clientId);
      } catch (e) {
        reject(e);
        return;
      }
      this.fireStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
      let ws;
      try {
        ws = new WebSocket(u.toString());
      } catch (e) {
        reject(e);
        if (this.desired) this.scheduleReconnect();
        return;
      }
      this.ws = ws;
      ws.onopen = () => {
        this.reconnectAttempt = 0;
        this.fireStatus('open');
        resolve();
      };
      ws.onclose = () => {
        // Reject any in-flight RPCs so the UI doesn't sit on hung promises.
        // Server already discarded their request state when the socket died.
        this.failPending('disconnected');
        this.fireStatus('closed');
        if (this.desired) this.scheduleReconnect();
      };
      ws.onerror = () => {
        // Don't fireStatus here — onclose always follows and is the
        // authoritative state transition. Just surface to the connect()
        // caller if this is the initial open.
        if (ws.readyState !== WebSocket.OPEN) {
          reject(new Error('ws error'));
        }
      };
      ws.onmessage = (ev) => {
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

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    if (!this.desired) return;
    const idx = Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1);
    const delay = RECONNECT_DELAYS_MS[idx];
    this.reconnectAttempt += 1;
    this.fireStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket().catch(() => { /* onclose handles the next round */ });
    }, delay);
  }

  failPending(reason) {
    for (const [, h] of this.handlers) {
      try { h.reject(new Error(reason)); } catch {}
    }
    this.handlers.clear();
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
    this.desired = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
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
