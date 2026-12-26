import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { socketFor } from '../../src/adapters/tmux.ts';
import { bench } from '../support/bench.ts';
import { umbelHere } from '../support/cli.ts';
import { linesOf } from '../support/fakes.ts';
import { pathWithTmux } from '../support/tmux.ts';

// `umbel attach` started tmux with no socket, so it looked on the default one,
// where no worker has lived since workers moved to a private socket. Every
// attach answered that the session did not exist.

const at = bench();

describe('umbel attach', () => {
  test("reaches the worker on its state root's socket", async () => {
    const record = join(at.root, 'argv');
    const attached = await umbelHere(['attach', 'w1'], {
      ...at.env,
      // It writes down how it was called, and exits.
      PATH: await pathWithTmux(at, `printf '%s\n' "$@" > '${record}'`),
    });

    expect(attached.code).toBe(0);
    const argv = await linesOf(record);
    expect(argv).toEqual([
      '-L',
      socketFor(at.env),
      'attach',
      '-t',
      // Exact: a bare name would attach to a session whose name merely starts
      // with it (umbel#154).
      '=umbel-w1:',
    ]);
  });
});
