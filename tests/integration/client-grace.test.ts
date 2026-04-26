import { describe, it, expect, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlinkSync, existsSync } from 'node:fs';
import { openDb, type DbHandle } from '../../src/db/client.js';
import { Router } from '../../src/gateway/jsonrpc.js';
import { startGateway, type GatewayHandle } from '../../src/gateway/server.js';

let handle: GatewayHandle | undefined;
let dbPath: string;
let db: DbHandle | undefined;

afterEach(async () => {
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

describe('Client grace lifecycle', () => {
  it('reuses provided clientId from query string instead of generating new', async () => {
    const router = new Router();
    router.register('whoami', (_p, ctx) => ({ clientId: ctx.clientId }));
    handle = await startGateway({ host: '127.0.0.1', port: 0, router });

    const ws = await connect(`ws://127.0.0.1:${handle.port}/?clientId=my-stable-id`);
    const resp = (await rpc(ws, { id: 1, method: 'whoami' })) as { result: { clientId: string } };
    expect(resp.result.clientId).toBe('my-stable-id');
    ws.close();
  });

  it('generates a UUID clientId when no query string provided', async () => {
    const router = new Router();
    router.register('whoami', (_p, ctx) => ({ clientId: ctx.clientId }));
    handle = await startGateway({ host: '127.0.0.1', port: 0, router });

    const ws = await connect(`ws://127.0.0.1:${handle.port}/`);
    const resp = (await rpc(ws, { id: 1, method: 'whoami' })) as { result: { clientId: string } };
    expect(resp.result.clientId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    ws.close();
  });

  it('within grace, same clientId reconnect cancels cleanup; subscriptions persist', async () => {
    dbPath = join(tmpdir(), `grace-${Date.now()}.db`);
    db = openDb(dbPath);
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm', 0, 'active', 0, 0)").run();

    const router = new Router();
    router.register('subscribe', (_p, ctx) => {
      db!
        .prepare('INSERT OR REPLACE INTO subscriptions (client_id, instance_id, kind) VALUES (?, ?, ?)')
        .run(ctx.clientId, 'i1', 'stream');
      return { ok: true };
    });

    handle = await startGateway({ host: '127.0.0.1', port: 0, router, db, graceSeconds: 1 });

    const ws1 = await connect(`ws://127.0.0.1:${handle.port}/?clientId=cA`);
    await rpc(ws1, { id: 1, method: 'subscribe' });
    ws1.close();

    await new Promise((r) => setTimeout(r, 200));
    const ws2 = await connect(`ws://127.0.0.1:${handle.port}/?clientId=cA`);

    const row = db.prepare('SELECT * FROM subscriptions WHERE client_id=? AND instance_id=?').get('cA', 'i1');
    expect(row).toBeDefined();
    ws2.close();
  });

  it('past grace, subscriptions for the clientId are deleted', async () => {
    dbPath = join(tmpdir(), `grace-${Date.now()}.db`);
    db = openDb(dbPath);
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm', 0, 'active', 0, 0)").run();

    const router = new Router();
    router.register('subscribe', (_p, ctx) => {
      db!
        .prepare('INSERT OR REPLACE INTO subscriptions (client_id, instance_id, kind) VALUES (?, ?, ?)')
        .run(ctx.clientId, 'i1', 'stream');
      return { ok: true };
    });

    handle = await startGateway({ host: '127.0.0.1', port: 0, router, db, graceSeconds: 0.1 });

    const ws = await connect(`ws://127.0.0.1:${handle.port}/?clientId=cB`);
    await rpc(ws, { id: 1, method: 'subscribe' });
    ws.close();

    await new Promise((r) => setTimeout(r, 250));

    const row = db.prepare('SELECT * FROM subscriptions WHERE client_id=? AND instance_id=?').get('cB', 'i1');
    expect(row).toBeUndefined();
  });

  it('past grace, SessionManager subscribers cache is also cleaned (no memory leak)', async () => {
    dbPath = join(tmpdir(), `grace-leak-${Date.now()}.db`);
    db = openDb(dbPath);
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm', 0, 'active', 0, 0)").run();

    let cleared: string | null = null;
    handle = await startGateway({
      host: '127.0.0.1',
      port: 0,
      router: new Router(),
      db,
      graceSeconds: 0.1,
      onClientExpire: (clientId) => {
        cleared = clientId;
      },
    });

    const ws = await connect(`ws://127.0.0.1:${handle.port}/?clientId=cE`);
    ws.close();

    await new Promise((r) => setTimeout(r, 250));

    expect(cleared).toBe('cE');
  });
});
