import { describe, it, expect, afterEach } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, DEFAULT_CONFIG } from '../../src/config.js';

let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('config', () => {
  it('returns defaults when no config file exists', () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-server-cfg-'));
    const cfg = loadConfig(join(dir, 'nonexistent.toml'));
    expect(cfg).toEqual(DEFAULT_CONFIG);
  });

  it('overrides defaults from a TOML file', () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-server-cfg-'));
    const path = join(dir, 'config.toml');
    writeFileSync(
      path,
      `
[listen]
port = 9090

[lock]
ttl_seconds = 60
`
    );
    const cfg = loadConfig(path);
    expect(cfg.listen.port).toBe(9090);
    expect(cfg.lock.ttl_seconds).toBe(60);
    expect(cfg.client.grace_seconds).toBe(DEFAULT_CONFIG.client.grace_seconds);
  });

  it('exposes all 9 documented keys with sensible defaults', () => {
    expect(DEFAULT_CONFIG.listen.address).toBe('auto');
    expect(DEFAULT_CONFIG.listen.port).toBe(7777);
    expect(DEFAULT_CONFIG.lock.ttl_seconds).toBe(30);
    expect(DEFAULT_CONFIG.client.grace_seconds).toBe(30);
    expect(DEFAULT_CONFIG.restart.auto_resume_window_minutes).toBe(30);
    expect(DEFAULT_CONFIG.restart.crash_burst_limit).toBe(3);
    expect(DEFAULT_CONFIG.paths.claude_binary).toBe('claude');
    expect(DEFAULT_CONFIG.paths.runai_binary).toBe('runai');
    expect(DEFAULT_CONFIG.paths.db).toContain('cc-server');
    expect(DEFAULT_CONFIG.lock.scan_interval_ms).toBe(5000);
  });

  it('does not leak DEFAULT_CONFIG reference when file is missing', () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-server-cfg-'));
    const cfg1 = loadConfig(join(dir, 'nonexistent.toml'));
    cfg1.listen.port = 9999;

    const cfg2 = loadConfig(join(dir, 'still-nonexistent.toml'));
    expect(cfg2.listen.port).toBe(7777);
    expect(DEFAULT_CONFIG.listen.port).toBe(7777);
  });

  it('ignores unknown TOML sections without throwing', () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-server-cfg-'));
    const path = join(dir, 'config.toml');
    writeFileSync(
      path,
      `
[foobar]
x = 1

[listen]
port = 8888
`
    );
    const cfg = loadConfig(path);
    expect(cfg.listen.port).toBe(8888);
    expect(cfg.lock.ttl_seconds).toBe(DEFAULT_CONFIG.lock.ttl_seconds);
  });

  it('ignores top-level TOML scalars without throwing', () => {
    dir = mkdtempSync(join(tmpdir(), 'cc-server-cfg-'));
    const path = join(dir, 'config.toml');
    writeFileSync(
      path,
      `
port = 9090

[listen]
port = 7000
`
    );
    const cfg = loadConfig(path);
    expect(cfg.listen.port).toBe(7000);
  });
});
