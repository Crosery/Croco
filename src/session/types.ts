export interface InstanceMeta {
  id: string;
  sessionId: string;
  cwd: string;
  model: string;
  pid: number | null;
  status: 'active' | 'dead' | 'superseded';
  createdAt: number;
  lastActiveAt: number;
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
