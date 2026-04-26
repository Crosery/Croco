export interface ProjectMeta {
  projectId: string;
  cwd: string;
  sessionCount: number;
  lastActiveAt: number;
}

export interface SessionMeta {
  sessionId: string;
  projectId: string;
  fileSize: number;
  mtime: number;
  firstMessageAt: number | null;
  lastMessageAt: number | null;
  messageCount: number;
}

export interface TranscriptEntry {
  raw: unknown;
  timestamp: number | null;
}
