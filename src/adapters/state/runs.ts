import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Env } from '../../core/env.ts';
import { mapLimit } from '../../core/map-limit.ts';
import { type WorkflowRun, WorkflowRunSchema } from '../../core/workflow.ts';
import { fileMtime, READ_AT_ONCE, readTextFile, writeJson } from './files.ts';
import { runDir, stateDir } from './paths.ts';

// workflows/<run>: a workflow run's status, its file and its outputs.

export async function writeRun(run: WorkflowRun, env: Env = {}): Promise<void> {
  await writeJson(runDir(run.runId, env), 'status.json', run);
}

// Every run with a status, and when that was last written. A directory without
// one is a run being set up this moment.
export async function listRuns(env: Env = {}): Promise<Array<WorkflowRun & { writtenAt: number }>> {
  const ids = await readdir(join(stateDir(env), 'workflows')).catch(() => []);
  const runs = await mapLimit(ids.sort(), READ_AT_ONCE, async (id) => {
    const path = join(runDir(id, env), 'status.json');
    const text = await readTextFile(path);
    if (text === undefined) return [];
    return [{ ...WorkflowRunSchema.parse(JSON.parse(text)), writtenAt: await fileMtime(path) }];
  });
  return runs.flat();
}

export async function rmRun(runId: string, env: Env = {}): Promise<void> {
  await rm(runDir(runId, env), { recursive: true, force: true });
}

// A text the run keeps, at a path inside its directory.
export async function writeRunFile(
  runId: string,
  path: string,
  text: string,
  env: Env = {},
): Promise<void> {
  const file = join(runDir(runId, env), path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}
