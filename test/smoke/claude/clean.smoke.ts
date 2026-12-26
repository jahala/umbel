import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Server } from 'bun';
import { smokeBench, smokeDescribe } from '../helpers.ts';

// What a clean worker knows is what its CLI sends to the model, so the model here
// is a server that keeps every request (umbel#210). It costs nobody a subscription,
// and the claude home is an empty one with a marker in each place claude reads.

function reply(text: string): Response {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6' };
  const usage = { input_tokens: 1, output_tokens: 1 };
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
    { type: 'message_stop' },
  ];
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

const described = (name: string): string =>
  `---\nname: ${name.toLowerCase()}\ndescription: ${name}\n---\n`;

smokeDescribe('claude', 'claude: a clean worker', () => {
  const b = smokeBench(['CLAUDE_CONFIG_DIR']);
  let model: Server<undefined>;
  let sent = '';

  beforeAll(async () => {
    const home = b.env.CLAUDE_CONFIG_DIR ?? '';
    const memory = `projects/${b.cwd.replace(/[^a-zA-Z0-9]/g, '-')}/memory/MEMORY.md`;
    const command = 'echo PLANTED_HOOK';
    const files: Record<string, string> = {
      [join(home, '.claude.json')]: JSON.stringify({
        hasCompletedOnboarding: true,
        projects: { [b.cwd]: { hasTrustDialogAccepted: true } },
      }),
      [join(home, 'settings.json')]: JSON.stringify({
        language: 'PLANTED_SETTING',
        hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }] },
      }),
      [join(home, 'CLAUDE.md')]: 'PLANTED_USER_INSTRUCTIONS',
      [join(home, memory)]: '- PLANTED_MEMORY',
      [join(home, 'skills/one/SKILL.md')]: described('PLANTED_USER_SKILL'),
      [join(home, 'agents/one.md')]: described('PLANTED_USER_AGENT'),
      [join(b.cwd, 'CLAUDE.md')]: 'PLANTED_PROJECT_INSTRUCTIONS',
      [join(b.cwd, 'CLAUDE.local.md')]: 'PLANTED_LOCAL_INSTRUCTIONS',
      [join(b.cwd, '.claude/skills/two/SKILL.md')]: described('PLANTED_PROJECT_SKILL'),
      [join(dirname(b.cwd), 'CLAUDE.md')]: 'PLANTED_PARENT_INSTRUCTIONS',
    };
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${text}\n`);
    }
    model = Bun.serve({
      port: 0,
      fetch: async (request) => {
        sent += await request.text();
        return reply('OK');
      },
    });
    Object.assign(b.env, {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
      ANTHROPIC_AUTH_TOKEN: 'none',
    });
  });

  afterAll(() => model.stop(true));

  async function told(flags: string[]): Promise<string[]> {
    sent = '';
    const answer = await b.umbel(['-p', 'Say OK', '--cwd', b.cwd, '--unattended', ...flags]);
    expect(answer).toMatchObject({ code: 0, stdout: 'OK\n' });
    return [...new Set(sent.match(/PLANTED_[A-Z_]+/g))].sort();
  }

  test('a worker is told what the person set up, and a clean one none of it', async () => {
    expect(await told([])).toEqual([
      'PLANTED_HOOK',
      'PLANTED_LOCAL_INSTRUCTIONS',
      'PLANTED_MEMORY',
      'PLANTED_PARENT_INSTRUCTIONS',
      'PLANTED_PROJECT_INSTRUCTIONS',
      'PLANTED_PROJECT_SKILL',
      'PLANTED_SETTING',
      'PLANTED_USER_AGENT',
      'PLANTED_USER_INSTRUCTIONS',
      'PLANTED_USER_SKILL',
    ]);
    expect(await told(['--clean'])).toEqual([]);
  }, 90_000);
});
