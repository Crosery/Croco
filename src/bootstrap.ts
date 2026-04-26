import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, defaultConfigPath, type Config } from './config.js';
import { openDb, type DbHandle } from './db/client.js';
import { Router } from './gateway/jsonrpc.js';
import { startGateway, type GatewayHandle } from './gateway/server.js';
import { ProjectScanner } from './project/scanner.js';
import { LockManager } from './lock/manager.js';
import { RunaiBridge } from './runai/bridge.js';
import { SessionManager } from './session/manager.js';
import { MetricParser } from './metric/parser.js';
import { rootLogger } from './log.js';
import { wireRoutes, type Deps } from './wiring.js';

const log = rootLogger;

export interface BootstrapResult {
  cfg: Config;
  db: DbHandle;
  router: Router;
  handle: GatewayHandle;
  scanner: ProjectScanner;
  lockManager: LockManager;
  runai: RunaiBridge;
  sessionManager: SessionManager;
  isRunaiReady: () => boolean;
  metricParser: MetricParser;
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

export async function bootstrap(): Promise<BootstrapResult> {
  const cfg = loadConfig(process.env.CC_SERVER_CONFIG ?? defaultConfigPath());
  const db = openDb(cfg.paths.db);

  // Clear stale state on startup. Locks per spec 6.3. Subscriptions also cleared:
  // there's no signal whether the previous shutdown was graceful, so clearing on
  // every startup prevents stale rows accumulating across hard crashes.
  // Trade-off: clients who were within grace at hard crash lose subscriptions
  // (acceptable — they reconnect and re-subscribe).
  db.prepare('DELETE FROM locks').run();
  db.prepare('DELETE FROM subscriptions').run();

  const router = new Router();

  const host = cfg.listen.address === 'auto' ? '127.0.0.1' : cfg.listen.address;
  let sessionManager: SessionManager | null = null;
  const handle = await startGateway({
    host,
    port: cfg.listen.port,
    router,
    db,
    graceSeconds: cfg.client.grace_seconds,
    onClientExpire: (clientId) => sessionManager?.handleClientExpire(clientId),
  });

  const projectsRoot = join(homedir(), '.claude', 'projects');
  const scanner = new ProjectScanner(projectsRoot);

  const lockManager = new LockManager({
    db,
    broadcast: (n) => handle.broadcast(n),
    ttlSeconds: cfg.lock.ttl_seconds,
  });
  lockManager.startTtlScanner(cfg.lock.scan_interval_ms);

  const runai = new RunaiBridge({ runaiBinary: cfg.paths.runai_binary });
  runai.setBroadcast((n) => handle.broadcast(n));
  runai
    .start()
    .then(() => {
      log.info('runai bridge ready');
    })
    .catch((err: unknown) => {
      log.error('runai bridge unavailable', { error: err instanceof Error ? err.message : String(err) });
    });
  const isRunaiReady = (): boolean => runai.isAlive();

  const metricParser = new MetricParser({
    broadcast: (n, p) => handle.broadcast(n, p),
    getSubscribers: (instanceId, kind) => sessionManager?.getSubscribers(instanceId, kind ?? 'metric') ?? new Set(),
  });

  sessionManager = new SessionManager({
    db,
    broadcast: (n, predicate) => handle.broadcast(n, predicate),
    claudeBinary: cfg.paths.claude_binary,
    crashWindowMs: 60_000,
    crashThreshold: cfg.restart.crash_burst_limit,
    onInstanceCreated: (id, cwd, emitter) => metricParser.attach(id, cwd, emitter),
    onInstanceDead: (id) => metricParser.detach(id),
  });
  const mgr = sessionManager;

  const deps: Deps = { router, scanner, lockManager, runai, sessionManager: mgr, cfg, isRunaiReady, metricParser };
  wireRoutes(deps);

  await autoResumeOnStartup(db, mgr, cfg.restart.auto_resume_window_minutes);

  log.info('listening', { url: `ws://${host}:${handle.port}` });
  log.info('db opened', { path: cfg.paths.db });
  log.info('projects root', { path: projectsRoot });

  return { cfg, db, router, handle, scanner, lockManager, runai, sessionManager: mgr, isRunaiReady, metricParser };
}
