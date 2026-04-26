import { describe, it, expect, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlinkSync, existsSync } from 'node:fs';
import { openDb } from '../../src/db/client.js';
import { Router } from '../../src/gateway/jsonrpc.js';
import { startGateway, type GatewayHandle } from '../../src/gateway/server.js';
import { LockManager } from '../../src/lock/manager.js';

let handle: GatewayHandle | undefined;
let dbPath: string;
let db: ReturnType<typeof openDb> | undefined;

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

describe('Lock broadcast end-to-end', () => {
  it('client B subscribes and receives lock.changed when A acquires', async () => {
    dbPath = join(tmpdir(), `cc-server-lock-int-${Date.now()}.db`);
    db = openDb(dbPath);
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();

    const router = new Router();
    handle = await startGateway({ host: '127.0.0.1', port: 0, router });

    const lm = new LockManager({
      db,
      broadcast: (n) => handle!.broadcast(n),
      ttlSeconds: 30,
    });
    router.register('lock.acquire', (params) => {
      const { instanceId, clientId } = params as { instanceId: string; clientId: string };
      return lm.acquire(instanceId, clientId);
    });

    const wsB = await connect(`ws://127.0.0.1:${handle.port}`);
    const received: unknown[] = [];
    wsB.on('message', (data) => {
      received.push(JSON.parse(data.toString()));
    });

    const wsA = await connect(`ws://127.0.0.1:${handle.port}`);
    await new Promise<void>((resolve) => {
      wsA.once('message', () => resolve());
      wsA.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'lock.acquire', params: { instanceId: 'i1', clientId: 'A' } }));
    });

    await new Promise((r) => setTimeout(r, 50));

    const notify = received.find((r) => (r as { method?: string }).method === 'lock.changed');
    expect(notify).toMatchObject({
      method: 'lock.changed',
      params: { instanceId: 'i1', owner: 'A' },
    });

    wsA.close();
    wsB.close();
  });
});
