import { randomUUID } from 'node:crypto';
import type { ChatMessage } from './types.js';

/**
 * Parse raw JSONL session lines into a structured ChatMessage[].
 *
 * Behavior:
 * - System-injected user content (command tags, continuation summaries,
 *   system-reminder blocks, tool definitions) is filtered out.
 * - tool_use and tool_result blocks are paired by tool_use_id; the result
 *   text is attached onto the tool_use message.
 * - thinking blocks become their own messages.
 * - isMeta lines are skipped.
 *
 * Ported from yiliqi78/TOKENICODE src/lib/session-loader.ts.
 */
export function parseTranscript(rawLines: unknown[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const toolUseIdToIndex = new Map<string, number>();

  for (const raw of rawLines) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as Record<string, unknown>;
    if (msg.isMeta) continue;

    const ts = parseTs(msg.timestamp);

    const hasTopToolUseResult = 'tool_use_result' in msg || 'toolUseResult' in msg;
    const hasTopToolResult = 'tool_result' in msg || 'toolResult' in msg;
    if (hasTopToolUseResult || hasTopToolResult || msg.type === 'tool_result') {
      const message = msg.message as Record<string, unknown> | undefined;
      const blocks = pickContentArray(message?.content) ?? pickContentArray(msg.content) ?? [];
      const topResult = hasTopToolUseResult
        ? (msg.tool_use_result ?? msg.toolUseResult)
        : hasTopToolResult
          ? (msg.tool_result ?? msg.toolResult)
          : undefined;
      const topResultText = extractToolResultText(topResult);
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        const block = b as Record<string, unknown>;
        const tid = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined;
        if (!tid) continue;
        // The block-level content is the canonical plaintext payload (Bash
        // stdout, WebSearch markdown summary, Read file body, etc.) — claude
        // writes it as a string into the tool_result block itself. The
        // top-level `toolUseResult` is a structured side-channel that varies
        // per tool (e.g. WebSearch puts `{query, results, durationSeconds}`
        // there, with NO flat text field) and can't be rendered generically.
        // Prefer the block, fall back to the top-level only if the block is
        // empty (some tools push everything to the side-channel).
        const blockText = extractToolResultText(block.content ?? block.output);
        const text = blockText || topResultText;
        bindToolResult(messages, toolUseIdToIndex, tid, text);
      }
      if (msg.type === 'tool_result') {
        const tid = typeof msg.tool_use_id === 'string' ? msg.tool_use_id : undefined;
        bindToolResult(messages, toolUseIdToIndex, tid, extractToolResultText(msg.content ?? msg.output));
      } else if (hasTopToolUseResult || hasTopToolResult) {
        const tid = typeof msg.tool_use_id === 'string' ? msg.tool_use_id
                  : typeof msg.toolUseId === 'string' ? msg.toolUseId
                  : undefined;
        bindToolResult(messages, toolUseIdToIndex, tid, topResultText);
      }
      continue;
    }

    if (msg.type === 'user' || msg.type === 'human' || msg.role === 'user') {
      const message = msg.message as Record<string, unknown> | undefined;
      const blocks = pickContentArray(message?.content);
      const texts: string[] = [];
      const images: Array<{ mediaType: string; data: string }> = [];
      if (blocks) {
        for (const b of blocks) {
          if (b && typeof b === 'object') {
            const blk = b as Record<string, unknown>;
            if (blk.type === 'image') {
              const src = blk.source as Record<string, unknown> | undefined;
              const mediaType = stringField(src?.media_type);
              const data = stringField(src?.data);
              if (src?.type === 'base64' && mediaType && data) {
                images.push({ mediaType, data });
                continue;
              }
            }
          }
          const raw = extractTextFromBlock(b);
          if (!raw) continue;
          // Strip the <cc-concierge> wrapper FIRST so isSystemText doesn't
          // see the leading "<" and discard the entire bubble. After
          // stripping the user's real question is what's left.
          const t = stripConciergeContext(raw);
          if (!t.trim()) continue;
          // Slash-command invocation wrapped in <command-name>...</command-name>
          // is "system text" only structurally — pull out the readable
          // form so the transcript shows it instead of dropping it.
          if (isSystemText(t)) {
            const cmd = extractCommandInvocation(t);
            if (cmd) texts.push(cmd);
            continue;
          }
          texts.push(t);
        }
      } else if (typeof message?.content === 'string') {
        const cleaned = stripConciergeContext(message.content);
        if (cleaned.trim()) {
          if (isSystemText(cleaned)) {
            const cmd = extractCommandInvocation(cleaned);
            if (cmd) texts.push(cmd);
          } else {
            texts.push(cleaned);
          }
        }
      }
      const content = stripConciergeContext(texts.join(''));
      if (content.trim() || images.length > 0) {
        messages.push({
          id: stringField(msg.uuid) ?? newId(),
          role: 'user',
          type: 'text',
          content,
          ...(images.length > 0 ? { images } : {}),
          timestamp: ts ?? Date.now(),
        });
      }
    } else if (msg.type === 'assistant') {
      const message = msg.message as Record<string, unknown> | undefined;
      const blocks = pickContentArray(message?.content);
      if (!blocks) continue;
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        const block = b as Record<string, unknown>;
        if (block.type === 'text') {
          const text = stringField(block.text) ?? '';
          if (!text || isSystemText(text)) continue;
          messages.push({
            id: stringField(msg.uuid) ?? newId(),
            role: 'assistant',
            type: 'text',
            content: text,
            timestamp: ts ?? Date.now(),
          });
        } else if (block.type === 'tool_use') {
          const id = stringField(block.id) ?? newId();
          messages.push({
            id,
            role: 'assistant',
            type: 'tool_use',
            content: '',
            toolName: stringField(block.name),
            toolInput: block.input,
            timestamp: ts ?? Date.now(),
          });
          toolUseIdToIndex.set(id, messages.length - 1);
        } else if (block.type === 'thinking') {
          messages.push({
            id: newId(),
            role: 'assistant',
            type: 'thinking',
            content: stringField(block.thinking) ?? '',
            timestamp: ts ?? Date.now(),
          });
        }
      }
    }
  }

  return messages;
}

