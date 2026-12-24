import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createMcpServer,
  type McpServerOpts,
  type McpToolHandlers,
  TOOL_DESCRIPTIONS,
} from '../../src/faces/mcp.ts';

export interface ToolAnswer {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

export type McpTools = Record<
  keyof McpToolHandlers,
  (args?: Record<string, unknown>) => Promise<ToolAnswer>
>;

// umbel's tools as an agent reaches them: the real server and a real client,
// joined in this process. A call the server refuses throws its message.
export async function mcpTools(opts: McpServerOpts): Promise<McpTools> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'umbel-test', version: '0' });
  await createMcpServer(opts).connect(serverSide);
  await client.connect(clientSide);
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
