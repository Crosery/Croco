export interface ProjectMeta {
  projectId: string;
  cwd: string;
  /**
   * True when `cwd` was reconstructed by lossy decode of `projectId` (CC encodes
   * '/', '_', and possibly other chars all to '-'; cannot be reliably reversed).
   * Always true for projects discovered via filesystem scan. Clients should treat
   * `cwd` as display-only when this flag is set.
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

export interface TranscriptEntry {
  raw: unknown;
  timestamp: number | null;
}
