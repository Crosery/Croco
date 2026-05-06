export interface InstanceMeta {
  id: string;
  sessionId: string;
  cwd: string;
  model: string;
  pid: number | null;
  status: 'active' | 'dead' | 'superseded';
  createdAt: number;
  lastActiveAt: number;
  // true = 当前有 turn 在 cli 这边 stream 中. server 维护 (per-turn lock 模型),
  // attach 时 client 用此值同步 chat.busy 让中断按钮立即出现, sidebar 也据此
  // 显示 live 动效. 与 currentTurnClientId 不同的是这是 boolean 不带身份.
  inTurn?: boolean;
  // 持有当前 turn 的 client UUID. client 比对自己 clientId 决定 attach 时
  // 显示 "等待响应" (mine) 还是 "远程进行中" (other). null = 没人占用.
  currentTurnClientId?: string | null;
}

export interface CreateInstanceOpts {
  cwd: string;
  model: string;
  resumeFromSessionId?: string;
}

export interface SdkMessage {
  type: string;
  [key: string]: unknown;
}

export interface SdkExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}
