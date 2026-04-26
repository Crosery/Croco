import { describe, it, expect } from 'vitest';
import { Router } from '../../../src/gateway/jsonrpc.js';

const ctx = { clientId: 'c1' };

describe('JsonRpc Router', () => {
  it('dispatches a registered method and returns success', async () => {
    const r = new Router();
    r.register('echo', (params) => ({ got: params }));

    const resp = await r.handle({ jsonrpc: '2.0', id: 1, method: 'echo', params: { hi: 1 } }, ctx);

    expect(resp).toEqual({ jsonrpc: '2.0', id: 1, result: { got: { hi: 1 } } });
  });

  it('returns -32601 for unknown method', async () => {
    const r = new Router();
    const resp = await r.handle({ jsonrpc: '2.0', id: 2, method: 'nope' }, ctx);
    expect(resp).toMatchObject({ jsonrpc: '2.0', id: 2, error: { code: -32601 } });
  });

  it('returns -32600 for malformed request (missing jsonrpc field)', async () => {
    const r = new Router();
    const resp = await r.handle({ id: 3, method: 'x' } as never, ctx);
    expect(resp).toMatchObject({ jsonrpc: '2.0', id: 3, error: { code: -32600 } });
  });

  it('returns -32603 (internal error) when handler throws', async () => {
    const r = new Router();
    r.register('boom', () => {
      throw new Error('explode');
    });
    const resp = await r.handle({ jsonrpc: '2.0', id: 4, method: 'boom' }, ctx);
    expect(resp).toMatchObject({ jsonrpc: '2.0', id: 4, error: { code: -32603, message: 'explode' } });
  });

  it('passes a custom error code thrown via RpcError', async () => {
    const { RpcError } = await import('../../../src/gateway/jsonrpc.js');
    const r = new Router();
    r.register('locked', () => {
      throw new RpcError(4030, 'lock held by other');
    });
    const resp = await r.handle({ jsonrpc: '2.0', id: 5, method: 'locked' }, ctx);
    expect(resp).toMatchObject({ jsonrpc: '2.0', id: 5, error: { code: 4030, message: 'lock held by other' } });
  });
});
