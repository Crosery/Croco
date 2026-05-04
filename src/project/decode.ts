import { existsSync } from 'node:fs';

export interface DecodeResult {
  cwd: string;
  lossy: boolean;
}

/**
 * Decode a CC project directory name back to an absolute cwd.
 *
 * CC encodes path separators and several other characters (notably '_' and '.')
 * all to '-', making naive reverse decoding ambiguous. This function uses
 * filesystem-probing greedy matching: split on '-', then for each prefix try
 * combining adjacent parts with hyphen / space / dot separators (longest first)
 * and prefer the candidate that points to an existing directory. Consecutive
 * empty parts ('--') represent a literal '.', supporting hidden directories
 * like '.claude'.
 *
 * Preferred source of truth is the JSONL `cwd` field (see jsonl-reader);
 * this function is only invoked when no session has recorded a cwd.
 *
 * Ported from yiliqi78/TOKENICODE src-tauri/src/lib.rs::decode_project_name().
 */
export function decodeProjectDir(encoded: string): DecodeResult {
  const isWindows = encoded.length >= 2 && /^[A-Za-z]-/.test(encoded);
  let trimmed: string;
  let root: string;
  let sep: string;
  if (isWindows) {
    root = `${encoded[0]}:\\`;
    trimmed = encoded.slice(2);
    sep = '\\';
  } else {
    root = '/';
    trimmed = encoded.startsWith('-') ? encoded.slice(1) : encoded;
    sep = '/';
  }

  const parts = trimmed.split('-');
  if (parts.length === 0 || (parts.length === 1 && parts[0] === '')) {
    return { cwd: root, lossy: false };
  }

  const decoded: string[] = [];
  let i = 0;
  const LOOKAHEAD = 10;

  while (i < parts.length) {
    const parent = decoded.length === 0 ? root : root + decoded.join(sep);

    // Consecutive empty parts → literal dots (e.g. ".claude" encoded as "--claude")
    if (parts[i] === '') {
      const start = i;
      while (i < parts.length && parts[i] === '') i++;
      const dotCount = i - start;
      if (i >= parts.length) {
        decoded.push('.'.repeat(dotCount));
        continue;
      }
      const prefix = '.'.repeat(dotCount);
      const max = Math.min(parts.length, i + LOOKAHEAD);
      let matched = false;
      for (let j = max; j > i && !matched; j--) {
        for (const joiner of ['-', ' ', '.']) {
          const candidate = prefix + parts.slice(i, j).join(joiner);
          if (existsSync(joinSep(parent, candidate, sep))) {
            decoded.push(candidate);
            i = j;
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        decoded.push(prefix + parts[i]);
        i++;
      }
      continue;
    }

    const max = Math.min(parts.length, i + LOOKAHEAD);
    let matched = false;
    for (let j = max; j > i && !matched; j--) {
      for (const joiner of ['-', ' ', '.']) {
        const candidate = parts.slice(i, j).join(joiner);
        if (existsSync(joinSep(parent, candidate, sep))) {
          decoded.push(candidate);
          i = j;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      decoded.push(parts[i]);
      i++;
    }
  }

  const cwd = root + decoded.join(sep);
  return { cwd, lossy: !existsSync(cwd) };
}

function joinSep(parent: string, child: string, sep: string): string {
  return parent.endsWith(sep) ? parent + child : parent + sep + child;
}
