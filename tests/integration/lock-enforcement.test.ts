import { describe, it, expect, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { unlinkSync, existsSync } from 'node:fs';
import { openDb, type DbHandle } from '../../src/db/client.js';
import { Router } from '../../src/gateway/jsonrpc.js';
import { startGateway, type GatewayHandle } from '../../src/gateway/server.js';
import { LockManager } from '../../src/lock/manager.js';
import { SessionManager } from '../../src/session/manager.js';
import { wireRoutes } from '../../src/wiring.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_NORMAL = join(__dirname, '../fixtures/fake-claude/claude-normal.sh');

let handle: GatewayHandle | undefined;
let dbPath: string;
let db: DbHandle | undefined;
let mgr: SessionManager | undefined;

afterEach(async () => {
  await mgr?.stopAll();
  mgr = undefined;
  await handle?.close();
  handle = undefined;
  db?.close();
  db = undefined;
  if (dbPath && existsSync(dbPath)) unlinkSync(dbPath);
});

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function rpc(ws: WebSocket, req: { id: number; method: string; params?: object }): Promise<unknown> {
  return new Promise((resolve) => {
    const onMessage = (data: Buffer): void => {
      const parsed = JSON.parse(data.toString());
      if (parsed.id === req.id) {
        ws.off('message', onMessage);
        resolve(parsed);
      }
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ jsonrpc: '2.0', ...req }));
  });
}

describe('Lock enforcement on session.send', () => {
  it('returns 4030 when client does not hold lock', async () => {
    dbPath = join(tmpdir(), `lock-enf-${Date.now()}.db`);
    db = openDb(dbPath);

    const router = new Router();
    handle = await startGateway({ host: '127.0.0.1', port: 0, router, db, graceSeconds: 30 });
    const lockManager = new LockManager({ db, broadcast: (n) => handle!.broadcast(n), ttlSeconds: 30 });
    mgr = new SessionManager({
      db,
      broadcast: (n, p) => handle!.broadcast(n, p),
      claudeBinary: FAKE_NORMAL,
      crashWindowMs: 60_000,
      crashThreshold: 3,
    });

    wireRoutes({
      router,
      scanner: undefined as never,
      lockManager,
      runai: undefined as never,
      sessionManager: mgr,
      cfg: { lock: {}, paths: {} } as never,
      isRunaiReady: () => false,
      metricParser: undefined as never,
    });

    const ws = await connect(`ws://127.0.0.1:${handle.port}/?clientId=cA`);
    const create = (await rpc(ws, {
      id: 1,
      method: 'session.create',
      params: { cwd: '/tmp', model: 'm' },
    })) as { result: { ok: true; data: { id: string } } };
    const instanceId = create.result.data.id;

    const send = (await rpc(ws, {
      id: 2,
      method: 'session.send',
      params: { instanceId, content: 'hi' },
    })) as { error: { code: number } };

    expect(send.error.code).toBe(4030);
    ws.close();
  });

  it('succeeds when client holds lock', async () => {
    dbPath = join(tmpdir(), `lock-enf-${Date.now()}.db`);
    db = openDb(dbPath);

    const router = new Router();
    handle = await startGateway({ host: '127.0.0.1', port: 0, router, db, graceSeconds: 30 });
    const lockManager = new LockManager({ db, broadcast: (n) => handle!.broadcast(n), ttlSeconds: 30 });
    mgr = new SessionManager({
      db,
      broadcast: (n, p) => handle!.broadcast(n, p),
      claudeBinary: FAKE_NORMAL,
      crashWindowMs: 60_000,
      crashThreshold: 3,
    });

    wireRoutes({
      router,
      scanner: undefined as never,
      lockManager,
      runai: undefined as never,
      sessionManager: mgr,
      cfg: { lock: {}, paths: {} } as never,
      isRunaiReady: () => false,
      metricParser: undefined as never,
    });

    const ws = await connect(`ws://127.0.0.1:${handle.port}/?clientId=cB`);
    const create = (await rpc(ws, {
      id: 1,
      method: 'session.create',
      params: { cwd: '/tmp', model: 'm' },
    })) as { result: { ok: true; data: { id: string } } };
    const instanceId = create.result.data.id;

    await rpc(ws, { id: 2, method: 'lock.acquire', params: { instanceId } });

    const send = (await rpc(ws, {
      id: 3,
      method: 'session.send',
      params: { instanceId, content: 'hi' },
    })) as { result: { ok: true } };

    expect(send.result.ok).toBe(true);
    ws.close();
  });
});
