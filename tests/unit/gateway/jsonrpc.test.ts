import { describe, it, expect } from 'vitest';
import { Router, RpcError } from '../../../src/gateway/jsonrpc.js';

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
    const r = new Router();
    r.register('locked', () => {
      throw new RpcError(4030, 'lock held by other');
    });
    const resp = await r.handle({ jsonrpc: '2.0', id: 5, method: 'locked' }, ctx);
    expect(resp).toMatchObject({ jsonrpc: '2.0', id: 5, error: { code: 4030, message: 'lock held by other' } });
  });

  it('awaits async handlers and returns the resolved value', async () => {
    const r = new Router();
    r.register('async-echo', async (params) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { got: params };
    });

    const resp = await r.handle({ jsonrpc: '2.0', id: 6, method: 'async-echo', params: { hi: 2 } }, ctx);

    expect(resp).toEqual({ jsonrpc: '2.0', id: 6, result: { got: { hi: 2 } } });
  });

  it('returns -32603 when async handler rejects', async () => {
    const r = new Router();
    r.register('async-fail', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      throw new Error('async boom');
    });

    const resp = await r.handle({ jsonrpc: '2.0', id: 7, method: 'async-fail' }, ctx);

    expect(resp).toMatchObject({ jsonrpc: '2.0', id: 7, error: { code: -32603, message: 'async boom' } });
  });
});
