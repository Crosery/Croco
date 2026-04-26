import { EventEmitter } from 'node:events';
import type { SdkMessage } from '../session/types.js';
import { rootLogger } from '../log.js';

const log = rootLogger.child('metric');

export interface MetricSnapshot {
  model: string | null;
  tokenBreakdown: { input: number; output: number; cacheRead: number; cacheCreation: number };
  sessionTokens: number;
  speed: number;
  duration: number;
  project: { cwd: string };
}

interface MetricState {
  cwd: string;
  model: string | null;
  totals: { input: number; output: number; cacheRead: number; cacheCreation: number };
  speedSamples: Array<{ ts: number; tokens: number }>;
  startedAt: number;
  source: EventEmitter;
  listener: (msg: SdkMessage) => void;
}

export interface MetricParserOpts {
  broadcast: (notification: object, predicate?: (clientId: string) => boolean) => void;
  getSubscribers: (instanceId: string, kind?: 'stream' | 'metric') => Set<string>;
}

export class MetricParser {
  private states = new Map<string, MetricState>();

  constructor(private readonly opts: MetricParserOpts) {}

  attach(instanceId: string, cwd: string, source: EventEmitter): void {
    if (this.states.has(instanceId)) {
      log.warn('attach called for already-attached instance', { instanceId });
      this.detach(instanceId);
    }
    const listener = (msg: SdkMessage): void => this.onMessage(instanceId, msg);
    const state: MetricState = {
      cwd,
      model: null,
      totals: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      speedSamples: [],
      startedAt: Date.now(),
      source,
      listener,
    };
    this.states.set(instanceId, state);
    source.on('message', listener);
  }

  detach(instanceId: string): void {
    const state = this.states.get(instanceId);
    if (!state) return;
    state.source.off('message', state.listener);
    this.states.delete(instanceId);
  }

  snapshot(instanceId: string): MetricSnapshot | null {
    const s = this.states.get(instanceId);
    if (!s) return null;
    return this.buildSnapshot(s);
  }

  private onMessage(instanceId: string, msg: SdkMessage): void {
    const s = this.states.get(instanceId);
    if (!s) return;
    let updated = false;

    if (msg.type === 'system' && msg['subtype'] === 'init') {
      const m = msg['model'];
      if (typeof m === 'string') {
        s.model = m;
        updated = true;
      }
    }

    if (msg.type === 'assistant') {
      const usage = (msg['message'] as { usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } } | undefined)?.usage;
      if (usage) {
        if (typeof usage.input_tokens === 'number') s.totals.input += usage.input_tokens;
        if (typeof usage.output_tokens === 'number') s.totals.output += usage.output_tokens;
        if (typeof usage.cache_read_input_tokens === 'number') s.totals.cacheRead += usage.cache_read_input_tokens;
        if (typeof usage.cache_creation_input_tokens === 'number') s.totals.cacheCreation += usage.cache_creation_input_tokens;

        const tokens = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
        s.speedSamples.push({ ts: Date.now(), tokens });
        const cutoff = Date.now() - 10_000;
        while (s.speedSamples.length > 0 && s.speedSamples[0]!.ts < cutoff) {
          s.speedSamples.shift();
        }
        updated = true;
      }
    }

    if (updated) {
      this.broadcastUpdate(instanceId, s);
    }
  }

  private broadcastUpdate(instanceId: string, s: MetricState): void {
    const subs = this.opts.getSubscribers(instanceId, 'metric');
    if (subs.size === 0) return;
    const snapshot = this.buildSnapshot(s);
    try {
      this.opts.broadcast(
        { jsonrpc: '2.0', method: 'metric.update', params: { instanceId, snapshot } },
        (clientId) => subs.has(clientId)
      );
    } catch (err) {
      log.error('broadcast failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private buildSnapshot(s: MetricState): MetricSnapshot {
    const totalTokensIn10s = s.speedSamples.reduce((sum, x) => sum + x.tokens, 0);
    const speed = totalTokensIn10s / 10;
    return {
      model: s.model,
      tokenBreakdown: { ...s.totals },
      sessionTokens: s.totals.input + s.totals.output,
      speed,
      duration: Date.now() - s.startedAt,
      project: { cwd: s.cwd },
    };
  }
}
