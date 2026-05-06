import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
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
  onInstanceCreated?: (instanceId: string, cwd: string, emitter: EventEmitter) => void;
  onInstanceDead?: (instanceId: string) => void;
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
  // Per-turn 锁: 哪个 clientId 当前正在 turn 中. send 时 set, 'result' 事件
  // (turn 结束) 或 process exit 时清. 其他 clientId 在此期间 send 会被拒.
  // 多端浏览不抢锁 (没有 attach-time lock), 只在 send 时争 turn.
  currentTurnClientId: string | null;
}

export class SessionManager {
  private instances = new Map<string, InstanceState>();
  private shuttingDown = false;
  private subscribersByInstance = new Map<string, Map<string, 'stream' | 'metric' | 'both'>>();
  // Cache the most recent system:init payload per instance. Used by the
  // session.system_info RPC so a freshly-attached web client can render
  // commands/skills immediately without waiting for the next turn to
  // re-emit init.
  private latestSystemInit = new Map<string, SdkMessage>();
  // Last system:init seen across any instance — fallback for clients that
  // haven't attached anything yet (so the command/skill picker can still
  // show items).
  private globalSystemInit: SdkMessage | null = null;

  constructor(private readonly opts: SessionManagerOpts) {
    // Rehydrate subscribers cache from DB so broadcast is consistent across server restarts
    const rows = this.opts.db
      .prepare('SELECT client_id, instance_id, kind FROM subscriptions')
      .all() as Array<{ client_id: string; instance_id: string; kind: 'stream' | 'metric' | 'both' }>;
    for (const r of rows) {
      let inner = this.subscribersByInstance.get(r.instance_id);
      if (!inner) {
        inner = new Map();
        this.subscribersByInstance.set(r.instance_id, inner);
      }
      inner.set(r.client_id, r.kind);
    }
  }

  list(opts: { includeAll?: boolean } = {}): InstanceMeta[] {
    const sql = opts.includeAll
      ? 'SELECT * FROM instances ORDER BY last_active_at DESC'
      : "SELECT * FROM instances WHERE status = 'active' ORDER BY last_active_at DESC";
    const rows = this.opts.db.prepare(sql).all() as Array<{
      id: string;
      session_id: string;
      cwd: string;
      model: string;
      pid: number | null;
      status: 'active' | 'dead' | 'superseded';
      created_at: number;
      last_active_at: number;
    }>;
    return rows.map((r) => {
      const liveState = this.instances.get(r.id);
      return {
        id: r.id,
        sessionId: r.session_id,
        cwd: r.cwd,
        model: r.model,
        pid: r.pid,
        status: r.status,
        createdAt: r.created_at,
        lastActiveAt: r.last_active_at,
        // dead instance 不在 this.instances Map 里, 默认 inTurn=false
        inTurn: liveState?.currentTurnClientId != null,
        currentTurnClientId: liveState?.currentTurnClientId ?? null,
      };
    });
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
      currentTurnClientId: null,
    };

    this.instances.set(id, state);
    this.attachListeners(state);
    proc.start();
    this.opts.onInstanceCreated?.(id, opts.cwd, proc);

    this.opts.db
      .prepare(
        'INSERT INTO instances (id, session_id, cwd, model, pid, status, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, sessionId, opts.cwd, opts.model, proc.pid(), 'active', now, now);

    log.info('instance created', { id, cwd: opts.cwd, model: opts.model });

    this.broadcastLifecycle(id, 'active');
    return this.toMeta(state);
  }

  inTurn(instanceId: string): boolean {
    return this.instances.get(instanceId)?.currentTurnClientId != null;
  }

