import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectMeta, SessionMeta, TranscriptEntry } from './types.js';

export class ProjectScanner {
  constructor(private readonly root: string) {}

  async list(): Promise<ProjectMeta[]> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch {
      return [];
    }
    const dirs = entries.filter((e) => e.isDirectory());
    const out: ProjectMeta[] = [];
    for (const dir of dirs) {
      const projectDir = join(this.root, dir.name);
      const sessions = await this.listSessionFiles(projectDir);
      let lastActiveAt = 0;
      for (const s of sessions) {
        if (s.mtime > lastActiveAt) lastActiveAt = s.mtime;
      }
      out.push({
        projectId: dir.name,
        cwd: decodeProjectId(dir.name),
        cwdIsLossy: true,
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
      const meta = await this.readSessionMeta(projectId, f.sessionId, f.path, f.mtime, f.size);
      metas.push(meta);
    }
    metas.sort((a, b) => b.mtime - a.mtime);
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? metas.length;
    return metas.slice(offset, offset + limit);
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

  private async listSessionFiles(
    projectDir: string
  ): Promise<{ path: string; mtime: number; size: number; sessionId: string }[]> {
    let entries;
    try {
      entries = await readdir(projectDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: { path: string; mtime: number; size: number; sessionId: string }[] = [];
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

  private async readSessionMeta(
    projectId: string,
    sessionId: string,
    filePath: string,
    mtime: number,
    size: number
  ): Promise<SessionMeta> {
    const content = await readFile(filePath, 'utf-8');
    const lines = content.split('\n').filter((l) => l.length > 0);
    let firstMessageAt: number | null = null;
    let lastMessageAt: number | null = null;
    let messageCount = 0;
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      messageCount++;
      const ts = extractTimestamp(parsed);
      if (ts !== null) {
        if (firstMessageAt === null) firstMessageAt = ts;
        lastMessageAt = ts;
      }
    }
    return { sessionId, projectId, fileSize: size, mtime, firstMessageAt, lastMessageAt, messageCount };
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

/**
 * Decode a project directory name back to a cwd path.
 *
 * KNOWN LIMITATION (severe — empirically observed via real CC project dirs):
 *   CC's encoding replaces multiple chars with '-', not just '/'. Confirmed cases:
 *   - '/' → '-'
 *   - '_' → '-'   (e.g. '/Users/foo/work_file' encodes to '-Users-foo-work-file')
 *   Likely also '.' and other non-alphanum, but not exhaustively verified.
 *
 *   Decoding is one-way lossy: '-Users-foo-work-file-AI-Crosery' decodes to
 *   '/Users/foo/work/file/AI/Crosery' — which is NOT the original cwd
 *   '/Users/foo/work_file/AI-Crosery'. There's no reliable inverse without an
 *   out-of-band index of original cwds.
 *
 *   Callers MUST treat decoded `cwd` as display-only. The `cwdIsLossy: true`
 *   flag on ProjectMeta makes this explicit. For canonical cwd, store the
 *   user-supplied path at session.create time (v2 — instances table already
 *   has cwd column, accurate for cc-server-created instances).
 */
function decodeProjectId(id: string): string {
  return id.replace(/-/g, '/');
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
