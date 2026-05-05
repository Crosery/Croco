import { watch, type FSWatcher } from 'node:fs';
import { EventEmitter } from 'node:events';
import { basename } from 'node:path';
import { rootLogger } from '../log.js';

const log = rootLogger.child('jsonl-watcher');

export interface JsonlChange {
  sessionId: string;
}

/**
 * Watches the claude transcripts root recursively and emits 'change' with the
 * sessionId of any updated `*.jsonl` file. Used to push transcript updates
 * from claude processes cc-server didn't spawn (e.g. the user's terminal
 * claude writing into the same projects dir).
 *
 * fs.watch with `recursive: true` works on macOS via FSEvents and on Windows;
 * on Linux it's a no-op + warn. cc-server's primary target is macOS so we
 * accept that trade-off without bringing in chokidar.
 *
 * Each sessionId is debounced 200ms because jsonl appends fire many `change`
 * events in rapid succession (one per buffered fs write).
 */
export class JsonlWatcher extends EventEmitter {
  private watcher: FSWatcher | null = null;
  private debounce = new Map<string, NodeJS.Timeout>();

  constructor(private readonly root: string) {
    super();
  }

  start(): void {
    if (this.watcher) return;
    try {
      this.watcher = watch(this.root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (!name.endsWith('.jsonl')) return;
        const sessionId = basename(name, '.jsonl');
        const old = this.debounce.get(sessionId);
        if (old) clearTimeout(old);
        const t = setTimeout(() => {
          this.debounce.delete(sessionId);
          this.emit('change', { sessionId } satisfies JsonlChange);
        }, 50);
        this.debounce.set(sessionId, t);
      });
      log.info('started', { root: this.root });
    } catch (err) {
      log.warn('failed to start, transcript live-update disabled', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    for (const t of this.debounce.values()) clearTimeout(t);
    this.debounce.clear();
  }
}
