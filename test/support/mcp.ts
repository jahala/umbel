import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createMcpServer,
  type McpServerOpts,
  type McpToolHandlers,
  TOOL_DESCRIPTIONS,
} from '../../src/faces/mcp.ts';
import { MAIN } from './cli.ts';

interface ToolAnswer {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

export type McpTools = Record<
  keyof McpToolHandlers,
  (args?: Record<string, unknown>) => Promise<ToolAnswer>
>;

// `umbel mcp` as an agent's host starts it: a process, spoken to on stdio.
export async function withMcpProcess<T>(
  env: Record<string, string>,
  body: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: 'umbel-test', version: '0' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: 'bun',
        args: ['run', MAIN, 'mcp'],
        env: { ...(process.env as Record<string, string>), ...env },
      }),
    );
    return await body(client);
  } finally {
    await client.close();
  }
}

// The real server and a real client, joined in this process.
export async function mcpClient(opts: McpServerOpts): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'umbel-test', version: '0' });
  await createMcpServer(opts).connect(serverSide);
  await client.connect(clientSide);
  return client;
}

// umbel's tools as an agent reaches them. A call the server refuses throws its
// message.
export async function mcpTools(opts: McpServerOpts): Promise<McpTools> {
  const client = await mcpClient(opts);
  const call =
    (name: string) =>
    async (args: Record<string, unknown> = {}): Promise<ToolAnswer> => {
      const answer = (await client.callTool({ name, arguments: args })) as ToolAnswer & {
        isError?: boolean;
      };
      if (answer.isError === true) throw new Error(answer.content[0]?.text);
      return answer;
    };
  return Object.fromEntries(
    Object.keys(TOOL_DESCRIPTIONS).map((name) => [name, call(name)]),
  ) as McpTools;
}
