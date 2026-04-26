import { bootstrap } from './bootstrap.js';
import { makeShutdown } from './shutdown.js';
import { rootLogger } from './log.js';

const log = rootLogger;

bootstrap()
  .then((deps) => {
    const shutdown = makeShutdown(deps);
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  })
  .catch((e) => {
    log.error('fatal', { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  });