  send(clientId: string, instanceId: string, content: string | unknown[]): void {
    const state = this.instances.get(instanceId);
    if (!state || state.status !== 'active') {
      throw new Error(`instance not running: ${instanceId}`);
    }
    // Per-turn lock: 同一 instance turn 中只能一个 client 推 stdin. 其他 client
    // 浏览 stream 不受影响 (subscribe 不抢锁). turn 结束 (handleMessage 收到
    // 'result') 或进程退出 (handleExit) 时自动清. 自己 (同 clientId) 重复 send
    // 不冲突: 实际场景是 cli 一个 turn 内只接一条 user message, 但允许同 client
    // 抢自己的 turn 防御性设计.
    if (state.currentTurnClientId && state.currentTurnClientId !== clientId) {
      throw new Error('turn in progress: another client is using this session');
    }
    const wasIdle = state.currentTurnClientId == null;
    state.currentTurnClientId = clientId;
    if (wasIdle) this.broadcastTurn(instanceId, 'busy', clientId);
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

  // 给 cli 子进程发 SIGINT, 等价于在终端按 ctrl+C: 让 claude 中断当前 turn 但
  // 进程不退出, 下一条 stdin user message 仍会被处理. 不 set killedByUser, 这
  // 不是用户想 kill 整个 instance. 如果某些 cli 版本对 SIGINT 行为是 exit, 会
  // 落到普通 process exit 路径, bootstrap 的 auto-resume 会拉起新进程 + resume
  // 同 sessionId, 用户感觉是中断之后等一下能继续.
  interrupt(instanceId: string): void {
    const state = this.instances.get(instanceId);
    if (!state || state.status !== 'active') {
      throw new Error(`instance not running: ${instanceId}`);
    }
    state.process.kill('SIGINT');
  }

  subscribe(clientId: string, instanceId: string, kind: 'stream' | 'metric' | 'both'): void {
    this.opts.db
      .prepare('INSERT OR REPLACE INTO subscriptions (client_id, instance_id, kind) VALUES (?, ?, ?)')
      .run(clientId, instanceId, kind);
    let inner = this.subscribersByInstance.get(instanceId);
    if (!inner) {
      inner = new Map();
      this.subscribersByInstance.set(instanceId, inner);
    }
    inner.set(clientId, kind);
  }

  unsubscribe(clientId: string, instanceId: string): void {
    this.opts.db
      .prepare('DELETE FROM subscriptions WHERE client_id = ? AND instance_id = ?')
      .run(clientId, instanceId);
    this.subscribersByInstance.get(instanceId)?.delete(clientId);
  }

  handleClientExpire(clientId: string): void {
    for (const subs of this.subscribersByInstance.values()) {
      subs.delete(clientId);
    }
  }

  getSystemInit(instanceId: string): SdkMessage | null {
    return this.latestSystemInit.get(instanceId) ?? null;
  }

  // any-instance fallback for picker UI when the client isn't attached yet
  getGlobalSystemInit(): SdkMessage | null {
    return this.globalSystemInit;
  }

  getSubscribers(instanceId: string, kind: 'stream' | 'metric'): Set<string> {
    const subs = this.subscribersByInstance.get(instanceId);
    if (!subs) return new Set();
    const ids = new Set<string>();
    for (const [clientId, k] of subs) {
      if (k === kind || k === 'both') ids.add(clientId);
    }
    return ids;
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
      // cache the latest init payload — clients that attach mid-session
      // (or after the first turn already streamed past) need a way to pull
      // slash_commands / skills / tools without waiting for the next turn.
      this.latestSystemInit.set(state.id, msg);
      this.globalSystemInit = msg;
      const sid = msg['session_id'];
      if (typeof sid === 'string' && sid !== state.sessionId) {
        state.sessionId = sid;
        this.opts.db
          .prepare('UPDATE instances SET session_id = ?, last_active_at = ? WHERE id = ?')
          .run(sid, state.lastActiveAt, state.id);
        // notify clients so sidebar can pick up the cli-assigned session id
        // (needed for transcript_structured to find the right jsonl)
        this.broadcastLifecycle(state.id, 'active', { reason: 'session-id-updated', sessionId: sid });
      }
    }

    // Forward as stream.delta:
    //   - assistant / user (message-level snapshots)
    //   - stream_event (token-level partial: message_start, content_block_*,
    //     message_stop) emitted when --include-partial-messages is set
    //   - system (subtype: init carries slash_commands / skills / tools, etc;
    //     emitted at the start of every turn — clients should cache once)
    // Forward as stream.complete:
    //   - result (turn-end, with usage/cost/duration)
    // 'result' = turn end. 清 per-turn lock 让其他 client 的 send 能跑, 同时
    // broadcast session.turn idle 让所有 client 切回 idle 状态.
    if (msg.type === 'result' && state.currentTurnClientId != null) {
      state.currentTurnClientId = null;
      this.broadcastTurn(state.id, 'idle');
    }

    let method: string | null = null;
    if (msg.type === 'assistant' || msg.type === 'user' || msg.type === 'stream_event' || msg.type === 'system') method = 'stream.delta';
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
    // 进程死亡释放 turn lock, 否则没活着的 cli 还占着 turn 让所有 client 都被拒
    if (state.currentTurnClientId != null) {
      state.currentTurnClientId = null;
      this.broadcastTurn(state.id, 'idle');
    }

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
    this.opts.onInstanceDead?.(state.id);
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
    const subs = this.subscribersByInstance.get(instanceId);
    if (!subs || subs.size === 0) return;
    const ids = new Set<string>();
    for (const [clientId, subKind] of subs) {
      if (subKind === kind || subKind === 'both') ids.add(clientId);
    }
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
      inTurn: state.currentTurnClientId != null,
      currentTurnClientId: state.currentTurnClientId,
    };
  }

  // turn 状态翻转时 broadcast 给所有订阅者. 多端 client 据此实时切换中断按钮 /
  // sidebar 动效. claim 时 sender clientId 也带上让发起端区分自己 vs 别人.
  private broadcastTurn(instanceId: string, status: 'busy' | 'idle', clientId?: string | null): void {
    this.opts.broadcast({
      jsonrpc: '2.0',
      method: 'session.turn',
      params: { instanceId, status, clientId: clientId ?? null },
    });
  }
}
