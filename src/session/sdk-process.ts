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
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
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
      // typical causes: EBADF when zombie children exhaust pipe fds; ENOENT
      // when the cli binary path is wrong; EACCES on a non-executable path
      throw new Error(`spawn ${this.opts.binary} failed (${msg}). 通常因为 cc 子进程残留过多耗尽 fd 资源，可重启 server 或清理 zombie 进程`);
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

  send(content: string): void {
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
