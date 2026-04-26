import { describe, it, expect, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlinkSync, existsSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { openDb, type DbHandle } from '../../src/db/client.js';
import { Router } from '../../src/gateway/jsonrpc.js';
import { startGateway, type GatewayHandle } from '../../src/gateway/server.js';
import { ProjectScanner } from '../../src/project/scanner.js';
import { LockManager } from '../../src/lock/manager.js';
import { rpcOk, rpcErr } from '../../src/types.js';

let handle: GatewayHandle | undefined;
let dbPath: string;
let db: DbHandle | undefined;
let projectsRoot: string | undefined;

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  db?.close();
  db = undefined;
  if (dbPath && existsSync(dbPath)) unlinkSync(dbPath);
  if (projectsRoot) rmSync(projectsRoot, { recursive: true, force: true });
  projectsRoot = undefined;
});

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

// Filter by id so that server-push notifications (e.g. lock.changed broadcasts)
// arriving before the RPC response don't satisfy the wrong promise.
function rpc(ws: WebSocket, req: object): Promise<unknown> {
  const id = (req as { id?: unknown }).id;
  return new Promise((resolve, reject) => {
    const onMessage = (data: Buffer | string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch (e) {
        ws.off('message', onMessage);
        reject(e);
        return;
      }
      // Skip notifications (no id) and responses for other requests
      const parsedId = (parsed as { id?: unknown }).id;
      if (parsedId === undefined || parsedId === null) return; // notification, skip
      if (parsedId !== id) return; // different request, skip
      ws.off('message', onMessage);
      resolve(parsed);
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify(req));
  });
}

describe('Wired RPC end-to-end', () => {
  it('project.list returns scanned projects', async () => {
    projectsRoot = mkdtempSync(join(tmpdir(), 'cc-server-projects-'));
    const projDir = join(projectsRoot, '-tmp-x');
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, '01abc.jsonl'),
      `{"timestamp":"2026-04-20T10:00:00Z","content":"hi"}\n`
    );

    dbPath = join(tmpdir(), `cc-server-wired-${Date.now()}.db`);
    db = openDb(dbPath);

    const scanner = new ProjectScanner(projectsRoot);
    const router = new Router();
    router.register('project.list', async () => rpcOk(await scanner.list()));

    handle = await startGateway({ host: '127.0.0.1', port: 0, router });
    const ws = await connect(`ws://127.0.0.1:${handle.port}`);

    const resp = (await rpc(ws, { jsonrpc: '2.0', id: 1, method: 'project.list' })) as { result: { ok: true; data: { projectId: string }[] } };

    expect(resp.result.ok).toBe(true);
    expect(resp.result.data[0]?.projectId).toBe('-tmp-x');

    ws.close();
  });

  it('lock.acquire then lock.release', async () => {
    dbPath = join(tmpdir(), `cc-server-wired-${Date.now()}.db`);
    db = openDb(dbPath);
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();

    const router = new Router();
    handle = await startGateway({ host: '127.0.0.1', port: 0, router });
    const lm = new LockManager({ db, broadcast: (n) => handle!.broadcast(n), ttlSeconds: 30 });
    router.register('lock.acquire', (params, ctx) => {
      const { instanceId } = params as { instanceId: string };
      const result = lm.acquire(instanceId, ctx.clientId);
      if (result.ok) return rpcOk({ expiresAt: result.expiresAt });
      return rpcErr('lock held by other', { owner: result.owner });
    });
    router.register('lock.release', (params, ctx) => {
      const { instanceId } = params as { instanceId: string };
      const result = lm.release(instanceId, ctx.clientId);
      if (result.ok) return rpcOk({});
      return rpcErr('not lock owner');
    });

    const ws = await connect(`ws://127.0.0.1:${handle.port}`);

    const acq = (await rpc(ws, { jsonrpc: '2.0', id: 1, method: 'lock.acquire', params: { instanceId: 'i1' } })) as { result: { ok: true; data: { expiresAt: number } } };
    expect(acq.result.ok).toBe(true);
    expect(acq.result.data.expiresAt).toBeGreaterThan(Date.now());

    const rel = (await rpc(ws, { jsonrpc: '2.0', id: 2, method: 'lock.release', params: { instanceId: 'i1' } })) as { result: { ok: true; data: object } };
    expect(rel.result.ok).toBe(true);

    ws.close();
  });
});
