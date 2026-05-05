import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { rootLogger } from '../log.js';
import type { SdkMessage } from './types.js';

const log = rootLogger.child('session.sdk');

export interface SdkProcessOpts {
  binary: string;
  cwd: string;
  model?: string;
  resumeFromSessionId?: string;
}

export class SdkProcess extends EventEmitter {
  private child: ChildProcess | null = null;
  private buffer = '';

  constructor(private readonly opts: SdkProcessOpts) {
    super();
  }

  start(): void {
    if (this.child) throw new Error('process already started');

    // claude 2.1.123 requires --verbose when --output-format=stream-json is set,
    // otherwise child exits 1 with: "When using --print, --output-format=stream-json requires --verbose"
    // --include-partial-messages enables true token-level streaming: emits stream_event
    // notifications (message_start / content_block_start|delta|stop / message_stop) in
    // addition to the message-level assistant / result events.
    // --settings alwaysThinkingEnabled=true is the actual switch that makes the cli
    // emit `thinking` content blocks (verified against TOKENICODE's spawn code on github);
    // --effort high tunes thinking depth for opus, ignored on models without thinking.
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--effort', 'high',
      '--settings', '{"alwaysThinkingEnabled":true}',
    ];
    if (this.opts.model) args.push('--model', this.opts.model);
    if (this.opts.resumeFromSessionId) args.push('--resume', this.opts.resumeFromSessionId);

    try {
      this.child = spawn(this.opts.binary, args, {
        cwd: this.opts.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // EBADF here is usually a node child_process pipe-table race, not fd exhaustion;
      // ENOENT = wrong binary path; EACCES = non-executable. Restarting cc-server
      // clears the in-process fd table state and is the fastest fix.
      const code = (err as NodeJS.ErrnoException)?.code ?? '';
      const hint =
        code === 'EBADF'
          ? 'node child_process 的 fd 表状态异常，重启 cc-server 即可恢复（不是系统 fd 耗尽）'
          : code === 'ENOENT'
          ? `binary 路径不存在: ${this.opts.binary}，检查 paths.claude_binary 配置`
          : code === 'EACCES'
          ? `binary 不可执行: ${this.opts.binary}，chmod +x 后重试`
          : '检查 binary 路径与 stdio 状态';
      throw new Error(`spawn ${this.opts.binary} failed (${msg}). ${hint}`);
    }

    this.child.stdout!.on('data', (chunk: Buffer) => this.handleStdout(chunk.toString('utf8')));
    this.child.stderr!.on('data', (chunk: Buffer) => {
      log.warn('stderr', { data: chunk.toString('utf8').trim() });
    });
    this.child.on('exit', (code, signal) => {
      this.emit('exit', { code, signal });
    });
    this.child.on('error', (err) => {
      this.emit('error', err);
    });
  }

  // content can be a plain string (single-text-block shorthand) or an array
  // of Anthropic Messages API content blocks — typically [{type:'text',text}]
  // plus zero or more {type:'image', source:{type:'base64', media_type, data}}.
  // Forwarded verbatim into the cli's stream-json stdin; the cli passes it
  // through to the API.
  send(content: string | unknown[]): void {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('process not running');
    }
    const msg = { type: 'user', message: { role: 'user', content } };
    this.child.stdin.write(JSON.stringify(msg) + '\n');
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (this.child && !this.child.killed) {
      this.child.kill(signal);
    }
  }

  pid(): number | null {
    return this.child?.pid ?? null;
  }

  private handleStdout(text: string): void {
    this.buffer += text;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as SdkMessage;
        this.emit('message', msg);
      } catch (err) {
        log.error('malformed stream-json line', {
          line,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
