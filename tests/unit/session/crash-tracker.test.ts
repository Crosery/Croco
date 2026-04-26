import { describe, it, expect } from 'vitest';
import { CrashTracker } from '../../../src/session/crash-tracker.js';

describe('CrashTracker', () => {
  it('reports shouldStop=false when no crashes recorded', () => {
    const t = new CrashTracker(60_000, 3);
    expect(t.shouldStop()).toBe(false);
  });

  it('reports shouldStop=false after 2 crashes within window', () => {
    const t = new CrashTracker(60_000, 3);
    t.record(1000);
    t.record(2000);
    expect(t.shouldStop(2000)).toBe(false);
  });

  it('reports shouldStop=true after threshold crashes within window', () => {
    const t = new CrashTracker(60_000, 3);
    t.record(1000);
    t.record(2000);
    t.record(3000);
    expect(t.shouldStop(3000)).toBe(true);
  });

  it('prunes events outside window', () => {
    const t = new CrashTracker(60_000, 3);
    t.record(1000);
    t.record(2000);
    t.record(3000);
    expect(t.shouldStop(70_000)).toBe(false);
  });

  it('resets effectively after window passes', () => {
    const t = new CrashTracker(60_000, 3);
    t.record(1000);
    t.record(2000);
    t.record(3000);
    expect(t.shouldStop(3000)).toBe(true);
    t.record(70_000);
    expect(t.shouldStop(70_000)).toBe(false);
  });

  it('record uses Date.now() default if no timestamp passed', () => {
    const t = new CrashTracker(60_000, 3);
    t.record();
    expect(t.shouldStop()).toBe(false);
  });
});
