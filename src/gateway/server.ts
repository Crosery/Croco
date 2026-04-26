import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Router } from './jsonrpc.js';
import { rootLogger } from '../log.js';
import type { DbHandle } from '../db/client.js';

const log = rootLogger.child('gateway');

export interface GatewayConfig {
  host: string;
  port: number;
  router: Router;
  db?: DbHandle;
  graceSeconds?: number;
  onClientExpire?: (clientId: string) => void;
}

export interface GatewayHandle {
  port: number;
  close(): Promise<void>;
  broadcast(notification: object, predicate?: (clientId: string) => boolean): void;
}

interface ClientState {
  ws: WebSocket | null;
  clientId: string;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

export async function startGateway(cfg: GatewayConfig): Promise<GatewayHandle> {
  const wss = new WebSocketServer({ host: cfg.host, port: cfg.port });
  const clients = new Map<string, ClientState>();
  const graceMs = (cfg.graceSeconds ?? 30) * 1000;

  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve);
    wss.once('error', reject);
  });

  wss.on('error', (err) => {
    log.error('server error', { error: err instanceof Error ? err.message : String(err) });
  });

  function expireClient(clientId: string): void {
    const state = clients.get(clientId);
    if (!state) return;
    clients.delete(clientId);
    if (cfg.db) {
      try {
        cfg.db.prepare('DELETE FROM subscriptions WHERE client_id = ?').run(clientId);
      } catch (err) {
        log.warn('failed to clean subscriptions', { clientId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    cfg.onClientExpire?.(clientId);
    log.info('client expired (grace timeout)', { clientId });
  }

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const providedId = url.searchParams.get('clientId');
    const clientId = providedId ?? randomUUID();

    const existing = clients.get(clientId);
    if (existing) {
      if (existing.graceTimer) {
        clearTimeout(existing.graceTimer);
        existing.graceTimer = null;
      }
      existing.ws = ws;
      log.info('client reconnected within grace', { clientId });
    } else {
      clients.set(clientId, { ws, clientId, graceTimer: null });
    }

    ws.on('message', async (data) => {
      let req: unknown;
      try {
        req = JSON.parse(data.toString());
      } catch {
        ws.send(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
        );
        return;
      }
      const resp = await cfg.router.handle(req, { clientId });
      ws.send(JSON.stringify(resp));
    });

    ws.on('error', (err) => {
      log.error('client error', { clientId, error: err.message });
    });

    ws.on('close', () => {
      const state = clients.get(clientId);
      if (!state) return;
      state.ws = null;
      state.graceTimer = setTimeout(() => expireClient(clientId), graceMs);
    });
  });

  const addr = wss.address() as AddressInfo;

  return {
    port: addr.port,
    async close() {
      for (const state of clients.values()) {
        if (state.graceTimer) clearTimeout(state.graceTimer);
        if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.close();
      }
      clients.clear();
      await new Promise<void>((resolve, reject) => {
        wss.close((err) => (err ? reject(err) : resolve()));
      });
    },
    broadcast(notification, predicate) {
      const payload = JSON.stringify(notification);
      for (const state of clients.values()) {
        if (!state.ws || state.ws.readyState !== WebSocket.OPEN) continue;
        if (predicate && !predicate(state.clientId)) continue;
        state.ws.send(payload);
      }
    },
  };
}
