#!/usr/bin/env bun
import { runCli } from './faces/cli.ts';

const exitCode = await runCli(process.argv.slice(2));
// An exit throws away what a slow pipe has not taken yet. Only `end` waits for
// it: in Bun 1.3.14 an empty write calls back at once.
await Promise.all(
  [process.stdout, process.stderr].map(
    (stream) => new Promise<void>((resolve) => stream.end(() => resolve())),
  ),
);
process.exit(exitCode);
