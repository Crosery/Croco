import { Router, RpcError } from './gateway/jsonrpc.js';
import { rpcOk, rpcErr } from './types.js';
import type { Config } from './config.js';
import type { ProjectScanner } from './project/scanner.js';
import type { LockManager } from './lock/manager.js';
import type { RunaiBridge } from './runai/bridge.js';
import type { SessionManager } from './session/manager.js';
import type { MetricParser } from './metric/parser.js';
import { enrichSystemInit, enumerateFromFilesystem } from './project/skill-meta.js';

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
  router.register('session.system_info', (params) => {
    const p = (params ?? {}) as { instanceId?: unknown };
    // when instanceId is provided, return that instance's cache; otherwise
    // fall back to the most recent init from any instance so the command/
    // skill picker has something to show even before the user attaches.
    const init = typeof p.instanceId === 'string'
      ? sessionManager.getSystemInit(p.instanceId)
      : sessionManager.getGlobalSystemInit();
    if (!init) {
      // no instance has emitted system:init yet (cc-server just restarted).
      // fall back to filesystem enumeration so the picker still has items
      // to show — covers ~/.claude/skills + the hardcoded builtin command
      // table. project-local plugin commands come in once a session attaches.
      const fallback = enumerateFromFilesystem();
      return rpcOk({ raw: null, ...fallback, source: 'filesystem' });
    }
    const enriched = enrichSystemInit(init as unknown as { slash_commands?: unknown; skills?: unknown });
    return rpcOk({ raw: init, ...enriched, source: 'init' });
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
    // content can be a plain string OR an array of Anthropic content blocks
    // ({type:'text',text} | {type:'image', source:{...}}). The wire schema
    // is intentionally permissive — sdk-process forwards it as-is into the
    // cli's stream-json stdin.
    const content = p.content;
    if (typeof content !== 'string' && !Array.isArray(content)) {
      throw new RpcError(-32602, 'content must be a string or an array of content blocks');
    }
    // Lock 模型从 attach-time 改为 per-turn (manager 内部维护 currentTurnClientId).
    // 任何 attach 的 client 都能 send, 但同时只允许一个 client turn 进行中. turn
    // 结束 (cli 'result' 事件) 自动释放, 不依赖 client heartbeat. 老的 lock.*
    // RPC 保留为 noop / 兼容路径不再 gate session.send.
    try {
      sessionManager.send(ctx.clientId, instanceId, content);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.startsWith('turn in progress')) {
        throw new RpcError(4030, msg);
      }
      throw e;
    }
    return rpcOk({});
  });
  router.register('session.kill', (params) => {
    const p = (params ?? {}) as { instanceId: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    sessionManager.kill(instanceId);
    return rpcOk({});
  });
  router.register('session.interrupt', (params) => {
    const p = (params ?? {}) as { instanceId: unknown };
    const instanceId = requireString(p.instanceId, 'instanceId');
    sessionManager.interrupt(instanceId);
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
