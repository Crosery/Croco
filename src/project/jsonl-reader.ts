import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { isSystemText } from './transcript-parser.js';

export interface SessionMetadata {
  cwd: string | null;
  firstUserPreview: string | null;
  firstMessageAt: number | null;
  lastMessageAt: number | null;
  messageCount: number;
}

const PREVIEW_MAX = 100;

/**
 * Read JSONL session file and extract metadata in a single streaming pass.
 *
 * `messageCount` excludes lines that fail JSON.parse (matches prior behavior).
 * `cwd` is the first non-null `cwd` field encountered — CC writes the
 * authoritative absolute path on each user/assistant message.
 * `firstUserPreview` is the first user-typed text content, with system-injected
 * messages (command tags, continuation summaries) skipped.
 *
 * Use the `fast` option when the caller does not need accurate `messageCount`
 * (e.g. flat session listing in the sidebar): the scanner stops as soon as
 * cwd, firstUserPreview and firstMessageAt are all populated, slashing per-file
 * IO for large transcripts. lastMessageAt and messageCount fall back to null/0.
 */
export async function readSessionMetadata(
  filePath: string,
  opts: { fast?: boolean } = {}
): Promise<SessionMetadata> {
  const meta: SessionMetadata = {
    cwd: null,
    firstUserPreview: null,
    firstMessageAt: null,
    lastMessageAt: null,
    messageCount: 0,
  };

  // hold the underlying ReadStream separately — `rl.close()` only ends the
  // readline interface, it does NOT close the input stream's fd. without an
  // explicit stream.destroy() in the early-break path, every fast scan leaks
  // one fd. for-await completion path also gets a finally-destroy as a belt-
  // and-suspenders against partial-read errors.
  const stream = createReadStream(filePath, { encoding: 'utf-8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      meta.messageCount++;
      if (typeof parsed !== 'object' || parsed === null) continue;
      const o = parsed as Record<string, unknown>;

      if (meta.cwd === null && typeof o.cwd === 'string') {
        meta.cwd = o.cwd;
      }

      const ts = extractTimestamp(o);
      if (ts !== null) {
        if (meta.firstMessageAt === null) meta.firstMessageAt = ts;
        meta.lastMessageAt = ts;
      }

      if (meta.firstUserPreview === null && isUserMessage(o)) {
        const text = extractUserText(o);
        if (text !== null) meta.firstUserPreview = text;
      }

      if (opts.fast && meta.cwd !== null && meta.firstUserPreview !== null && meta.firstMessageAt !== null) {
        rl.close();
        break;
      }
    }
  } finally {
    if (!stream.destroyed) stream.destroy();
  }

  return meta;
}

function isUserMessage(o: Record<string, unknown>): boolean {
  return o.type === 'user' || o.type === 'human' || o.role === 'user';
}

function extractUserText(o: Record<string, unknown>): string | null {
  const message = o.message as Record<string, unknown> | undefined;
  const content = message?.content;
  let raw = '';
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (typeof b === 'string') { raw += b; continue; }
      if (b && typeof b === 'object') {
        const block = b as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string') raw += block.text;
      }
    }
  }
  if (!raw || isSystemText(raw)) return null;
  return collapse(raw).slice(0, PREVIEW_MAX);
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function extractTimestamp(o: Record<string, unknown>): number | null {
  const ts = o.timestamp;
  if (typeof ts === 'string') {
    const n = Date.parse(ts);
    return Number.isNaN(n) ? null : n;
  }
  if (typeof ts === 'number') return ts;
  return null;
}
