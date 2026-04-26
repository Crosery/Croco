import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execSync } from 'node:child_process';
import { RunaiBridge } from '../../src/runai/bridge.js';

let runaiAvailable = false;
try {
  execSync('runai --version', { stdio: 'pipe' });
  runaiAvailable = true;
} catch {
  // skip
}

describe.skipIf(!runaiAvailable)('RunaiBridge alive monitoring', () => {
  let bridge: RunaiBridge | undefined;

  afterEach(async () => {
    await bridge?.stop();
    bridge = undefined;
  });

  it('isAlive() returns true after successful start', async () => {
    bridge = new RunaiBridge({ runaiBinary: 'runai' });
    expect(bridge.isAlive()).toBe(false);
    await bridge.start();
    expect(bridge.isAlive()).toBe(true);
  });

  it('isAlive() returns false after stop()', async () => {
    bridge = new RunaiBridge({ runaiBinary: 'runai' });
    await bridge.start();
    expect(bridge.isAlive()).toBe(true);
    await bridge.stop();
    expect(bridge.isAlive()).toBe(false);
  });

  it('emits system.alert via broadcast on transport close', async () => {
    bridge = new RunaiBridge({ runaiBinary: 'runai', restartDelayMs: 100 });
    const alerts: object[] = [];
    bridge.setBroadcast((n) => alerts.push(n));
    await bridge.start();
    expect(bridge.isAlive()).toBe(true);

    // Force transport close to simulate runai dying
    const transport = (bridge as unknown as { transport: { onclose?: () => void } }).transport;
    transport.onclose?.();

    expect(bridge.isAlive()).toBe(false);
    const died = alerts.find(
      (a) => (a as { params?: { source?: string; message?: string } }).params?.source === 'runai' &&
             (a as { params?: { message?: string } }).params?.message === 'runai bridge died'
    );
    expect(died).toBeDefined();
  });

  it('schedules restart after death and recovers (with short restartDelayMs)', async () => {
    bridge = new RunaiBridge({ runaiBinary: 'runai', restartDelayMs: 100 });
    const alerts: object[] = [];
    bridge.setBroadcast((n) => alerts.push(n));
    await bridge.start();

    // Force close
    const transport = (bridge as unknown as { transport: { onclose?: () => void } }).transport;
    transport.onclose?.();

    // Wait for restart attempt
    await new Promise((r) => setTimeout(r, 500));

    // Should have recovered (or at least attempted)
    const recovered = alerts.find(
      (a) => (a as { params?: { message?: string } }).params?.message === 'runai bridge recovered'
    );
    expect(recovered).toBeDefined();
    expect(bridge.isAlive()).toBe(true);
  });
});
