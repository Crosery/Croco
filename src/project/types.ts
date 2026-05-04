export interface ProjectMeta {
  projectId: string;
  cwd: string;
  /**
   * True when `cwd` was reconstructed from the directory name (CC encodes
   * '/', '_', and possibly other chars all to '-') because no JSONL session
   * recorded an authoritative cwd, AND the FS-probing decoder couldn't find
   * a matching real directory. Clients should treat lossy `cwd` as advisory.
   */
  cwdIsLossy: boolean;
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

/** Flattened session entry with cwd resolved + first user message preview. */
export interface SessionPreview extends SessionMeta {
  cwd: string;
  cwdIsLossy: boolean;
  firstUserPreview: string | null;
}

export interface TranscriptEntry {
  raw: unknown;
  timestamp: number | null;
}

/** Structured chat message produced by transcript-parser. */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  type: 'text' | 'tool_use' | 'thinking';
  content: string;
  toolName?: string;
  toolInput?: unknown;
  toolResultContent?: string;
  toolCompleted?: boolean;
  timestamp: number;
}
