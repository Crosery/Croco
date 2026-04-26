import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from '@iarna/toml';

export interface Config {
  listen: { address: string; port: number };
  lock: { ttl_seconds: number; scan_interval_ms: number };
  client: { grace_seconds: number };
  restart: { auto_resume_window_minutes: number; crash_burst_limit: number };
  paths: { claude_binary: string; runai_binary: string; db: string };
}

export const DEFAULT_CONFIG: Config = {
  listen: { address: 'auto', port: 7777 },
  lock: { ttl_seconds: 30, scan_interval_ms: 5000 },
  client: { grace_seconds: 30 },
  restart: { auto_resume_window_minutes: 30, crash_burst_limit: 3 },
  paths: {
    claude_binary: 'claude',
    runai_binary: 'runai',
    db: join(homedir(), '.config', 'cc-server', 'state.db'),
  },
};

export function loadConfig(path: string): Config {
  if (!existsSync(path)) return structuredClone(DEFAULT_CONFIG);
  const raw = readFileSync(path, 'utf-8');
  const parsed = parseToml(raw) as Record<string, Record<string, unknown>>;
  return mergeConfig(DEFAULT_CONFIG, parsed);
}

function mergeConfig(base: Config, override: Record<string, Record<string, unknown>>): Config {
  const out = structuredClone(base);
  for (const section of Object.keys(override) as (keyof Config)[]) {
    const ov = override[section as string];
    if (ov === undefined || ov === null) continue;
    if (typeof out[section] !== 'object' || out[section] === null) continue;
    Object.assign(out[section] as object, ov);
  }
  return out;
}

export function defaultConfigPath(): string {
  return join(homedir(), '.config', 'cc-server', 'config.toml');
}
