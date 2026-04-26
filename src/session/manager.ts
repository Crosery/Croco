import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { DbHandle } from '../db/client.js';
import { rootLogger } from '../log.js';
import { SdkProcess } from './sdk-process.js';
import { CrashTracker } from './crash-tracker.js';
import type { CreateInstanceOpts, InstanceMeta, SdkMessage, SdkExit } from './types.js';

const log = rootLogger.child('session.mgr');

export interface SessionManagerOpts {
  db: DbHandle;
  broadcast: (notification: object, predicate?: (clientId: string) => boolean) => void;
  claudeBinary: string;
  crashWindowMs: number;
  crashThreshold: number;
}

interface InstanceState {
  id: string;
  sessionId: string;
  cwd: string;
  model: string;
  process: SdkProcess;
  crashTracker: CrashTracker;
  status: 'active' | 'dead' | 'superseded';
  createdAt: number;
  lastActiveAt: number;
  killedByUser: boolean;
}

export class SessionManager {
  private instances = new Map<string, InstanceState>();
  private shuttingDown = false;

  constructor(private readonly opts: SessionManagerOpts) {}

  list(): InstanceMeta[] {
    const rows = this.opts.db
      .prepare('SELECT * FROM instances ORDER BY last_active_at DESC')
      .all() as Array<{
        id: string;
        session_id: string;
        cwd: string;
        model: string;
        pid: number | null;
        status: 'active' | 'dead' | 'superseded';
        created_at: number;
        last_active_at: number;
      }>;
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      cwd: r.cwd,
      model: r.model,
      pid: r.pid,
      status: r.status,
      createdAt: r.created_at,
      lastActiveAt: r.last_active_at,
    }));
  }

  async create(opts: CreateInstanceOpts): Promise<InstanceMeta> {
    const id = randomUUID();
    const now = Date.now();
    const sessionId = opts.resumeFromSessionId ?? id;

    const proc = new SdkProcess({
      binary: this.opts.claudeBinary,
      cwd: opts.cwd,
      model: opts.model,
      resumeFromSessionId: opts.resumeFromSessionId,
    });

    const state: InstanceState = {
      id,
      sessionId,
      cwd: opts.cwd,
      model: opts.model,
      process: proc,
      crashTracker: new CrashTracker(this.opts.crashWindowMs, this.opts.crashThreshold),
      status: 'active',
      createdAt: now,
      lastActiveAt: now,
      killedByUser: false,
    };

    mkdirSync(opts.cwd, { recursive: true });

    this.instances.set(id, state);
    this.attachListeners(state);
    proc.start();

    this.opts.db
      .prepare(
        'INSERT INTO instances (id, session_id, cwd, model, pid, status, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, sessionId, opts.cwd, opts.model, proc.pid(), 'active', now, now);

    log.info('instance created', { id, cwd: opts.cwd, model: opts.model });

    this.broadcastLifecycle(id, 'active');
    return this.toMeta(state);
  }

  send(instanceId: string, content: string): void {
    const state = this.instances.get(instanceId);
    if (!state || state.status !== 'active') {
      throw new Error(`instance not running: ${instanceId}`);
    }
    state.process.send(content);
    state.lastActiveAt = Date.now();
    this.opts.db
      .prepare('UPDATE instances SET last_active_at = ? WHERE id = ?')
      .run(state.lastActiveAt, instanceId);
  }

  kill(instanceId: string): void {
    const state = this.instances.get(instanceId);
    if (!state) return;
    state.killedByUser = true;
    state.process.kill('SIGTERM');
  }

  subscribe(clientId: string, instanceId: string, kind: 'stream' | 'metric' | 'both'): void {
    this.opts.db
      .prepare(
        'INSERT OR REPLACE INTO subscriptions (client_id, instance_id, kind) VALUES (?, ?, ?)'
      )
      .run(clientId, instanceId, kind);
  }

  unsubscribe(clientId: string, instanceId: string): void {
    this.opts.db
      .prepare('DELETE FROM subscriptions WHERE client_id = ? AND instance_id = ?')
      .run(clientId, instanceId);
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    for (const state of this.instances.values()) {
      state.killedByUser = true;
      state.process.kill('SIGTERM');
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  private attachListeners(state: InstanceState): void {
    state.process.on('message', (msg: SdkMessage) => this.handleMessage(state, msg));
    state.process.on('exit', (info: SdkExit) => this.handleExit(state, info));
    state.process.on('error', (err: Error) => {
      log.error('process error', { id: state.id, error: err.message });
    });
  }

  private handleMessage(state: InstanceState, msg: SdkMessage): void {
    state.lastActiveAt = Date.now();

    if (msg.type === 'system' && msg['subtype'] === 'init') {
      const sid = msg['session_id'];
      if (typeof sid === 'string') {
        state.sessionId = sid;
        this.opts.db
          .prepare('UPDATE instances SET session_id = ?, last_active_at = ? WHERE id = ?')
          .run(sid, state.lastActiveAt, state.id);
      }
    }

    // v1 simplification: forward all assistant/user messages as stream.delta
    // (tool_use blocks are embedded in assistant message.content[]; granular
    //  stream.tool_use extraction is deferred to Plan 4 MetricParser).
    let method: string | null = null;
    if (msg.type === 'assistant' || msg.type === 'user') method = 'stream.delta';
    else if (msg.type === 'result') method = 'stream.complete';

    if (method) {
      this.broadcastToSubscribers(state.id, 'stream', {
        jsonrpc: '2.0',
        method,
        params: { instanceId: state.id, message: msg },
      });
    }
  }

  private handleExit(state: InstanceState, info: SdkExit): void {
    log.info('process exit', { id: state.id, code: info.code, signal: info.signal, killedByUser: state.killedByUser });

    if (this.shuttingDown) {
      log.debug('ignoring exit during shutdown', { id: state.id });
      return;
    }

    if (state.killedByUser) {
      this.markDead(state, 'killed');
      return;
    }

    state.crashTracker.record();
    if (state.crashTracker.shouldStop()) {
      log.error('crash threshold reached, giving up', { id: state.id });
      this.markDead(state, 'crash-threshold');
      return;
    }

    log.warn('crash detected, restarting', { id: state.id });
    this.restart(state);
  }

  private restart(state: InstanceState): void {
    const newProc = new SdkProcess({
      binary: this.opts.claudeBinary,
      cwd: state.cwd,
      model: state.model,
      resumeFromSessionId: state.sessionId !== state.id ? state.sessionId : undefined,
    });
    state.process = newProc;
    this.attachListeners(state);
    newProc.start();
    this.opts.db
      .prepare('UPDATE instances SET pid = ?, last_active_at = ? WHERE id = ?')
      .run(newProc.pid(), Date.now(), state.id);
    this.broadcastLifecycle(state.id, 'active', { reason: 'restarted' });
  }

  private markDead(state: InstanceState, reason: string): void {
    state.status = 'dead';
    this.opts.db
      .prepare('UPDATE instances SET status = ?, pid = NULL WHERE id = ?')
      .run('dead', state.id);
    this.broadcastLifecycle(state.id, 'dead', { reason });
  }

  private broadcastLifecycle(instanceId: string, status: string, extra?: Record<string, unknown>): void {
    this.opts.broadcast({
      jsonrpc: '2.0',
      method: 'session.lifecycle',
      params: { instanceId, status, ...extra },
    });
  }

  private broadcastToSubscribers(
    instanceId: string,
    kind: 'stream' | 'metric',
    notification: object
  ): void {
    const rows = this.opts.db
      .prepare(
        `SELECT client_id FROM subscriptions WHERE instance_id = ? AND (kind = ? OR kind = 'both')`
      )
      .all(instanceId, kind) as Array<{ client_id: string }>;
    const ids = new Set(rows.map((r) => r.client_id));
    if (ids.size === 0) return;
    this.opts.broadcast(notification, (clientId) => ids.has(clientId));
  }

  private toMeta(state: InstanceState): InstanceMeta {
    return {
      id: state.id,
      sessionId: state.sessionId,
      cwd: state.cwd,
      model: state.model,
      pid: state.process.pid(),
      status: state.status,
      createdAt: state.createdAt,
      lastActiveAt: state.lastActiveAt,
    };
  }
}
