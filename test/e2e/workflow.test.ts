import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eventMtime, listSessionNames, readDead } from '../../src/adapters/state/index.ts';
import { runWorkflow } from '../../src/operations/run/workflow.ts';
import { bench } from '../support/bench.ts';
import { fakeOpts } from '../support/fakes.ts';
import { listSessions } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const at = bench();

type RunOpts = Parameters<typeof runWorkflow>[0];

// Runs a workflow file that lies in the directory its workers work in.
async function runYaml(yaml: string, opts: Partial<RunOpts> = {}) {
  const file = join(at.cwd, 'workflow.yaml');
  await writeFile(file, yaml);
  const { bin, env } = fakeOpts(at, { env: opts.env });
  return await runWorkflow({ file, bin, ...opts, env });
}

describe('workflow', () => {
  // A directory that holds the home directory cannot be closed to a worker, so
  // the refusal says the option reached the spawn (umbel#92).
  test('readOnly asks for a read-only worker', async () => {
    const { failedStep } = await runYaml(
      'workers:\n  a: { cwd: "/", readOnly: true }\nsteps:\n  - { run: a, prompt: hi }\n',
    );
    expect(failedStep?.error.message).toMatch(/read-only/);
  });

  test('clean asks for a clean worker', async () => {
    const { failedStep } = await runYaml(
      'workers:\n  a: { cwd: ".", provider: codex, clean: true }\nsteps:\n  - { run: a, prompt: hi }\n',
    );
    expect(failedStep?.error.message).toMatch(/--clean is not supported/);
  });

  test('two-step sequential workflow (needs) runs step1 then step2', async () => {
    const result = await runYaml(`
workers:
  one: { cwd: "." }
  two: { cwd: "." }

steps:
  - run: one
    prompt: "step one prompt"
    outputs:
      result: assistant_last_message

  - run: two
    needs: [one]
    prompt: "step two prompt using {{ steps.one.outputs.result }}"
    outputs:
      result: assistant_last_message
`);

    expect(result.status).toBe('completed');
    expect(result.outputs.one?.result).toContain('Response to: step one prompt');
    // step2's prompt includes the substituted step1 output
    expect(result.outputs.two?.result).toContain('Response to: step two prompt using');
  });

  test('assistant_last_message output substitution works', async () => {
    const result = await runYaml(`
workers:
  one: { cwd: "." }
  two: { cwd: "." }

steps:
  - run: one
    prompt: "produce output"
    outputs:
      msg: assistant_last_message

  - run: two
    needs: [one]
    prompt: "got: {{ steps.one.outputs.msg }}"
`);

    expect(result.status).toBe('completed');
    expect(result.outputs.one?.msg).toContain('Response to: produce output');
  });

  test('a step whose worker does not start fails the run, and no later step runs', async () => {
    const result = await runYaml(
      `
workers:
  one: { cwd: "." }
  two: { cwd: "." }

steps:
  - { run: one, prompt: "will fail" }
  - { run: two, needs: [one], prompt: "should not run" }
`,
      { env: { FAKE_CLAUDE_EXIT_AT_START: '1' } },
    );

    expect(result.status).toBe('failed');
    expect(result.failedStep?.worker).toBe('one');
    expect(result.outputs.two).toBeUndefined();
  });
  // Each step waits for a file that the other's turn makes, so neither can finish
  // before both have started.
  test('two steps that need nothing of each other run at once', async () => {
    const result = await runYaml(`
workers:
  one: { cwd: ".", env: { FAKE_CLAUDE_BACKGROUND_CMD: "touch one-started" } }
  two: { cwd: ".", env: { FAKE_CLAUDE_BACKGROUND_CMD: "touch two-started" } }

steps:
  - run: one
    prompt: "go"
    wait: { any: [{ file: two-started }, { timeout: 20s }] }

  - run: two
    prompt: "go"
    wait: { any: [{ file: one-started }, { timeout: 20s }] }
`);

    expect(result.failedStep).toBeUndefined();
    expect(result.status).toBe('completed');
  });

  test('a step that fails stops the steps beside it', async () => {
    const result = await runYaml(`
workers:
  dies: { cwd: ".", env: { FAKE_CLAUDE_DIE_MS: "200" } }
  slow: { cwd: ".", env: { FAKE_CLAUDE_DELAY: "20000" } }

steps:
  - { run: dies, prompt: "go" }
  - { run: slow, prompt: "go", outputs: { answer: assistant_last_message } }
`);

    expect(result.failedStep?.worker).toBe('dies');
    // Left alone it would have answered, and the run would have waited for that.
    expect(result.outputs.slow).toBeUndefined();
  });

  test('the record of a failed step stays, and says how its worker ended', async () => {
    const result = await runYaml(`
workers:
  fine: { cwd: "." }
  dies: { cwd: ".", env: { FAKE_CLAUDE_DIE_MS: "200", FAKE_CLAUDE_EXIT_CODE: "7" } }

steps:
  - { run: fine, prompt: "go" }
  - { run: dies, needs: [fine], prompt: "go" }
`);

    expect(result.failedStep?.worker).toBe('dies');
    const [name, ...others] = await listSessionNames(at.env);
    expect(others).toEqual([]);
    expect(name).toStartWith('dies-');
    expect(await readDead(name ?? '', at.env)).toMatchObject({
      exitCode: 7,
      paneSnapshot: expect.stringContaining('dying now'),
    });
  });

  test('a run that fails leaves no worker running', async () => {
    const result = await runYaml(`
workers:
  first: { cwd: "." }
  hangs: { cwd: ".", env: { FAKE_CLAUDE_DELAY: "60000" } }

steps:
  - { run: first, prompt: "go" }
  - { run: hangs, needs: [first], prompt: "go", wait: { timeout: 500ms } }
`);

    expect(result.failedStep?.worker).toBe('hangs');
    const running = (await listSessions(at.env)).filter((name) => /^(first|hangs)-/.test(name));
    expect(running).toEqual([]);
  });

  test('workflow aborted via AbortSignal returns failed status', async () => {
    const ac = new AbortController();
    const run = runYaml(
      'workers:\n  one: { cwd: "." }\nsteps:\n  - { run: one, prompt: "slow" }\n',
      {
        env: { FAKE_CLAUDE_DELAY: '60000' },
        signal: ac.signal,
      },
    );
    await until('the turn has begun', async () => {
      const [worker] = await listSessionNames(at.env);
      return worker !== undefined && (await eventMtime(worker, 'turn-start', at.env));
    });
    ac.abort();

    expect((await run).status).toBe('failed');
  });
  test('outputs with file:/absolute/path reads file content', async () => {
    // Create the output file that fake-claude will "produce"
    const outputFile = join(at.root, 'output.md');
    await writeFile(outputFile, 'file output content', 'utf8');

    const result = await runYaml(`
workers:
  one: { cwd: "." }

steps:
  - run: one
    prompt: "produce file output"
    outputs:
      doc: "file:${outputFile}"
`);

    expect(result.status).toBe('completed');
    expect(result.outputs.one?.doc).toBe('file output content');
  });
});