// Strip the <cc-concierge>...</cc-concierge> bootstrap block injected by
// the webui empty-state quick-ask. cli sees the full block (so the model
// has the persona + sessions brief) but ChatMessage.content returned to
// clients is sanitised so historical replays don't show the long context.
function stripConciergeContext(text: string): string {
  return text.replace(/<cc-concierge>[\s\S]*?<\/cc-concierge>\s*/g, '').trimStart();
}

// Slash-command user messages are written into jsonl as
//   <command-name>/foo</command-name>\n<command-args>bar</command-args>
// which isSystemText would otherwise discard wholesale. Pull out a clean
// human-readable form so the user's chip-driven invocation still appears
// in the transcript after a reload.
export function extractCommandInvocation(text: string): string | null {
  const nameMatch = text.match(/<command-name>\s*([^<]+?)\s*<\/command-name>/);
  if (!nameMatch) return null;
  const name = nameMatch[1].trim();
  const argsMatch = text.match(/<command-args>\s*([^<]*?)\s*<\/command-args>/);
  const args = argsMatch?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}

export function isSystemText(text: string): boolean {
  const t = text.trimStart();
  return (
    t.startsWith('<') ||
    t.startsWith('This session is being continued') ||
    /^Analysis:\s*\n/.test(t) ||
    /^Summary:\s*\n/.test(t) ||
    t.startsWith('In this environment you have access to') ||
    t.startsWith('Human:') ||
    t.includes('<system-reminder>') ||
    t.includes('</system-reminder>')
  );
}

function pickContentArray(v: unknown): unknown[] | null {
  return Array.isArray(v) ? v : null;
}

function extractTextFromBlock(b: unknown): string {
  if (typeof b === 'string') return b;
  if (b && typeof b === 'object') {
    const block = b as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') return block.text;
  }
  return '';
}

function extractToolResultText(p: unknown): string {
  if (p == null) return '';
  if (typeof p === 'string') return p;
  if (Array.isArray(p)) {
    return p.map(extractFromContentBlock).filter(Boolean).join('\n');
  }
  if (typeof p !== 'object') return '';
  const o = p as Record<string, unknown>;
  if (typeof o.stdout === 'string') return o.stdout;
  if (typeof o.output === 'string') return o.output;
  if (typeof o.text === 'string') return o.text;
  if (typeof o.content === 'string') return o.content;
  if (Array.isArray(o.content)) {
    return (o.content as unknown[]).map(extractFromContentBlock).filter(Boolean).join('\n');
  }
  return '';
}

// One element of a content[] array — claude wraps tool results into typed
// blocks beyond just {text}. Cover the variants we've seen in the wild:
//   {type:'text', text}              — Agent subagent reply, Read text file
//   {type:'image', source:{base64}}  — Read on a PNG/JPG, screenshots
//   {type:'tool_reference', tool_name}— ToolSearch matches
//   anything else                    — last-ditch JSON so the user sees structure
function extractFromContentBlock(x: unknown): string {
  if (typeof x === 'string') return x;
  if (!x || typeof x !== 'object') return '';
  const b = x as Record<string, unknown>;
  if (typeof b.text === 'string') return b.text;
  if (typeof b.content === 'string') return b.content;
  if (b.type === 'image') return '[image]';
  if (b.type === 'tool_reference' && typeof b.tool_name === 'string') {
    return `<${b.tool_name}>`;
  }
  try {
    return JSON.stringify(b);
  } catch {
    return '';
  }
}

function bindToolResult(
  messages: ChatMessage[],
  index: Map<string, number>,
  toolUseId: string | undefined,
  text: string
): void {
  if (!toolUseId) return;
  const i = index.get(toolUseId);
  if (i === undefined || !messages[i]) return;
  messages[i] = {
    ...messages[i],
    toolCompleted: true,
    ...(text ? { toolResultContent: text } : {}),
  };
}

function parseTs(ts: unknown): number | null {
  if (typeof ts === 'string') {
    const n = Date.parse(ts);
    return Number.isNaN(n) ? null : n;
  }
  if (typeof ts === 'number') return ts;
  return null;
}

function stringField(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function newId(): string {
  return randomUUID();
}
