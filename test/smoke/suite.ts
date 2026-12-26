import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { smokeBench, smokeDescribe } from './helpers.ts';

// ---------------------------------------------------------------------------
// What every provider must do, against its real CLI
// ---------------------------------------------------------------------------

export interface SmokeSpec {
  provider: string;
  // A cheap model. Absent, the CLI's own default is used.
  model?: string;
  // Variables that name a folder the CLI keeps state in; each gets an empty one.
  ownDirs?: readonly string[];
}

const TURN_MS = 120_000;
const WAIT = ['--timeout', '100s'];

export function workerSmoke({ provider, model, ownDirs }: SmokeSpec): void {
  const flags = ['--provider', provider, ...(model === undefined ? [] : ['--model', model])];

  smokeDescribe(provider, `${provider}: a worker on the real CLI`, () => {
    const b = smokeBench(ownDirs);

    test(
      'spawn, send, wait, read and kill',
      async () => {
        const spawned = await b.umbel(['spawn', '--name', 'life', '--cwd', b.cwd, ...flags]);
        expect(spawned).toMatchObject({ code: 0, stdout: 'spawned: life\n' });
        expect(await b.umbel(['send', 'life', 'Say HELLO and nothing else'])).toMatchObject({
          code: 0,
        });
        expect(await b.umbel(['wait', 'life', ...WAIT])).toMatchObject({ code: 0 });
        const answer = await b.umbel(['read', 'life']);
        expect(answer.stdout.toUpperCase()).toContain('HELLO');

        expect(await b.umbel(['kill', 'life'])).toMatchObject({ code: 0, stdout: 'killed life\n' });
        expect((await b.umbel(['ls'])).stdout).not.toContain('life');
      },
      TURN_MS,
    );

    // Pasted from a tmux buffer, where a one-line prompt is typed.
    test(
      'a prompt of several lines arrives whole',
      async () => {
        expect(await b.umbel(['spawn', '--name', 'lines', '--cwd', b.cwd, ...flags])).toMatchObject(
          {
            code: 0,
          },
        );
        const prompt = [
          'Count the lines in this prompt and reply with just the digit.',
          'Line two.',
          'Line three.',
        ].join('\n');
        expect(await b.umbel(['send', 'lines', prompt])).toMatchObject({ code: 0 });
        expect(await b.umbel(['wait', 'lines', ...WAIT])).toMatchObject({ code: 0 });
        expect((await b.umbel(['read', 'lines'])).stdout.trim()).toBe('3');
      },
      TURN_MS,
    );

    test(
      '-p answers a prompt from stdin',
      async () => {
        const answer = await b.umbel(['-p', '--cwd', b.cwd, ...flags], 'Reply with the word OK\n');
        expect(answer.code).toBe(0);
        expect(answer.stdout).toContain('OK');
      },
      TURN_MS,
    );

    test(
      '-p --resume remembers the conversation',
      async () => {
        const first = await b.umbel([
          ...['-p', '--name', 'memory', '--cwd', b.cwd, ...flags],
          'Please remember the codeword GINKO. Reply OK only.',
        ]);
        expect(first).toMatchObject({ code: 0 });
        const second = await b.umbel([
          ...['-p', '--resume', 'memory'],
          'What was the codeword? Reply with just the codeword.',
        ]);
        expect(second).toMatchObject({ code: 0 });
        expect(second.stdout.toUpperCase()).toContain('GINKO');
      },
      2 * TURN_MS,
    );

    test(
      'a workflow hands one worker the answer of another',
      async () => {
        const worker = { cwd: '.', provider, model };
        const file = join(b.cwd, 'colour.yaml');
        // YAML holds JSON, so the file is written as such.
        await writeFile(
          file,
          JSON.stringify({
            workers: { picker: worker, echo: worker },
            steps: [
              {
                run: 'picker',
                prompt: 'Pick one of: red, blue, green. Reply with ONLY the word.',
                outputs: { colour: 'assistant_last_message' },
              },
              {
                run: 'echo',
                needs: ['picker'],
                prompt:
                  'The chosen colour is {{ steps.picker.outputs.colour }}. ' +
                  'Reply with that colour in lower case and nothing else.',
                outputs: { colour: 'assistant_last_message' },
              },
            ],
          }),
        );
        const run = await b.umbel(['run', file]);
        expect(run).toMatchObject({ code: 0 });
        const runId = run.stdout.match(/runId=([\w-]+)/)?.[1] ?? '';
        const output = async (step: string): Promise<string> =>
          (
            await readFile(
              join(b.env.UMBEL_STATE ?? '', 'workflows', runId, 'outputs', step, 'colour'),
              'utf8',
            )
          )
            .trim()
            .toLowerCase();
        const picked = await output('picker');
        expect(['red', 'blue', 'green']).toContain(picked);
        expect(await output('echo')).toBe(picked);
      },
      2 * TURN_MS,
    );
  });
}
