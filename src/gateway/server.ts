import { WebSocketServer, WebSocket } from 'ws';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Router } from './jsonrpc.js';
import { rootLogger } from '../log.js';
import type { DbHandle } from '../db/client.js';

const log = rootLogger.child('gateway');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// A static-route maps a URL prefix (e.g. '/' or '/console') to a filesystem
// root directory. Longer prefixes match first; '/' is the catch-all. The
// gateway no longer hardcodes any client — bootstrap decides what (if
// anything) to serve, so a pure-ws mode is just `staticRoutes: []`.
export interface StaticRoute {
  prefix: string;
  root: string;
}

function resolveStatic(rawPath: string, routes: StaticRoute[]): { root: string; relPath: string } | null {
  if (routes.length === 0) return null;
  // longest-prefix match so '/console/foo' picks /console before '/'
  const sorted = [...routes].sort((a, b) => b.prefix.length - a.prefix.length);
  for (const r of sorted) {
    if (r.prefix === '/') {
      return { root: r.root, relPath: rawPath === '/' ? 'index.html' : rawPath.slice(1) };
    }
    if (rawPath === r.prefix) return { root: r.root, relPath: 'index.html' };
    if (rawPath.startsWith(r.prefix + '/')) {
      const sub = rawPath.slice(r.prefix.length + 1);
      return { root: r.root, relPath: sub === '' ? 'index.html' : sub };
    }
  }
  return null;
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, routes: StaticRoute[]): Promise<void> {
  const rawPath = (req.url ?? '/').split('?')[0] ?? '/';
  const route = resolveStatic(rawPath, routes);
  if (!route) {
    res.statusCode = 404;
    res.end('not found');
    return;
  }
  const safe = normalize(route.relPath).replace(/^([./\\]+)/, '');
  const filePath = join(route.root, safe);
  if (!filePath.startsWith(route.root + sep) && filePath !== route.root) {
    res.statusCode = 403;
    res.end('forbidden');
    return;
  }
  try {
    const content = await readFile(filePath);
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME[extname(filePath)] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(content);
  } catch {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('not found');
  }
}

export interface GatewayConfig {
  host: string;
  port: number;
  router: Router;
  db?: DbHandle;
  graceSeconds?: number;
  onClientExpire?: (clientId: string) => void;
  // [] = pure ws mode (no HTTP serving). default if unset is also [];
  // bootstrap fills in same-repo client dirs unless `[serve] static = "off"`.
  staticRoutes?: StaticRoute[];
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
  const staticRoutes = cfg.staticRoutes ?? [];
  const httpServer = createServer((req, res) => {
    serveStatic(req, res, staticRoutes).catch((err) => {
      log.error('static serve failed', { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end('internal error');
      }
    });
  });
  const wss = new WebSocketServer({ server: httpServer });
  const clients = new Map<string, ClientState>();
  const graceMs = (cfg.graceSeconds ?? 30) * 1000;

  await new Promise<void>((resolve, reject) => {
    httpServer.once('listening', resolve);
    httpServer.once('error', reject);
    httpServer.listen(cfg.port, cfg.host);
  });

  wss.on('error', (err) => {
    log.error('server error', { error: err instanceof Error ? err.message : String(err) });
  });
  httpServer.on('error', (err) => {
    log.error('http error', { error: err instanceof Error ? err.message : String(err) });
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

  const addr = httpServer.address() as AddressInfo;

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
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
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
