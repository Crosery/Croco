import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, defaultConfigPath } from './config.js';
import { rootLogger } from './log.js';
const log = rootLogger;
import { openDb } from './db/client.js';
import { Router, RpcError } from './gateway/jsonrpc.js';
import { startGateway } from './gateway/server.js';
import { ProjectScanner } from './project/scanner.js';
import { LockManager } from './lock/manager.js';
import { RunaiBridge } from './runai/bridge.js';
import { rpcOk, rpcErr } from './types.js';

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RpcError(-32602, `${name} required (string)`);
  }
  return value;
}

async function main(): Promise<void> {
  const cfg = loadConfig(process.env.CC_SERVER_CONFIG ?? defaultConfigPath());
  const db = openDb(cfg.paths.db);

  const router = new Router();
  router.register('system.ping', () => rpcOk('pong'));
  router.register('system.status', () => rpcOk({
    uptime: process.uptime(),
    pid: process.pid,
    db: cfg.paths.db,
  }));

  const host = cfg.listen.address === 'auto' ? '127.0.0.1' : cfg.listen.address;
  const handle = await startGateway({ host, port: cfg.listen.port, router });

  // Project Scanner
  const projectsRoot = join(homedir(), '.claude', 'projects');
  const scanner = new ProjectScanner(projectsRoot);
  router.register('project.list', async () => rpcOk(await scanner.list()));
  router.register('project.history', async (params) => {
    const p = (params ?? {}) as { projectId: unknown; limit?: number; offset?: number };
    const projectId = requireString(p.projectId, 'projectId');
    return rpcOk(await scanner.history(projectId, { limit: p.limit, offset: p.offset }));
  });
  router.register('project.transcript', async (params) => {
    const p = (params ?? {}) as { sessionId: unknown; since?: number };
    const sessionId = requireString(p.sessionId, 'sessionId');
    return rpcOk(await scanner.transcript(sessionId, { since: p.since }));
  });

  // Lock Manager
  const lockManager = new LockManager({
    db,
    broadcast: (n) => handle.broadcast(n),
    ttlSeconds: cfg.lock.ttl_seconds,
  });
  lockManager.startTtlScanner(cfg.lock.scan_interval_ms);
  router.register('lock.acquire', (params, ctx) => {
    const p = (params ?? {}) as { instanceId: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    const result = lockManager.acquire(instanceId, ctx.clientId);
    if (result.ok) return rpcOk({ expiresAt: result.expiresAt });
    return rpcErr('lock held by other', { owner: result.owner });
  });
  router.register('lock.release', (params, ctx) => {
    const p = (params ?? {}) as { instanceId: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    const result = lockManager.release(instanceId, ctx.clientId);
    if (result.ok) return rpcOk({});
    return rpcErr('not lock owner');
  });
  router.register('lock.heartbeat', (params, ctx) => {
    const p = (params ?? {}) as { instanceId: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    const result = lockManager.heartbeat(instanceId, ctx.clientId);
    if (result.ok) return rpcOk({ expiresAt: result.expiresAt });
    if (result.expired) return rpcErr('lock expired', { expired: true });
    return rpcErr('not lock owner');
  });

  // runai Bridge — start asynchronously; failure does not crash server
  const runai = new RunaiBridge({ runaiBinary: cfg.paths.runai_binary });
  let runaiReady = false;
  runai
    .start()
    .then(() => {
      runaiReady = true;
      log.info('runai bridge ready');
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      log.error('runai bridge unavailable', { error: msg });
    });
  router.register('runai.tools', async () => {
    if (!runaiReady) return rpcErr('runai unavailable');
    return rpcOk(await runai.tools());
  });
  router.register('runai.call', async (params) => {
    if (!runaiReady) return rpcErr('runai unavailable');
    const p = (params ?? {}) as { tool: unknown; args: unknown };
    const tool = requireString(p.tool, 'tool');
    return rpcOk(await runai.call(tool, p.args));
  });

  log.info('listening', { url: `ws://${host}:${handle.port}` });
  log.info('db opened', { path: cfg.paths.db });
  log.info('projects root', { path: projectsRoot });

  const shutdown = async (sig: string): Promise<void> => {
    log.info('shutdown signal', { signal: sig });
    lockManager.stop();
    await runai.stop().catch(() => {});
    try {
      await handle.close();
    } finally {
      db.close();
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  log.error('fatal', { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
