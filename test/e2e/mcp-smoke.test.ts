import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS } from '../../src/faces/mcp.ts';

// `umbel mcp` as an agent's host starts it: a process, spoken to on stdio.

const MAIN = join(import.meta.dir, '../../src/main.ts');

async function withServer(body: (client: Client) => Promise<void>): Promise<void> {
  const state = await mkdtemp(join(tmpdir(), 'umbel-mcp-smoke-'));
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: 'bun',
        args: ['run', MAIN, 'mcp'],
        env: { ...getDefaultEnvironment(), UMBEL_STATE: state },
      }),
    );
    await body(client);
  } finally {
    await client.close();
    await rm(state, { recursive: true, force: true });
  }
}

describe('mcp-smoke', () => {
  test('serves its instructions and every tool, each with its description', async () => {
    await withServer(async (client) => {
      expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
      const { tools } = await client.listTools();
      const described = Object.fromEntries(tools.map((t) => [t.name, t.description]));
      expect(described).toEqual(TOOL_DESCRIPTIONS);
      // A field the tool does not know is refused by a client that checks too.
      for (const tool of tools) expect(tool.inputSchema.additionalProperties).toBe(false);
    });
  });

  test('serves umbel_help: the index, then a topic', async () => {
    await withServer(async (client) => {
      const help = async (args: Record<string, unknown>): Promise<string> => {
        const { content } = await client.callTool({ name: 'umbel_help', arguments: args });
        return (content as Array<{ text: string }>)[0]?.text ?? '';
      };
      const index = await help({});
      for (const topic of ['umbel_help topics', 'lifecycle', 'workflow', 'providers']) {
        expect(index).toContain(topic);
      }
      const workflow = await help({ topic: 'workflow' });
      for (const part of ['workers:', 'steps:', '{{ steps.NAME.outputs.KEY }}']) {
        expect(workflow).toContain(part);
      }
    });
  });

  test('SERVER_INSTRUCTIONS contains fork-decision and lifecycle markers', () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(1500);
    expect(SERVER_INSTRUCTIONS).toContain('USE umbel');
    expect(SERVER_INSTRUCTIONS).toContain("USE your host's subagent");
    expect(SERVER_INSTRUCTIONS).toContain('Lifecycle:');
    expect(SERVER_INSTRUCTIONS).toContain('umbel_send does NOT wait');
    expect(SERVER_INSTRUCTIONS).toContain('umbel_help');
  });

  // Every one is in the context of every agent that has umbel connected.
  test('each tool description stays short', () => {
    for (const [name, text] of Object.entries(TOOL_DESCRIPTIONS)) {
      expect(`${name} ${text.length < 260}`).toBe(`${name} true`);
    }
  });

  // ---------------------------------------------------------------------------
  // Regression: process must EXIT when stdin closes (parent death)
  // ---------------------------------------------------------------------------
  //
  // Production bug: `umbel mcp` blocked forever on a Promise that only resolved
  // on opts.signal — which the CLI never passes. On stdin EOF (the MCP client /
  // parent dying) the process reparented to launchd and busy-looped a CPU core
  // (stdin left flowing on an EOF'd pipe). Every session reconnect leaked one.
  //
  // Spawns the real `umbel mcp` subprocess, completes the initialize handshake
  // (so start() has registered its stdin listeners — the exact leak state),
  // then closes stdin and asserts the process exits promptly. Pre-fix:
  // proc.exited never resolves → loses the race against the timeout.

  test('umbel mcp exits promptly when stdin closes (no orphan/spin)', async () => {
    const subTmp = await mkdtemp(join(tmpdir(), 'umbel-mcp-exit-'));

    const proc = Bun.spawn(['bun', 'run', MAIN, 'mcp'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, UMBEL_STATE: subTmp },
    });

    const init = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
    proc.stdin.write(`${init}\n`);
    await proc.stdin.flush();
    // The answer says the server is up; closing stdin is what a dead parent does.
    await proc.stdout.getReader().read();
    await proc.stdin.end();

    const TIMEOUT = Symbol('timeout');
    const result = await Promise.race([proc.exited, Bun.sleep(20_000).then(() => TIMEOUT)]);

    if (result === TIMEOUT) {
      proc.kill('SIGKILL');
      throw new Error('umbel mcp did not exit within 20s of stdin close — orphan/leak regression');
    }

    // Any prompt exit proves it didn't hang/spin.
    expect(typeof result).toBe('number');

    await rm(subTmp, { recursive: true, force: true });
  });
});
