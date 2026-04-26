import { describe, it, expect, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { unlinkSync, existsSync } from 'node:fs';
import { openDb, type DbHandle } from '../../src/db/client.js';
import { Router } from '../../src/gateway/jsonrpc.js';
import { startGateway, type GatewayHandle } from '../../src/gateway/server.js';
import { SessionManager } from '../../src/session/manager.js';
import { rpcOk } from '../../src/types.js';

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

describe('Session lifecycle end-to-end', () => {
  it('client creates a session, subscribes, sends a message, sees stream events', async () => {
    dbPath = join(tmpdir(), `cc-server-sl-${Date.now()}.db`);
    db = openDb(dbPath);

    const router = new Router();
    handle = await startGateway({ host: '127.0.0.1', port: 0, router });
    mgr = new SessionManager({
      db,
      broadcast: (n, p) => handle!.broadcast(n, p),
      claudeBinary: FAKE_NORMAL,
      crashWindowMs: 60_000,
      crashThreshold: 3,
    });

    router.register('session.create', async (params) => {
      const p = (params ?? {}) as { cwd: string; model: string };
      return rpcOk(await mgr!.create({ cwd: p.cwd, model: p.model }));
    });
    router.register('session.send', (params) => {
      const p = (params ?? {}) as { instanceId: string; content: string };
      mgr!.send(p.instanceId, p.content);
      return rpcOk({});
    });
    router.register('session.subscribe', (params, ctx) => {
      const p = (params ?? {}) as { instanceId: string; kind: 'stream' | 'metric' | 'both' };
      mgr!.subscribe(ctx.clientId, p.instanceId, p.kind);
      return rpcOk({});
    });

    const ws = await connect(`ws://127.0.0.1:${handle.port}`);
    const events: object[] = [];
    ws.on('message', (d) => events.push(JSON.parse(d.toString())));

    const create = (await rpc(ws, {
      id: 1,
      method: 'session.create',
      params: { cwd: '/tmp', model: 'claude-test' },
    })) as { result: { ok: true; data: { id: string } } };
    const instanceId = create.result.data.id;

    await rpc(ws, {
      id: 2,
      method: 'session.subscribe',
      params: { instanceId, kind: 'stream' },
    });

    await new Promise((r) => setTimeout(r, 100));

    await rpc(ws, {
      id: 3,
      method: 'session.send',
      params: { instanceId, content: 'hello' },
    });

    await new Promise((r) => setTimeout(r, 300));

    const streamEvents = events.filter((e) => {
      const m = (e as { method?: string }).method;
      return m === 'stream.delta' || m === 'stream.complete';
    });
    expect(streamEvents.length).toBeGreaterThan(0);

    ws.close();
  });
});
