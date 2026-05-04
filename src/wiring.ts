import { Router, RpcError } from './gateway/jsonrpc.js';
import { rpcOk, rpcErr } from './types.js';
import type { Config } from './config.js';
import type { ProjectScanner } from './project/scanner.js';
import type { LockManager } from './lock/manager.js';
import type { RunaiBridge } from './runai/bridge.js';
import type { SessionManager } from './session/manager.js';
import type { MetricParser } from './metric/parser.js';

export interface Deps {
  router: Router;
  scanner: ProjectScanner;
  lockManager: LockManager;
  runai: RunaiBridge;
  sessionManager: SessionManager;
  cfg: Config;
  isRunaiReady: () => boolean;
  metricParser: MetricParser;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RpcError(-32602, `${name} required (string)`);
  }
  return value;
}

export function wireRoutes(deps: Deps): void {
  const { router, scanner, lockManager, runai, sessionManager, cfg, isRunaiReady, metricParser } = deps;

  router.register('system.ping', () => rpcOk('pong'));
  router.register('system.status', () => rpcOk({
    uptime: process.uptime(),
    pid: process.pid,
    db: cfg.paths.db,
  }));

  router.register('project.list', async () => rpcOk(await scanner.list()));
  router.register('project.history', async (params) => {
    const p = (params ?? {}) as { projectId: unknown; limit?: number; offset?: number };
    const projectId = requireString(p.projectId, 'projectId');
    return rpcOk(await scanner.history(projectId, { limit: p.limit, offset: p.offset }));
  });
  router.register('project.sessions_all', async (params) => {
    const p = (params ?? {}) as { limit?: number; offset?: number };
    return rpcOk(await scanner.listAllSessions({ limit: p.limit, offset: p.offset }));
  });
  router.register('project.transcript', async (params) => {
    const p = (params ?? {}) as { sessionId: unknown; since?: number };
    const sessionId = requireString(p.sessionId, 'sessionId');
    return rpcOk(await scanner.transcript(sessionId, { since: p.since }));
  });
  router.register('project.transcript_structured', async (params) => {
    const p = (params ?? {}) as { sessionId: unknown };
    const sessionId = requireString(p.sessionId, 'sessionId');
    return rpcOk(await scanner.transcriptStructured(sessionId));
  });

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

  router.register('runai.tools', async () => {
    if (!isRunaiReady()) return rpcErr('runai unavailable');
    return rpcOk(await runai.tools());
  });
  router.register('runai.call', async (params) => {
    if (!isRunaiReady()) return rpcErr('runai unavailable');
    const p = (params ?? {}) as { tool: unknown; args: unknown };
    const tool = requireString(p.tool, 'tool');
    return rpcOk(await runai.call(tool, p.args));
  });

  router.register('session.list', (params) => {
    const p = (params ?? {}) as { includeAll?: boolean };
    return rpcOk(sessionManager.list({ includeAll: p.includeAll }));
  });
  router.register('session.create', async (params) => {
    const p = (params ?? {}) as { cwd: unknown; model: unknown; resumeFromSessionId?: string };
    const cwd = requireString(p.cwd, 'cwd');
    const model = requireString(p.model, 'model');
    return rpcOk(await sessionManager.create({ cwd, model, resumeFromSessionId: p.resumeFromSessionId }));
  });
  router.register('session.send', (params, ctx) => {
    const p = (params ?? {}) as { instanceId: unknown; content: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    const content = requireString(p.content, 'content');
    const owner = lockManager.getOwner(instanceId);
    if (owner !== ctx.clientId) {
      throw new RpcError(4030, 'must hold lock to send');
    }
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

  router.register('metric.snapshot', (params) => {
    const p = (params ?? {}) as { instanceId: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    const snap = metricParser.snapshot(instanceId);
    if (!snap) return rpcErr('instance not found');
    return rpcOk(snap);
  });
}
