import type { JsonRpcRequest, JsonRpcResponse, MethodHandler, RpcContext, JsonRpcId } from '../types.js';

export class RpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
  }
}

export class Router {
  private handlers = new Map<string, MethodHandler>();

  register(method: string, handler: MethodHandler): void {
    this.handlers.set(method, handler);
  }

  async handle(req: unknown, ctx: RpcContext): Promise<JsonRpcResponse> {
    const id = (req as { id?: JsonRpcId })?.id ?? null;
    if (!isValidRequest(req)) {
      return errorResp(id, -32600, 'invalid request');
    }
    const handler = this.handlers.get(req.method);
    if (!handler) return errorResp(req.id, -32601, `method not found: ${req.method}`);
    try {
      const result = await handler(req.params, ctx);
      return { jsonrpc: '2.0', id: req.id, result };
    } catch (e) {
      if (e instanceof RpcError) return errorResp(req.id, e.code, e.message, e.data);
      const msg = e instanceof Error ? e.message : String(e);
      return errorResp(req.id, -32603, msg);
    }
  }
}

function isValidRequest(req: unknown): req is JsonRpcRequest {
  if (typeof req !== 'object' || req === null) return false;
  const r = req as Record<string, unknown>;
  return r.jsonrpc === '2.0' && typeof r.method === 'string';
}

function errorResp(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}
