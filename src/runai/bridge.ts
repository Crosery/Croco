import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export interface Tool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface RunaiBridgeOpts {
  runaiBinary: string;
}

export class RunaiBridge {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;

  constructor(private readonly opts: RunaiBridgeOpts) {}

  async start(): Promise<void> {
    if (this.client) throw new Error('bridge already started');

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
    this.transport = transport;
    this.client = client;
  }

  async stop(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    if (client) {
      try {
        await client.close();
      } catch {
        // client.close() delegates to transport.close(); if it threw, fall through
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
}
