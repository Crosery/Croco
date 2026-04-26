import { describe, it, expect } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProjectScanner } from '../../../src/project/scanner.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = join(__dirname, '../../fixtures/projects-sample');

describe('ProjectScanner', () => {
  it('lists all project directories under root', async () => {
    const scanner = new ProjectScanner(FIXTURE_ROOT);
    const projects = await scanner.list();

    const ids = projects.map((p) => p.projectId).sort();
    expect(ids).toEqual(['-tmp-bar', '-tmp-baz', '-tmp-foo']);
  });

  it('decodes projectId back to cwd', async () => {
    const scanner = new ProjectScanner(FIXTURE_ROOT);
    const projects = await scanner.list();
    const foo = projects.find((p) => p.projectId === '-tmp-foo');
    expect(foo?.cwd).toBe('/tmp/foo');
  });

  it('counts sessions per project', async () => {
    const scanner = new ProjectScanner(FIXTURE_ROOT);
    const projects = await scanner.list();
    expect(projects.every((p) => p.sessionCount === 1)).toBe(true);
  });

  it('history returns sessions sorted by mtime desc', async () => {
    const scanner = new ProjectScanner(FIXTURE_ROOT);
    const sessions = await scanner.history('-tmp-bar');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionId).toBe('02def-2026');
    expect(sessions[0]!.messageCount).toBe(3);
    expect(sessions[0]!.firstMessageAt).toBe(Date.parse('2026-04-22T15:30:00.000Z'));
    expect(sessions[0]!.lastMessageAt).toBe(Date.parse('2026-04-22T15:31:00.000Z'));
  });

  it('transcript returns parsed entries with timestamps', async () => {
    const scanner = new ProjectScanner(FIXTURE_ROOT);
    const entries = await scanner.transcript('01abc-2026');
    expect(entries).toHaveLength(2);
    expect(entries[0]!.timestamp).toBe(Date.parse('2026-04-20T10:00:00.000Z'));
    expect(entries[1]!.timestamp).toBe(Date.parse('2026-04-20T10:00:01.000Z'));
  });

  it('transcript skips malformed lines without throwing', async () => {
    const scanner = new ProjectScanner(FIXTURE_ROOT);
    const entries = await scanner.transcript('03mal-2026');
    expect(entries).toHaveLength(2);
    expect(entries[0]!.timestamp).toBe(Date.parse('2026-04-23T08:00:00.000Z'));
    expect(entries[1]!.timestamp).toBe(Date.parse('2026-04-23T08:00:01.000Z'));
  });

  it('returns [] for unknown projectId', async () => {
    const scanner = new ProjectScanner(FIXTURE_ROOT);
    const sessions = await scanner.history('-not-exists');
    expect(sessions).toEqual([]);
  });

  it('throws clearly for unknown sessionId', async () => {
    const scanner = new ProjectScanner(FIXTURE_ROOT);
    await expect(scanner.transcript('does-not-exist')).rejects.toThrow();
  });
});
