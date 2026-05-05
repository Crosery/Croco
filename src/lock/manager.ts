import type { DbHandle } from '../db/client.js';
import { rootLogger } from '../log.js';
const log = rootLogger.child('lock');

export interface AcquireResult {
  ok: boolean;
  owner?: string;
  expiresAt?: number;
}

export interface ReleaseResult {
  ok: boolean;
}

export interface HeartbeatResult {
  ok: boolean;
  expired?: boolean;
  expiresAt?: number;
}

export interface LockManagerOpts {
  db: DbHandle;
  broadcast: (notification: object) => void;
  ttlSeconds: number;
}

interface LockRow {
  instance_id: string;
  client_id: string;
  acquired_at: number;
  expires_at: number;
}

export class LockManager {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: LockManagerOpts) {}

  acquire(instanceId: string, clientId: string): AcquireResult {
    const now = Date.now();
    const existing = this.opts.db
      .prepare('SELECT * FROM locks WHERE instance_id = ?')
      .get(instanceId) as LockRow | undefined;

    // only reject when a different client holds an unexpired lock; same-client
    // re-acquire is idempotent renewal so a page reload (which keeps clientId
    // in localStorage) doesn't fail with "held by other" until the old lock
    // TTL expires.
    if (existing && existing.expires_at > now && existing.client_id !== clientId) {
      return { ok: false, owner: existing.client_id };
    }

    const expiresAt = now + this.opts.ttlSeconds * 1000;
    if (existing) {
      this.opts.db
        .prepare('UPDATE locks SET client_id=?, acquired_at=?, expires_at=? WHERE instance_id=?')
        .run(clientId, now, expiresAt, instanceId);
    } else {
      this.opts.db
        .prepare('INSERT INTO locks (instance_id, client_id, acquired_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(instanceId, clientId, now, expiresAt);
    }

    this.broadcastChange(instanceId, clientId);
    return { ok: true, expiresAt };
  }

  // Release every lock held by a given client. Called from the gateway's
  // grace-timer expiration so a fully-disconnected client doesn't pin
  // instances under a stale lock until the TTL sweeper kicks in.
  releaseAllForClient(clientId: string): string[] {
    const rows = this.opts.db
      .prepare('SELECT instance_id FROM locks WHERE client_id = ?')
      .all(clientId) as Array<{ instance_id: string }>;
    if (rows.length === 0) return [];
    this.opts.db.prepare('DELETE FROM locks WHERE client_id = ?').run(clientId);
    for (const r of rows) this.broadcastChange(r.instance_id, null);
    return rows.map((r) => r.instance_id);
  }

  release(instanceId: string, clientId: string): ReleaseResult {
    const existing = this.opts.db
      .prepare('SELECT * FROM locks WHERE instance_id = ?')
      .get(instanceId) as LockRow | undefined;
    if (!existing || existing.client_id !== clientId) return { ok: false };

    this.opts.db.prepare('DELETE FROM locks WHERE instance_id = ?').run(instanceId);
    this.broadcastChange(instanceId, null);
    return { ok: true };
  }

  heartbeat(instanceId: string, clientId: string): HeartbeatResult {
    const now = Date.now();
    const existing = this.opts.db
      .prepare('SELECT * FROM locks WHERE instance_id = ?')
      .get(instanceId) as LockRow | undefined;

    if (!existing || existing.client_id !== clientId) return { ok: false };
    if (existing.expires_at <= now) {
      this.opts.db.prepare('DELETE FROM locks WHERE instance_id = ?').run(instanceId);
      this.broadcastChange(instanceId, null);
      return { ok: false, expired: true };
    }

    const expiresAt = now + this.opts.ttlSeconds * 1000;
    this.opts.db.prepare('UPDATE locks SET expires_at = ? WHERE instance_id = ?').run(expiresAt, instanceId);
    return { ok: true, expiresAt };
  }

  getOwner(instanceId: string): string | null {
    const now = Date.now();
    const row = this.opts.db
      .prepare('SELECT client_id, expires_at FROM locks WHERE instance_id = ?')
      .get(instanceId) as { client_id: string; expires_at: number } | undefined;
    if (!row) return null;
    if (row.expires_at <= now) return null;
    return row.client_id;
  }

  startTtlScanner(intervalMs: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweepExpired(), intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private sweepExpired(): void {
    const now = Date.now();
    const expired = this.opts.db
      .prepare('SELECT * FROM locks WHERE expires_at <= ?')
      .all(now) as LockRow[];
    if (expired.length === 0) return;
    this.opts.db.prepare('DELETE FROM locks WHERE expires_at <= ?').run(now);
    for (const row of expired) this.broadcastChange(row.instance_id, null);
  }

  private broadcastChange(instanceId: string, owner: string | null): void {
    try {
      this.opts.broadcast({
        jsonrpc: '2.0',
        method: 'lock.changed',
        params: { instanceId, owner },
      });
    } catch (err) {
      log.error('broadcast failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
