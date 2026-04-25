import { describe, it, expect, afterEach } from 'vitest';
import { unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../../../src/db/client.js';

const tmpDb = () => join(tmpdir(), `cc-server-test-${Date.now()}-${Math.random()}.db`);

describe('schema', () => {
  let dbPath: string;

  afterEach(() => {
    if (dbPath && existsSync(dbPath)) unlinkSync(dbPath);
  });

  it('creates instances/locks/subscriptions/metric_cache tables on first open', () => {
    dbPath = tmpDb();
    const db = openDb(dbPath);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);

    expect(names).toContain('instances');
    expect(names).toContain('locks');
    expect(names).toContain('subscriptions');
    expect(names).toContain('metric_cache');

    db.close();
  });

  it('instances table has expected columns', () => {
    dbPath = tmpDb();
    const db = openDb(dbPath);

    const cols = db.prepare("PRAGMA table_info('instances')").all() as { name: string }[];
    const colNames = cols.map((c) => c.name);

    expect(colNames).toEqual(
      expect.arrayContaining(['id', 'session_id', 'cwd', 'model', 'pid', 'status', 'created_at', 'last_active_at'])
    );

    db.close();
  });

  it('opening an existing db is idempotent (no error)', () => {
    dbPath = tmpDb();
    const db1 = openDb(dbPath);
    db1.close();
    const db2 = openDb(dbPath);
    expect(db2).toBeDefined();
    db2.close();
  });
});
