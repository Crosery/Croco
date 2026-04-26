import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'node:child_process';
import { RunaiBridge } from '../../src/runai/bridge.js';

let runaiAvailable = false;
try {
  execSync('runai --version', { stdio: 'pipe' });
  runaiAvailable = true;
} catch {
  // runai not installed; tests will skip
}

describe.skipIf(!runaiAvailable)('RunaiBridge integration', () => {
  let bridge: RunaiBridge;

  beforeAll(async () => {
    bridge = new RunaiBridge({ runaiBinary: 'runai' });
    await bridge.start();
  });

  afterAll(async () => {
    await bridge?.stop();
  });

  it('lists tools from runai mcp-serve', async () => {
    const tools = await bridge.tools();
    expect(Array.isArray(tools)).toBe(true);
    expect(tools.length).toBeGreaterThan(0);
    const names = tools.map((t) => t.name);
    expect(names).toContain('sm_status');
  });

  it('calls a read-only tool (sm_status)', async () => {
    const result = await bridge.call('sm_status', {});
    expect(result).toBeDefined();
  });
});
