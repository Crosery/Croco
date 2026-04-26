import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { MetricParser } from '../../../src/metric/parser.js';

const noopBroadcast = (): void => {};
const emptySubscribers = (): Set<string> => new Set();

function makeParser(): MetricParser {
  return new MetricParser({
    broadcast: noopBroadcast,
    getSubscribers: emptySubscribers,
  });
}

describe('MetricParser', () => {
  it('captures model from init system message', () => {
    const p = makeParser();
    const source = new EventEmitter();
    p.attach('i1', '/cwd', source);
    source.emit('message', { type: 'system', subtype: 'init', model: 'claude-3-5-sonnet' });

    const snap = p.snapshot('i1');
    expect(snap?.model).toBe('claude-3-5-sonnet');
  });

  it('accumulates token totals from assistant message usage', () => {
    const p = makeParser();
    const source = new EventEmitter();
    p.attach('i1', '/cwd', source);
    source.emit('message', {
      type: 'assistant',
      message: { usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } },
    });

    const snap = p.snapshot('i1');
    expect(snap?.tokenBreakdown).toEqual({ input: 100, output: 50, cacheRead: 10, cacheCreation: 5 });
    expect(snap?.sessionTokens).toBe(150);
  });

  it('sums multiple assistant usages', () => {
    const p = makeParser();
    const source = new EventEmitter();
    p.attach('i1', '/cwd', source);
    source.emit('message', { type: 'assistant', message: { usage: { input_tokens: 10, output_tokens: 5 } } });
    source.emit('message', { type: 'assistant', message: { usage: { input_tokens: 20, output_tokens: 8 } } });

    const snap = p.snapshot('i1');
    expect(snap?.tokenBreakdown.input).toBe(30);
    expect(snap?.tokenBreakdown.output).toBe(13);
    expect(snap?.sessionTokens).toBe(43);
  });

  it('calculates speed from 10s rolling window', () => {
    const p = makeParser();
    const source = new EventEmitter();
    p.attach('i1', '/cwd', source);
    source.emit('message', { type: 'assistant', message: { usage: { input_tokens: 100, output_tokens: 100 } } });

    const snap = p.snapshot('i1');
    expect(snap?.speed).toBeGreaterThan(0);
  });

  it('detach removes state; snapshot returns null', () => {
    const p = makeParser();
    const source = new EventEmitter();
    p.attach('i1', '/cwd', source);
    expect(p.snapshot('i1')).toBeDefined();

    p.detach('i1');
    expect(p.snapshot('i1')).toBeNull();
  });

  it('snapshot returns null for unknown instanceId', () => {
    const p = makeParser();
    expect(p.snapshot('nonexistent')).toBeNull();
  });

  it('duration grows from startedAt', async () => {
    const p = makeParser();
    const source = new EventEmitter();
    p.attach('i1', '/cwd', source);

    const snap1 = p.snapshot('i1');
    await new Promise((r) => setTimeout(r, 20));
    const snap2 = p.snapshot('i1');

    expect(snap2!.duration).toBeGreaterThan(snap1!.duration);
  });

  it('project.cwd reflects what was passed at attach time', () => {
    const p = makeParser();
    const source = new EventEmitter();
    p.attach('i1', '/Users/test/proj', source);
    const snap = p.snapshot('i1');
    expect(snap?.project.cwd).toBe('/Users/test/proj');
  });
});
