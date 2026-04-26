import { loadConfig, defaultConfigPath } from './config.js';
import { openDb } from './db/client.js';
import { Router } from './gateway/jsonrpc.js';
import { startGateway } from './gateway/server.js';

async function main(): Promise<void> {
  const cfg = loadConfig(process.env.CC_SERVER_CONFIG ?? defaultConfigPath());
  const db = openDb(cfg.paths.db);

  const router = new Router();
  router.register('system.ping', () => 'pong');
  router.register('system.status', () => ({
    uptime: process.uptime(),
    pid: process.pid,
    db: cfg.paths.db,
  }));

  const host = cfg.listen.address === 'auto' ? '127.0.0.1' : cfg.listen.address;
  const handle = await startGateway({ host, port: cfg.listen.port, router });

  console.log(`[cc-server] listening on ws://${host}:${handle.port}`);
  console.log(`[cc-server] db: ${cfg.paths.db}`);

  const shutdown = async (sig: string): Promise<void> => {
    console.log(`[cc-server] received ${sig}, shutting down`);
    await handle.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  console.error('[cc-server] fatal:', e);
  process.exit(1);
});
