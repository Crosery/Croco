import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, defaultConfigPath } from './config.js';
import { openDb, type DbHandle } from './db/client.js';
import { Router, RpcError } from './gateway/jsonrpc.js';
import { startGateway } from './gateway/server.js';
import { ProjectScanner } from './project/scanner.js';
import { LockManager } from './lock/manager.js';
import { RunaiBridge } from './runai/bridge.js';
import { SessionManager } from './session/manager.js';
import { rootLogger } from './log.js';
import { rpcOk, rpcErr } from './types.js';

const log = rootLogger;

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RpcError(-32602, `${name} required (string)`);
  }
  return value;
}

async function autoResumeOnStartup(
  db: DbHandle,
  mgr: SessionManager,
  windowMinutes: number
): Promise<void> {
  const cutoff = Date.now() - windowMinutes * 60_000;
  const rows = db
    .prepare("SELECT id, session_id, cwd, model, last_active_at FROM instances WHERE status = 'active'")
    .all() as Array<{ id: string; session_id: string; cwd: string; model: string; last_active_at: number }>;

  for (const row of rows) {
    if (row.last_active_at < cutoff) {
      db.prepare("UPDATE instances SET status = 'dead', pid = NULL WHERE id = ?").run(row.id);
      log.info('marked stale instance dead', { id: row.id });
      continue;
    }
    try {
      await mgr.create({ cwd: row.cwd, model: row.model, resumeFromSessionId: row.session_id });
      db.prepare("UPDATE instances SET status = 'superseded' WHERE id = ?").run(row.id);
      log.info('auto-resumed instance', { oldId: row.id, sessionId: row.session_id });
    } catch (err) {
      log.error('auto-resume failed', { id: row.id, error: err instanceof Error ? err.message : String(err) });
      db.prepare("UPDATE instances SET status = 'dead', pid = NULL WHERE id = ?").run(row.id);
    }
  }
}

async function main(): Promise<void> {
  const cfg = loadConfig(process.env.CC_SERVER_CONFIG ?? defaultConfigPath());
  const db = openDb(cfg.paths.db);

  // Server restart: clear all locks (per spec 6.3)
  db.prepare('DELETE FROM locks').run();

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

  // runai Bridge
  const runai = new RunaiBridge({ runaiBinary: cfg.paths.runai_binary });
  let runaiReady = false;
  runai
    .start()
    .then(() => {
      runaiReady = true;
      log.info('runai bridge ready');
    })
    .catch((err: unknown) => {
      log.error('runai bridge unavailable', { error: err instanceof Error ? err.message : String(err) });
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

  // Session Manager
  const sessionManager = new SessionManager({
    db,
    broadcast: (n, predicate) => handle.broadcast(n, predicate),
    claudeBinary: cfg.paths.claude_binary,
    crashWindowMs: 60_000,
    crashThreshold: cfg.restart.crash_burst_limit,
  });

  router.register('session.list', () => rpcOk(sessionManager.list()));
  router.register('session.create', async (params) => {
    const p = (params ?? {}) as { cwd: unknown; model: unknown; resumeFromSessionId?: string };
    const cwd = requireString(p.cwd, 'cwd');
    const model = requireString(p.model, 'model');
    return rpcOk(await sessionManager.create({ cwd, model, resumeFromSessionId: p.resumeFromSessionId }));
  });
  router.register('session.send', (params) => {
    const p = (params ?? {}) as { instanceId: unknown; content: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    const content = requireString(p.content, 'content');
    sessionManager.send(instanceId, content);
    return rpcOk({});
  });
  router.register('session.kill', (params) => {
    const p = (params ?? {}) as { instanceId: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    sessionManager.kill(instanceId);
    return rpcOk({});
  });
  router.register('session.subscribe', (params, ctx) => {
    const p = (params ?? {}) as { instanceId: unknown; kind?: 'stream' | 'metric' | 'both' };
    const instanceId = requireString(p.instanceId, 'instanceId');
    sessionManager.subscribe(ctx.clientId, instanceId, p.kind ?? 'both');
    return rpcOk({});
  });
  router.register('session.unsubscribe', (params, ctx) => {
    const p = (params ?? {}) as { instanceId: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    sessionManager.unsubscribe(ctx.clientId, instanceId);
    return rpcOk({});
  });

  await autoResumeOnStartup(db, sessionManager, cfg.restart.auto_resume_window_minutes);

  log.info('listening', { url: `ws://${host}:${handle.port}` });
  log.info('db opened', { path: cfg.paths.db });
  log.info('projects root', { path: projectsRoot });

  const shutdown = async (sig: string): Promise<void> => {
    log.info('shutdown signal', { signal: sig });
    lockManager.stop();
    await sessionManager.stopAll();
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
