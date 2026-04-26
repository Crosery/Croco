import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, defaultConfigPath } from './config.js';
import { openDb } from './db/client.js';
import { Router } from './gateway/jsonrpc.js';
import { startGateway } from './gateway/server.js';
import { ProjectScanner } from './project/scanner.js';
import { LockManager } from './lock/manager.js';
import { RunaiBridge } from './runai/bridge.js';

async function main(): Promise<void> {
  const cfg = loadConfig(process.env.CC_SERVER_CONFIG ?? defaultConfigPath());
  const db = openDb(cfg.paths.db);

  const router = new Router();
  router.register('system.ping', () => 'pong');
  router.register('system.status', () => ({
    uptime: process.uptime(),
    pid: process.pid,
    db: cfg.paths.db,
  }));

  const host = cfg.listen.address === 'auto' ? '127.0.0.1' : cfg.listen.address;
  const handle = await startGateway({ host, port: cfg.listen.port, router });

  // Project Scanner
  const projectsRoot = join(homedir(), '.claude', 'projects');
  const scanner = new ProjectScanner(projectsRoot);
  router.register('project.list', () => scanner.list());
  router.register('project.history', (params) => {
    const { projectId, limit, offset } = (params ?? {}) as { projectId: string; limit?: number; offset?: number };
    return scanner.history(projectId, { limit, offset });
  });
  router.register('project.transcript', (params) => {
    const { sessionId, since } = (params ?? {}) as { sessionId: string; since?: number };
    return scanner.transcript(sessionId, { since });
  });

  // Lock Manager
  const lockManager = new LockManager({
    db,
    broadcast: (n) => handle.broadcast(n),
    ttlSeconds: cfg.lock.ttl_seconds,
  });
  lockManager.startTtlScanner(5000);
  router.register('lock.acquire', (params, ctx) => {
    const { instanceId } = (params ?? {}) as { instanceId: string };
    return lockManager.acquire(instanceId, ctx.clientId);
  });
  router.register('lock.release', (params, ctx) => {
    const { instanceId } = (params ?? {}) as { instanceId: string };
    return lockManager.release(instanceId, ctx.clientId);
  });
  router.register('lock.heartbeat', (params, ctx) => {
    const { instanceId } = (params ?? {}) as { instanceId: string };
    return lockManager.heartbeat(instanceId, ctx.clientId);
  });

  // runai Bridge — start asynchronously; failure does not crash server
  const runai = new RunaiBridge({ runaiBinary: cfg.paths.runai_binary });
  let runaiReady = false;
  runai
    .start()
    .then(() => {
      runaiReady = true;
      console.log('[cc-server] runai bridge ready');
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[cc-server] runai bridge unavailable:', msg);
    });
  router.register('runai.tools', async () => {
    if (!runaiReady) return { ok: false, reason: 'runai unavailable' };
    return runai.tools();
  });
  router.register('runai.call', async (params) => {
    if (!runaiReady) return { ok: false, reason: 'runai unavailable' };
    const { tool, args } = (params ?? {}) as { tool: string; args: unknown };
    return runai.call(tool, args);
  });

  console.log(`[cc-server] listening on ws://${host}:${handle.port}`);
  console.log(`[cc-server] db: ${cfg.paths.db}`);
  console.log(`[cc-server] projects: ${projectsRoot}`);

  const shutdown = async (sig: string): Promise<void> => {
    console.log(`[cc-server] received ${sig}, shutting down`);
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
  console.error('[cc-server] fatal:', e);
  process.exit(1);
});
