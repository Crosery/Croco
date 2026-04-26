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
    this.transport = new StdioClientTransport({
      command: this.opts.runaiBinary,
      args: ['mcp-serve'],
    });
    this.client = new Client(
      { name: 'cc-server', version: '0.1.0' },
      { capabilities: {} }
    );
    await this.client.connect(this.transport);
  }

  async stop(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
    if (this.transport) {
      await this.transport.close();
      this.transport = null;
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
