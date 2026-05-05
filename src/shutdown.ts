import type { BootstrapResult } from './bootstrap.js';
import { rootLogger } from './log.js';

const log = rootLogger;

export function makeShutdown(b: BootstrapResult): (sig: string) => Promise<void> {
  return async function shutdown(sig: string): Promise<void> {
    log.info('shutdown signal', { signal: sig });
    b.jsonlWatcher.stop();
    b.lockManager.stop();
    await b.sessionManager.stopAll();
    await b.runai.stop().catch(() => {});
    try {
      await b.handle.close();
    } finally {
      b.db.close();
    }
    process.exit(0);
  };
}
