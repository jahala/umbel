import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSessionNames, readDead } from '../../src/adapters/state/index.ts';
import { killSession } from '../../src/adapters/tmux.ts';
import { SessionDeadError } from '../../src/core/errors.ts';
import { runWorkflow } from '../../src/operations/run/workflow.ts';
import { CLAUDE_BOX } from '../support/claude-screen.ts';

// ---------------------------------------------------------------------------
// Test isolation
// ---------------------------------------------------------------------------

const RUN_ID = randomBytes(4).toString('hex');
let tmpDir = '';
let jsonlDir = '';

async function setup(): Promise<Record<string, string | undefined>> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-wf-test-'));
  // All JSONL files go into a flat dir; we override discoverSessionJsonl to look by name
  jsonlDir = join(tmpDir, 'jsonl');
  await mkdir(jsonlDir, { recursive: true });
  return { UMBEL_STATE: tmpDir };
}

function sessionTag(suffix: string): string {
  return `t${RUN_ID}${suffix}`;
}

const CREATED: string[] = [];

afterEach(async () => {
  await Promise.all(CREATED.splice(0).map((n) => killSession(n).catch(() => undefined)));
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
    jsonlDir = '';
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// discoverSessionJsonl over the flat dir: fake-claude writes
// ${FAKE_CLAUDE_JSONL_DIR}/<its session id>.jsonl, with no per-cwd folder.
async function _sessionAwareDiscover(opts: {
  sessionName: string;
  cwd: string;
  workerSession: string;
  projectsRoot?: string;
  timeoutMs?: number;
}): Promise<string> {
  const path = join(jsonlDir, `${opts.workerSession}.jsonl`);
  const deadline = Date.now() + (opts.timeoutMs ?? 5000);
  let delay = 50;

  while (true) {
    try {
      await stat(path);
      return path;
    } catch {
      // not yet
    }
    if (Date.now() + delay > deadline) {
      throw new SessionDeadError(opts.sessionName, 'JSONL file did not appear within timeout');
    }
    await Bun.sleep(delay);
    delay = Math.min(delay * 2, 200);
  }
}

function makeWorkflowOpts(
  env: Record<string, string | undefined>,
  file: string,
): Parameters<typeof runWorkflow>[0] {
  return {
    file,
    bin: join(import.meta.dir, '../fixtures/fake-claude.sh'),
    env: {
      ...env,
      FAKE_CLAUDE_JSONL_DIR: jsonlDir,
      FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('workflow', () => {
  // A directory that holds the home directory cannot be closed to a worker, so
  // the refusal says the option reached the spawn (umbel#92).
  test('readOnly asks for a read-only worker', async () => {
    const env = await setup();
    const file = join(tmpDir, 'read-only.yaml');
    await writeFile(
      file,
      'workers:\n  a: { cwd: "/", readOnly: true }\nsteps:\n  - { run: a, prompt: hi }\n',
    );
    const { failedStep } = await runWorkflow(makeWorkflowOpts(env, file));
    expect(failedStep?.error.message).toMatch(/read-only/);
  });

  test('clean asks for a clean worker', async () => {
    const env = await setup();
    const file = join(tmpDir, 'clean.yaml');
    await writeFile(
      file,
      'workers:\n  a: { cwd: ".", provider: codex, clean: true }\nsteps:\n  - { run: a, prompt: hi }\n',
    );
    const { failedStep } = await runWorkflow(makeWorkflowOpts(env, file));
    expect(failedStep?.error.message).toMatch(/--clean is not supported/);
  });

  test('two-step sequential workflow (needs) runs step1 then step2', async () => {
    const env = await setup();
    const step1 = sessionTag('s1');
    const step2 = sessionTag('s2');

    const yaml = `
workers:
  ${step1}: { cwd: "${tmpDir}" }
  ${step2}: { cwd: "${tmpDir}" }

steps:
  - run: ${step1}
    prompt: "step one prompt"
    outputs:
      result: assistant_last_message

  - run: ${step2}
    needs: [${step1}]
    prompt: "step two prompt using {{ steps.${step1}.outputs.result }}"
    outputs:
      result: assistant_last_message
`;

    const yamlFile = join(tmpDir, 'test.yaml');
    await writeFile(yamlFile, yaml, 'utf8');

    const result = await runWorkflow(makeWorkflowOpts(env, yamlFile));

    expect(result.status).toBe('completed');
    expect(result.outputs[step1]?.result).toContain('Response to: step one prompt');
    // step2's prompt includes the substituted step1 output
    expect(result.outputs[step2]?.result).toContain('Response to: step two prompt using');
  });

  test('assistant_last_message output substitution works', async () => {
    const env = await setup();
    const step1 = sessionTag('am1');
    const step2 = sessionTag('am2');

    const yaml = `
workers:
  ${step1}: { cwd: "${tmpDir}" }
  ${step2}: { cwd: "${tmpDir}" }

steps:
  - run: ${step1}
    prompt: "produce output"
    outputs:
      msg: assistant_last_message

  - run: ${step2}
    needs: [${step1}]
    prompt: "got: {{ steps.${step1}.outputs.msg }}"
`;

    const yamlFile = join(tmpDir, 'subst.yaml');
    await writeFile(yamlFile, yaml, 'utf8');

    const result = await runWorkflow(makeWorkflowOpts(env, yamlFile));

    expect(result.status).toBe('completed');
    expect(result.outputs[step1]?.msg).toContain('Response to: produce output');
  });

  test('step failure returns status=failed and remaining steps not run', async () => {
    const env = await setup();
    const step1 = sessionTag('f1');
    const step2 = sessionTag('f2');

    // The worker exits non-zero immediately: it dies without ever firing the
    // stop hook. waitFor detects the vanished tmux session and returns
    // reason='dead', which executeStep turns into a step failure — so step2
    // (which needs step1) must never run.
    const failingClaude = join(tmpDir, 'fail-claude.sh');
    await writeFile(failingClaude, '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });

    const yaml = `
workers:
  ${step1}: { cwd: "${tmpDir}" }
  ${step2}: { cwd: "${tmpDir}" }

steps:
  - run: ${step1}
    prompt: "will fail"

  - run: ${step2}
    needs: [${step1}]
    prompt: "should not run"
`;

    const yamlFile = join(tmpDir, 'fail.yaml');
    await writeFile(yamlFile, yaml, 'utf8');

    const failOpts = {
      ...makeWorkflowOpts(env, yamlFile),
      bin: failingClaude,
    };

    const result = await runWorkflow(failOpts);

    expect(result.status).toBe('failed');
    expect(result.failedStep).toBeDefined();
    expect(result.failedStep?.worker).toBe(step1);
    expect(result.outputs[step2]).toBeUndefined();
  });

  // Each step waits for a file that the other's turn makes, so neither can finish
  // before both have started.
  test('two steps that need nothing of each other run at once', async () => {
    const env = await setup();
    const yamlFile = join(tmpDir, 'parallel.yaml');
    await writeFile(
      yamlFile,
      `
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
`,
    );

    const result = await runWorkflow(makeWorkflowOpts(env, yamlFile));

    expect(result.failedStep).toBeUndefined();
    expect(result.status).toBe('completed');
  });

  test('a step that fails stops the steps beside it', async () => {
    const env = await setup();
    const yamlFile = join(tmpDir, 'siblings.yaml');
    await writeFile(
      yamlFile,
      `
workers:
  dies: { cwd: ".", env: { FAKE_CLAUDE_DIE_MS: "200" } }
  slow: { cwd: ".", env: { FAKE_CLAUDE_DELAY: "20000" } }

steps:
  - { run: dies, prompt: "go" }
  - { run: slow, prompt: "go", outputs: { answer: assistant_last_message } }
`,
    );

    const result = await runWorkflow(makeWorkflowOpts(env, yamlFile));

    expect(result.failedStep?.worker).toBe('dies');
    // Left alone it would have answered, and the run would have waited for that.
    expect(result.outputs.slow).toBeUndefined();
  });

  test('the record of a failed step stays, and says how its worker ended', async () => {
    const env = await setup();
    const yamlFile = join(tmpDir, 'record.yaml');
    await writeFile(
      yamlFile,
      `
workers:
  fine: { cwd: "." }
  dies: { cwd: ".", env: { FAKE_CLAUDE_DIE_MS: "200", FAKE_CLAUDE_EXIT_CODE: "7" } }

steps:
  - { run: fine, prompt: "go" }
  - { run: dies, needs: [fine], prompt: "go" }
`,
    );

    const result = await runWorkflow(makeWorkflowOpts(env, yamlFile));

    expect(result.failedStep?.worker).toBe('dies');
    const [name, ...others] = await listSessionNames(env);
    expect(others).toEqual([]);
    expect(name).toStartWith('dies-');
    expect(await readDead(name ?? '', env)).toMatchObject({
      exitCode: 7,
      paneSnapshot: expect.stringContaining('dying now'),
    });
  });

  // Line 76: cleanup loop fires when a step rejects (wave 1 sessions are killed)
  test('failing second-wave step triggers cleanup of first-wave sessions', async () => {
    const env = await setup();
    const step1 = sessionTag('cln1');
    const step2 = sessionTag('cln2');

    // step2 spawns a binary that exits immediately. With a short wait
    // timeout, step2's waitFor returns reason='timeout' → workflow marks
    // the run as failed and cleans up first-wave sessions.
    const failingClaude = join(tmpDir, 'fail-cleanup.sh');
    await writeFile(failingClaude, `#!/usr/bin/env bash\necho '${CLAUDE_BOX}'\nexec sleep 9999\n`, {
      mode: 0o755,
    });

    const yaml = `
workers:
  ${step1}: { cwd: "${tmpDir}" }
  ${step2}: { cwd: "${tmpDir}" }

steps:
  - run: ${step1}
    prompt: "step one succeeds"
    outputs:
      result: assistant_last_message

  - run: ${step2}
    needs: [${step1}]
    prompt: "step two fails"
    wait: { timeout: 500ms }
`;

    const yamlFile = join(tmpDir, 'cleanup.yaml');
    await writeFile(yamlFile, yaml, 'utf8');

    // step2 binary doesn't fire Stop, so step2 hits its wait timeout.
    // workflow.executeStep throws on timeout → workflow fails the run.
    const baseOpts = makeWorkflowOpts(env, yamlFile);
    const result = await runWorkflow(baseOpts);

    // The workflow fails
    expect(result.status).toBe('failed');
    expect(result.failedStep).toBeDefined();
  });

  // Line 176: aborted reason — workflow aborted mid-execution via signal
  test('workflow aborted via AbortSignal returns failed status', async () => {
    const env = await setup();
    const step1 = sessionTag('abt1');

    const yaml = `
workers:
  ${step1}: { cwd: "${tmpDir}" }

steps:
  - run: ${step1}
    prompt: "slow step"
`;

    const yamlFile = join(tmpDir, 'abort.yaml');
    await writeFile(yamlFile, yaml, 'utf8');

    const ac = new AbortController();
    // Abort after a very short time. The premise — the abort lands while the
    // step is still waiting — is enforced by the fake's delay, not by the
    // timer: spawn's latency varies by machine (the fakes go through the real
    // startup path since #77), and on a fast runner the fake had answered and
    // the wait had settled `stop` before the 100 ms timer fired.
    setTimeout(() => ac.abort(), 100);

    const base = makeWorkflowOpts(env, yamlFile);
    const opts = {
      ...base,
      env: { ...base.env, FAKE_CLAUDE_DELAY: '3000' },
      signal: ac.signal,
      deps: {
        ...makeWorkflowOpts(env, yamlFile).deps,
      },
    };

    const result = await runWorkflow(opts);
    // Aborted workflows return failed status
    expect(result.status).toBe('failed');
  });

  // Lines 187-190: file:/ absolute-path output spec
  test('outputs with file:/absolute/path reads file content', async () => {
    const env = await setup();
    const step1 = sessionTag('fileout');

    // Create the output file that fake-claude will "produce"
    const outputFile = join(tmpDir, 'output.md');
    await writeFile(outputFile, 'file output content', 'utf8');

    const yaml = `
workers:
  ${step1}: { cwd: "${tmpDir}" }

steps:
  - run: ${step1}
    prompt: "produce file output"
    outputs:
      doc: "file:${outputFile}"
`;

    const yamlFile = join(tmpDir, 'fileout.yaml');
    await writeFile(yamlFile, yaml, 'utf8');

    const result = await runWorkflow(makeWorkflowOpts(env, yamlFile));

    expect(result.status).toBe('completed');
    expect(result.outputs[step1]?.doc).toBe('file output content');
  });
});
