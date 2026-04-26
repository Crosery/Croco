import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Router } from './jsonrpc.js';
import { rootLogger } from '../log.js';
const log = rootLogger.child('gateway');

export interface GatewayConfig {
  host: string;
  port: number;
  router: Router;
}

export interface GatewayHandle {
  port: number;
  close(): Promise<void>;
  broadcast(notification: object, predicate?: (clientId: string) => boolean): void;
}

interface ClientState {
  ws: WebSocket;
  clientId: string;
}

export async function startGateway(cfg: GatewayConfig): Promise<GatewayHandle> {
  const wss = new WebSocketServer({ host: cfg.host, port: cfg.port });
  const clients = new Map<WebSocket, ClientState>();

  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve);
    wss.once('error', reject);
  });

  wss.on('error', (err) => {
    log.error('server error', { error: err instanceof Error ? err.message : String(err) });
  });

  wss.on('connection', (ws) => {
    const clientId = randomUUID();
    clients.set(ws, { ws, clientId });

    ws.on('message', async (data) => {
      let req: unknown;
      try {
        req = JSON.parse(data.toString());
      } catch {
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'parse error' },
          })
        );
        return;
      }
      const resp = await cfg.router.handle(req, { clientId });
      ws.send(JSON.stringify(resp));
    });

    ws.on('close', () => clients.delete(ws));

    ws.on('error', (err) => {
      log.error('client error', { clientId, error: err.message });
    });
  });

  const addr = wss.address() as AddressInfo;

  return {
    port: addr.port,
    async close() {
      for (const { ws } of clients.values()) ws.close();
      await new Promise<void>((resolve, reject) => {
        wss.close((err) => (err ? reject(err) : resolve()));
      });
    },
    broadcast(notification, predicate) {
      const payload = JSON.stringify(notification);
      for (const { ws, clientId } of clients.values()) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        if (predicate && !predicate(clientId)) continue;
        ws.send(payload);
      }
    },
  };
}
