import { describe, expect, test } from 'bun:test';
import { bench } from '../support/bench.ts';
import { withMcpProcess } from '../support/mcp.ts';
import { recordedSession } from '../support/session.ts';

// umbel#98: `umbel mcp` gave its tools an empty environment, so a server
// started with UMBEL_STATE worked on ~/.umbel instead. A conductor's wait on a
// worker it had just spawned found no such session and reported it dead.

const at = bench();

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
