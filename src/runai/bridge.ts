import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { rootLogger } from '../log.js';

const log = rootLogger.child('runai');

export interface Tool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface RunaiBridgeOpts {
  runaiBinary: string;
  restartDelayMs?: number; // default 60_000; tests can pass smaller
}

export class RunaiBridge {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private aliveFlag = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private broadcast: ((n: object) => void) | null = null;
  private stopped = false;

  constructor(private readonly opts: RunaiBridgeOpts) {}

  setBroadcast(broadcast: (n: object) => void): void {
    this.broadcast = broadcast;
  }

  isAlive(): boolean {
    return this.aliveFlag;
  }

  async start(): Promise<void> {
    if (this.client) throw new Error('bridge already started');
    this.stopped = false;

    const transport = new StdioClientTransport({
      command: this.opts.runaiBinary,
      args: ['mcp-serve'],
    });
    const client = new Client(
      { name: 'cc-server', version: '0.1.0' },
      { capabilities: {} }
    );
    try {
      await client.connect(transport);
    } catch (err) {
      await transport.close().catch(() => {});
      throw err;
    }

    // Detect transport death: chain onto existing onclose if any
    const origOnClose = transport.onclose?.bind(transport);
    transport.onclose = (): void => {
      this.aliveFlag = false;
      this.client = null;
      this.transport = null;
      log.warn('runai transport closed unexpectedly');
      this.alert('warn', 'runai bridge died');
      if (!this.stopped) this.scheduleRestart();
      if (origOnClose) origOnClose();
    };

    this.transport = transport;
    this.client = client;
    this.aliveFlag = true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    this.aliveFlag = false;
    if (client) {
      try {
        await client.close();
      } catch {
        // fall through to transport close
      }
    }
    if (transport) {
      await transport.close().catch(() => {});
    }
  }

  async tools(): Promise<Tool[]> {
    if (!this.client) throw new Error('bridge not started');
    const result = await this.client.listTools();
    return result.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  async call(name: string, args: unknown): Promise<unknown> {
    if (!this.client) throw new Error('bridge not started');
    return this.client.callTool({ name, arguments: args as Record<string, unknown> });
  }

  private scheduleRestart(): void {
    if (this.restartTimer || this.stopped) return;
    const delay = this.opts.restartDelayMs ?? 60_000;
    this.restartTimer = setTimeout(async () => {
      this.restartTimer = null;
      if (this.stopped) return;
      try {
        await this.start();
        this.alert('info', 'runai bridge recovered');
      } catch (err) {
        log.error('runai restart failed', { error: err instanceof Error ? err.message : String(err) });
        this.scheduleRestart();
      }
    }, delay);
  }

  private alert(level: 'info' | 'warn' | 'error', message: string): void {
    if (!this.broadcast) return;
    try {
      this.broadcast({
        jsonrpc: '2.0',
        method: 'system.alert',
        params: { level, source: 'runai', message },
      });
    } catch (err) {
      log.error('alert broadcast failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
