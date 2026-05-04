import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ProjectMeta,
  SessionMeta,
  SessionPreview,
  TranscriptEntry,
  ChatMessage,
} from './types.js';
import { decodeProjectDir } from './decode.js';
import { readSessionMetadata } from './jsonl-reader.js';
import { parseTranscript } from './transcript-parser.js';

interface SessionFile {
  path: string;
  mtime: number;
  size: number;
  sessionId: string;
}

export class ProjectScanner {
  constructor(private readonly root: string) {}

  async list(): Promise<ProjectMeta[]> {
    const dirs = await this.listProjectDirs();
    const out: ProjectMeta[] = [];
    for (const dir of dirs) {
      const projectDir = join(this.root, dir);
      const sessions = await this.listSessionFiles(projectDir);
      let lastActiveAt = 0;
      let cwdFromJsonl: string | null = null;
      for (const s of sessions) {
        if (s.mtime > lastActiveAt) lastActiveAt = s.mtime;
        if (cwdFromJsonl === null) {
          try {
            const meta = await readSessionMetadata(s.path);
            if (meta.cwd) cwdFromJsonl = meta.cwd;
          } catch {
            // skip unreadable file
          }
        }
      }
      const { cwd, cwdIsLossy } = resolveCwd(dir, cwdFromJsonl);
      out.push({
        projectId: dir,
        cwd,
        cwdIsLossy,
        sessionCount: sessions.length,
        lastActiveAt,
      });
    }
    return out.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async history(
    projectId: string,
    opts: { limit?: number; offset?: number } = {}
  ): Promise<SessionMeta[]> {
    const projectDir = join(this.root, projectId);
    const files = await this.listSessionFiles(projectDir);
    const metas: SessionMeta[] = [];
    for (const f of files) {
      try {
        const meta = await readSessionMetadata(f.path);
        metas.push({
          sessionId: f.sessionId,
          projectId,
          fileSize: f.size,
          mtime: f.mtime,
          firstMessageAt: meta.firstMessageAt,
          lastMessageAt: meta.lastMessageAt,
          messageCount: meta.messageCount,
        });
      } catch {
        // skip unreadable
      }
    }
    metas.sort((a, b) => b.mtime - a.mtime);
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? metas.length;
    return metas.slice(offset, offset + limit);
  }

  /** Flat list across all projects, with first-user preview attached. */
  async listAllSessions(opts: { limit?: number; offset?: number } = {}): Promise<SessionPreview[]> {
    const dirs = await this.listProjectDirs();
    const out: SessionPreview[] = [];
    for (const dir of dirs) {
      const projectDir = join(this.root, dir);
      const files = await this.listSessionFiles(projectDir);
      let cachedCwd: string | null = null;
      for (const f of files) {
        let meta;
        try {
          // fast path: sidebar listing only needs cwd / firstUserPreview /
          // firstMessageAt — skip the full-file scan that messageCount needs
          meta = await readSessionMetadata(f.path, { fast: true });
        } catch {
          continue;
        }
        if (meta.cwd) cachedCwd = meta.cwd;
        const { cwd, cwdIsLossy } = resolveCwd(dir, meta.cwd ?? cachedCwd);
        out.push({
          sessionId: f.sessionId,
          projectId: dir,
          cwd,
          cwdIsLossy,
          fileSize: f.size,
          mtime: f.mtime,
          firstMessageAt: meta.firstMessageAt,
          lastMessageAt: meta.lastMessageAt,
          messageCount: meta.messageCount,
          firstUserPreview: meta.firstUserPreview,
        });
      }
    }
    out.sort((a, b) => b.mtime - a.mtime);
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? out.length;
    return out.slice(offset, offset + limit);
  }

  async transcript(
    sessionId: string,
    opts: { since?: number } = {}
  ): Promise<TranscriptEntry[]> {
    const filePath = await this.findSessionFile(sessionId);
    if (!filePath) throw new Error(`session not found: ${sessionId}`);
    const content = await readFile(filePath, 'utf-8');
    const lines = content.split('\n').filter((l) => l.length > 0);
    const out: TranscriptEntry[] = [];
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const timestamp = extractTimestamp(parsed);
      if (opts.since !== undefined && timestamp !== null && timestamp < opts.since) continue;
      out.push({ raw: parsed, timestamp });
    }
    return out;
  }

  /** Structured chat-message view of a session (parsed via transcript-parser). */
  async transcriptStructured(sessionId: string): Promise<ChatMessage[]> {
    const filePath = await this.findSessionFile(sessionId);
    if (!filePath) throw new Error(`session not found: ${sessionId}`);
    const content = await readFile(filePath, 'utf-8');
    const lines = content.split('\n').filter((l) => l.length > 0);
    const raws: unknown[] = [];
    for (const line of lines) {
      try {
        raws.push(JSON.parse(line));
      } catch {
        // skip
      }
    }
    return parseTranscript(raws);
  }

  private async listProjectDirs(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  }

  private async listSessionFiles(projectDir: string): Promise<SessionFile[]> {
    let entries;
    try {
      entries = await readdir(projectDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: SessionFile[] = [];
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      const filePath = join(projectDir, e.name);
      const s = await stat(filePath);
      out.push({
        path: filePath,
        mtime: s.mtimeMs,
        size: s.size,
        sessionId: e.name.replace(/\.jsonl$/, ''),
      });
    }
    return out;
  }

  private async findSessionFile(sessionId: string): Promise<string | null> {
    let projectDirs;
    try {
      projectDirs = await readdir(this.root, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const d of projectDirs) {
      if (!d.isDirectory()) continue;
      const candidate = join(this.root, d.name, `${sessionId}.jsonl`);
      try {
        await stat(candidate);
        return candidate;
      } catch {
        // not in this dir
      }
    }
    return null;
  }
}

function resolveCwd(
  projectDir: string,
  fromJsonl: string | null
): { cwd: string; cwdIsLossy: boolean } {
  if (fromJsonl) return { cwd: fromJsonl, cwdIsLossy: false };
  const decoded = decodeProjectDir(projectDir);
  return { cwd: decoded.cwd, cwdIsLossy: decoded.lossy };
}

function extractTimestamp(parsed: unknown): number | null {
  if (typeof parsed !== 'object' || parsed === null) return null;
  const ts = (parsed as Record<string, unknown>)['timestamp'];
  if (typeof ts === 'string') {
    const n = Date.parse(ts);
    return Number.isNaN(n) ? null : n;
  }
  if (typeof ts === 'number') return ts;
  return null;
}
