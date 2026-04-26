import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlinkSync, existsSync } from 'node:fs';
import { openDb, type DbHandle } from '../../../src/db/client.js';
import { LockManager } from '../../../src/lock/manager.js';

let dbPath: string;
let db: DbHandle;
const broadcastCalls: object[] = [];
const broadcast = (n: object): void => {
  broadcastCalls.push(n);
};

beforeEach(() => {
  dbPath = join(tmpdir(), `cc-server-lock-${Date.now()}-${Math.random()}.db`);
  db = openDb(dbPath);
  broadcastCalls.length = 0;
});

afterEach(() => {
  db.close();
  if (existsSync(dbPath)) unlinkSync(dbPath);
});

describe('LockManager', () => {
  it('acquire on free instance returns ok=true with expiresAt', () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();

    const result = lm.acquire('i1', 'client-A');

    expect(result.ok).toBe(true);
    expect(result.expiresAt).toBeGreaterThan(Date.now());
  });

  it('acquire on already-held instance returns ok=false with owner', () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();
    lm.acquire('i1', 'client-A');

    const result = lm.acquire('i1', 'client-B');

    expect(result.ok).toBe(false);
    expect(result.owner).toBe('client-A');
  });

  it('release by owner succeeds', () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();
    lm.acquire('i1', 'client-A');

    const result = lm.release('i1', 'client-A');

    expect(result.ok).toBe(true);
    const next = lm.acquire('i1', 'client-B');
    expect(next.ok).toBe(true);
  });

  it('release by non-owner fails', () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();
    lm.acquire('i1', 'client-A');

    const result = lm.release('i1', 'client-B');

    expect(result.ok).toBe(false);
  });

  it('heartbeat by owner extends expiresAt', async () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();
    const acq = lm.acquire('i1', 'client-A');
    const originalExpiry = acq.expiresAt!;

    await new Promise((r) => setTimeout(r, 10));
    const hb = lm.heartbeat('i1', 'client-A');

    expect(hb.ok).toBe(true);
    expect(hb.expired).toBeUndefined();
    expect(hb.expiresAt!).toBeGreaterThan(originalExpiry);
  });

  it('heartbeat by non-owner fails', () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();
    lm.acquire('i1', 'client-A');

    const result = lm.heartbeat('i1', 'client-B');
    expect(result.ok).toBe(false);
  });

  it('heartbeat after TTL expiry returns expired:true', () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();
    lm.acquire('i1', 'client-A');

    db.prepare('UPDATE locks SET expires_at = ? WHERE instance_id = ?').run(Date.now() - 1000, 'i1');

    const hb = lm.heartbeat('i1', 'client-A');
    expect(hb.ok).toBe(false);
    expect(hb.expired).toBe(true);
  });

  it('release broadcasts lock.changed with owner=null', () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();
    lm.acquire('i1', 'client-A');
    broadcastCalls.length = 0;

    lm.release('i1', 'client-A');

    expect(broadcastCalls).toHaveLength(1);
    expect(broadcastCalls[0]!).toMatchObject({
      method: 'lock.changed',
      params: { instanceId: 'i1', owner: null },
    });
  });

  it('acquire broadcasts lock.changed with owner=clientId', () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();
    lm.acquire('i1', 'client-A');

    expect(broadcastCalls).toHaveLength(1);
    expect(broadcastCalls[0]!).toMatchObject({
      method: 'lock.changed',
      params: { instanceId: 'i1', owner: 'client-A' },
    });
  });

  it('TTL scanner releases expired locks and broadcasts', async () => {
    const lm = new LockManager({ db, broadcast, ttlSeconds: 30 });
    db.prepare("INSERT INTO instances VALUES ('i1', 's1', '/cwd', 'm1', 100, 'active', 0, 0)").run();
    lm.acquire('i1', 'client-A');
    db.prepare('UPDATE locks SET expires_at = ? WHERE instance_id = ?').run(Date.now() - 1000, 'i1');
    broadcastCalls.length = 0;

    lm.startTtlScanner(50);
    await new Promise((r) => setTimeout(r, 100));
    lm.stop();

    expect(broadcastCalls.some((b) => (b as { params?: { owner?: unknown } }).params?.owner === null)).toBe(true);
    const remaining = db.prepare('SELECT * FROM locks WHERE instance_id = ?').get('i1');
    expect(remaining).toBeUndefined();
  });
});
