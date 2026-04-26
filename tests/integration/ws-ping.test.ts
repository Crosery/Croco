import { describe, it, expect, afterEach } from 'vitest';
import { WebSocket } from 'ws';
import { startGateway, type GatewayHandle } from '../../src/gateway/server.js';
import { Router } from '../../src/gateway/jsonrpc.js';

let handle: GatewayHandle | undefined;

afterEach(async () => {
  await handle?.close();
  handle = undefined;
});

function rpc(ws: WebSocket, req: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    ws.once('message', (data) => {
      try {
        resolve(JSON.parse(data.toString()));
      } catch (e) {
        reject(e);
      }
    });
    ws.send(JSON.stringify(req));
  });
}

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

describe('WS Gateway', () => {
  it('accepts a connection and routes a registered RPC method', async () => {
    const router = new Router();
    router.register('system.ping', () => 'pong');

    handle = await startGateway({ host: '127.0.0.1', port: 0, router });

    const ws = await connect(`ws://127.0.0.1:${handle.port}`);
    const resp = await rpc(ws, { jsonrpc: '2.0', id: 1, method: 'system.ping' });

    expect(resp).toEqual({ jsonrpc: '2.0', id: 1, result: 'pong' });
    ws.close();
  });

  it('returns -32601 for unknown method', async () => {
    const router = new Router();
    handle = await startGateway({ host: '127.0.0.1', port: 0, router });

    const ws = await connect(`ws://127.0.0.1:${handle.port}`);
    const resp = await rpc(ws, { jsonrpc: '2.0', id: 2, method: 'nope' });

    expect(resp).toMatchObject({ jsonrpc: '2.0', id: 2, error: { code: -32601 } });
    ws.close();
  });

  it('passes a stable clientId across calls within one connection', async () => {
    const seen: string[] = [];
    const router = new Router();
    router.register('whoami', (_p, ctx) => {
      seen.push(ctx.clientId);
      return ctx.clientId;
    });

    handle = await startGateway({ host: '127.0.0.1', port: 0, router });
    const ws = await connect(`ws://127.0.0.1:${handle.port}`);

    const a = (await rpc(ws, { jsonrpc: '2.0', id: 1, method: 'whoami' })) as { result: string };
    const b = (await rpc(ws, { jsonrpc: '2.0', id: 2, method: 'whoami' })) as { result: string };

    expect(a.result).toBe(b.result);
    expect(a.result).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    ws.close();
  });

  it('returns -32700 for malformed JSON', async () => {
    const router = new Router();
    handle = await startGateway({ host: '127.0.0.1', port: 0, router });

    const ws = await connect(`ws://127.0.0.1:${handle.port}`);

    const respPromise = new Promise<unknown>((resolve, reject) => {
      ws.once('message', (data) => {
        try {
          resolve(JSON.parse(data.toString()));
        } catch (e) {
          reject(e);
        }
      });
    });
    ws.send('not valid json {{{');
    const resp = await respPromise;

    expect(resp).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
    ws.close();
  });
});
