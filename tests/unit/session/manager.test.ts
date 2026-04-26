import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { unlinkSync, existsSync } from 'node:fs';
import { openDb, type DbHandle } from '../../../src/db/client.js';
import { SessionManager } from '../../../src/session/manager.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_NORMAL = join(__dirname, '../../fixtures/fake-claude/claude-normal.sh');
const FAKE_CRASH = join(__dirname, '../../fixtures/fake-claude/claude-crash.sh');

let dbPath: string;
let db: DbHandle | undefined;
let mgr: SessionManager | undefined;
let broadcasts: object[] = [];

beforeEach(() => {
  dbPath = join(tmpdir(), `cc-server-mgr-${Date.now()}-${Math.random()}.db`);
  db = openDb(dbPath);
  broadcasts = [];
});

afterEach(async () => {
  await mgr?.stopAll();
  mgr = undefined;
  db?.close();
  db = undefined;
  if (existsSync(dbPath)) unlinkSync(dbPath);
});

function makeManager(binary: string = FAKE_NORMAL): SessionManager {
  mgr = new SessionManager({
    db: db!,
    broadcast: (n) => broadcasts.push(n),
    claudeBinary: binary,
    crashWindowMs: 60_000,
    crashThreshold: 3,
  });
  return mgr;
}

describe('SessionManager', () => {
  it('create() spawns process and inserts instances row', async () => {
    const m = makeManager();
    const meta = await m.create({ cwd: '/tmp', model: 'claude-test' });

    expect(meta.id).toBeDefined();
    expect(meta.cwd).toBe('/tmp');
    expect(meta.model).toBe('claude-test');
    expect(meta.status).toBe('active');

    const row = db!.prepare('SELECT * FROM instances WHERE id = ?').get(meta.id);
    expect(row).toBeDefined();
  });

  it('list() returns all instances ordered by lastActiveAt desc', async () => {
    const m = makeManager();
    const a = await m.create({ cwd: '/tmp', model: 'm' });
    // Wait long enough for a's fake-claude init message to be processed and written to DB
    await new Promise((r) => setTimeout(r, 50));
    const b = await m.create({ cwd: '/tmp', model: 'm' });
    // Wait for b's init message to be processed too, then verify ordering
    await new Promise((r) => setTimeout(r, 50));

    const list = m.list({ includeAll: true });
    expect(list[0]!.id).toBe(b.id);
    expect(list[1]!.id).toBe(a.id);
  });

  it('send() writes to stdin and broadcasts stream events to subscribers', async () => {
    const m = makeManager();
    const meta = await m.create({ cwd: '/tmp', model: 'm' });
    m.subscribe('client-A', meta.id, 'stream');

    await new Promise((r) => setTimeout(r, 50));
    broadcasts.length = 0;

    m.send(meta.id, 'hello');
    await new Promise((r) => setTimeout(r, 200));

    const streamEvents = broadcasts.filter(
      (b) => (b as { method?: string }).method === 'stream.delta' ||
             (b as { method?: string }).method === 'stream.complete'
    );
    expect(streamEvents.length).toBeGreaterThan(0);
  });

  it('send() throws for unknown instanceId', async () => {
    const m = makeManager();
    expect(() => m.send('nonexistent', 'hi')).toThrow();
  });

  it('kill() sends SIGTERM and marks status=dead', async () => {
    const m = makeManager();
    const meta = await m.create({ cwd: '/tmp', model: 'm' });
    await new Promise((r) => setTimeout(r, 50));

    m.kill(meta.id);
    await new Promise((r) => setTimeout(r, 100));

    const row = db!.prepare('SELECT status FROM instances WHERE id = ?').get(meta.id) as { status: string };
    expect(row.status).toBe('dead');
  });

  it('subscribe() inserts subscription row', async () => {
    const m = makeManager();
    const meta = await m.create({ cwd: '/tmp', model: 'm' });
    m.subscribe('client-X', meta.id, 'both');

    const sub = db!.prepare('SELECT kind FROM subscriptions WHERE client_id=? AND instance_id=?').get('client-X', meta.id) as { kind: string };
    expect(sub.kind).toBe('both');
  });

  it('unsubscribe() removes subscription row', async () => {
    const m = makeManager();
    const meta = await m.create({ cwd: '/tmp', model: 'm' });
    m.subscribe('client-X', meta.id, 'stream');
    m.unsubscribe('client-X', meta.id);

    const sub = db!.prepare('SELECT * FROM subscriptions WHERE client_id=? AND instance_id=?').get('client-X', meta.id);
    expect(sub).toBeUndefined();
  });

  it('crashed instance auto-restarts up to threshold then stops', async () => {
    const m = makeManager(FAKE_CRASH);
    const meta = await m.create({ cwd: '/tmp', model: 'm' });

    await new Promise((r) => setTimeout(r, 1500));

    const lifecycle = broadcasts.filter(
      (b) => (b as { method?: string }).method === 'session.lifecycle'
    );
    // Initial active + 2 restart-active + 1 dead = at least 4 lifecycle events
    expect(lifecycle.length).toBeGreaterThanOrEqual(4);

    const lastLifecycle = lifecycle[lifecycle.length - 1] as { params: { status: string } };
    expect(lastLifecycle.params.status).toBe('dead');

    const row = db!.prepare('SELECT status FROM instances WHERE id = ?').get(meta.id) as { status: string };
    expect(row.status).toBe('dead');
  });
});
