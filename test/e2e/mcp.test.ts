import { describe, expect, test } from 'bun:test';
import { SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS } from '../../src/faces/mcp.ts';
import { bench } from '../support/bench.ts';
import { MAIN } from '../support/cli.ts';
import { withMcpProcess } from '../support/mcp.ts';
import { recordedSession } from '../support/session.ts';

// `umbel mcp` as an agent's host starts it: a process, spoken to on stdio.

const at = bench();

describe('mcp-smoke', () => {
  test('serves its instructions and every tool, each with its description', async () => {
    await withMcpProcess(at.env, async (client) => {
      expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
      const { tools } = await client.listTools();
      const described = Object.fromEntries(tools.map((t) => [t.name, t.description]));
      expect(described).toEqual(TOOL_DESCRIPTIONS);
      // A field the tool does not know is refused by a client that checks too.
      for (const tool of tools) expect(tool.inputSchema.additionalProperties).toBe(false);
    });
  });

  test('serves umbel_help: the index, then a topic', async () => {
    await withMcpProcess(at.env, async (client) => {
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
    const proc = Bun.spawn(['bun', 'run', MAIN, 'mcp'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...at.env },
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
  });
});

// umbel#98: `umbel mcp` gave its tools an empty environment, so a server
// started with UMBEL_STATE worked on ~/.umbel instead. A conductor's wait on a
// worker it had just spawned found no such session and reported it dead.

describe('umbel mcp', () => {
  test('works in the state root it is started with', async () => {
    // A worker recorded in this state root and nowhere else.
    await recordedSession('here', at.env);

    // `all`: the session has no worker, and a listing is live sessions unless it is
    // asked for every one (umbel#70). The root it answers from is what this proves.
    const listed = await withMcpProcess(at.env, (client) =>
      client.callTool({ name: 'umbel_status', arguments: { all: true } }),
    );
    const text = (listed.content as Array<{ text: string }>)[0]?.text ?? '[]';
    expect((JSON.parse(text) as Array<{ name: string }>).map((e) => e.name)).toEqual(['here']);
  });
});
