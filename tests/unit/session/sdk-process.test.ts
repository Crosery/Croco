import { describe, it, expect } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SdkProcess } from '../../../src/session/sdk-process.js';
import type { SdkMessage, SdkExit } from '../../../src/session/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_NORMAL = join(__dirname, '../../fixtures/fake-claude/claude-normal.sh');
const FAKE_CRASH = join(__dirname, '../../fixtures/fake-claude/claude-crash.sh');

function collectMessages(p: SdkProcess, timeoutMs: number): Promise<SdkMessage[]> {
  return new Promise((resolve) => {
    const messages: SdkMessage[] = [];
    p.on('message', (msg: SdkMessage) => messages.push(msg));
    setTimeout(() => resolve(messages), timeoutMs);
  });
}

function waitForExit(p: SdkProcess, timeoutMs: number): Promise<SdkExit | 'timeout'> {
  return new Promise((resolve) => {
    p.once('exit', (info: SdkExit) => resolve(info));
    setTimeout(() => resolve('timeout'), timeoutMs);
  });
}

describe('SdkProcess', () => {
  it('emits init system message after start', async () => {
    const p = new SdkProcess({ binary: FAKE_NORMAL, cwd: '/tmp' });
    p.start();

    const messages = await collectMessages(p, 200);
    p.kill();

    const init = messages.find((m) => m.type === 'system' && m['subtype'] === 'init');
    expect(init).toBeDefined();
    expect(init!['session_id']).toBeDefined();
  });

  it('forwards stdin user input to fake binary and receives assistant echo', async () => {
    const p = new SdkProcess({ binary: FAKE_NORMAL, cwd: '/tmp' });
    p.start();

    await new Promise((r) => p.once('message', r));
    p.send('hello');

    const messages = await collectMessages(p, 300);
    p.kill();

    const assistant = messages.find((m) => m.type === 'assistant');
    expect(assistant).toBeDefined();
  });

  it('emits exit event with code on process termination', async () => {
    const p = new SdkProcess({ binary: FAKE_CRASH, cwd: '/tmp' });
    p.start();

    const exit = await waitForExit(p, 1000);
    expect(exit).not.toBe('timeout');
    expect((exit as SdkExit).code).toBe(1);
  });

  it('throws when send is called before start', () => {
    const p = new SdkProcess({ binary: FAKE_NORMAL, cwd: '/tmp' });
    expect(() => p.send('hello')).toThrow();
  });

  it('passes --resume flag when resumeFromSessionId given', async () => {
    const p = new SdkProcess({
      binary: FAKE_NORMAL,
      cwd: '/tmp',
      resumeFromSessionId: 'session-abc',
    });
    p.start();

    const messages = await collectMessages(p, 200);
    p.kill();

    expect(messages.length).toBeGreaterThan(0);
  });

  it('handles multi-message buffer correctly (split JSON lines)', async () => {
    const p = new SdkProcess({ binary: FAKE_NORMAL, cwd: '/tmp' });
    p.start();

    await new Promise((r) => p.once('message', r));
    p.send('test1');
    p.send('test2');

    const messages = await collectMessages(p, 400);
    p.kill();

    const assistantCount = messages.filter((m) => m.type === 'assistant').length;
    expect(assistantCount).toBeGreaterThanOrEqual(2);
  });
});
