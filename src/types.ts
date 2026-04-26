export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export type MethodHandler = (params: unknown, ctx: RpcContext) => Promise<unknown> | unknown;

export interface RpcContext {
  clientId: string;
}

export type RpcOk<T> = { ok: true; data: T };
export type RpcErr = { ok: false; reason: string } & Record<string, unknown>;
export type RpcResult<T> = RpcOk<T> | RpcErr;

export function rpcOk<T>(data: T): RpcOk<T> {
  return { ok: true, data };
}

export function rpcErr(reason: string, extra?: Record<string, unknown>): RpcErr {
  return { ok: false, reason, ...extra };
}
