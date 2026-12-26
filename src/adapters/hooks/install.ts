import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../../core/env.ts';
import type { HookScripts } from '../../core/providers/types.ts';
import { shellQuote } from '../../core/shell.ts';
import { stateDir } from '../state/index.ts';
import bind from './bind.sh' with { type: 'text' };
import launch from './launch.sh' with { type: 'text' };
import lib from './lib.sh' with { type: 'text' };
import notify from './notify.sh' with { type: 'text' };
import { ownPath } from './own-path.ts';
import statusline from './statusline.sh' with { type: 'text' };
import stop from './stop.sh' with { type: 'text' };
import stream from './stream.sh' with { type: 'text' };
import turnStart from './turn-start.sh' with { type: 'text' };

// redact.sh is the way to disk for text a shell hook holds (umbel#82).
//
// The hooks run in a worker's environment, where no `umbel` need be on the PATH,
// so the script names the umbel that installed it. One JSON value in, the same
// one out without its secrets. When it fails it prints nothing, and its caller
// then leaves the text out. The worker's directory can hold a .env and a
// bunfig.toml, which bun reads where it starts, so it starts elsewhere.
function redactScript(): string {
  const compiled = Bun.main.startsWith('/$bunfs/');
  const { argv0, execPath: real, env } = process;
  const umbel = compiled
    ? [ownPath({ argv0, real, path: env.PATH ?? '', cwd: process.cwd() })]
    : [process.execPath, join(import.meta.dir, '..', '..', 'main.ts')];
  return `#!/usr/bin/env bash
cd / && exec ${umbel.map(shellQuote).join(' ')} redact
`;
}

// Every spawn writes the scripts, so the ones a worker runs are always this
// umbel's. The two that the others call come first.
export async function ensureGlobalHooks(env: Env = {}): Promise<HookScripts> {
  const hooksDir = join(stateDir(env), 'hooks');
  await mkdir(hooksDir, { recursive: true });
  const install = async (file: string, script: string): Promise<string> => {
    const path = join(hooksDir, file);
    // Renamed into place: a running worker's hook must never find half a script.
    const tmp = `${path}.tmp.${crypto.randomUUID()}`;
    await writeFile(tmp, script, 'utf8');
    await chmod(tmp, 0o755);
    await rename(tmp, path);
    return path;
  };
  await install('lib.sh', lib);
  await install('redact.sh', redactScript());
  return {
    stopScriptPath: await install('stop.sh', stop),
    notifyScriptPath: await install('notify.sh', notify),
    bindScriptPath: await install('bind.sh', bind),
    statusLineScriptPath: await install('statusline.sh', statusline),
    turnStartScriptPath: await install('turn-start.sh', turnStart),
    launchScriptPath: await install('launch.sh', launch),
    streamScriptPath: await install('stream.sh', stream),
  };
}

// opencode 1.18.18 loads each {plugin,plugins}/*.{ts,js} under its global config
// directory at launch, so one file serves every state root and the user's
// opencode.jsonc is never read or written (umbel#53, umbel#124). Written on
// every spawn, so the plugin is always this umbel's. Answers whether opencode has
// had none until now.
export async function installGlobalPlugin(
  spec: { fileName: string; content: string },
  env: Env = {},
): Promise<boolean> {
  const configHome =
    env.XDG_CONFIG_HOME ??
    process.env.XDG_CONFIG_HOME ??
    join(env.HOME ?? process.env.HOME ?? homedir(), '.config');
  const pluginDir = join(configHome, 'opencode', 'plugin');
  await mkdir(pluginDir, { recursive: true });
  const path = join(pluginDir, spec.fileName);
  const isNew = !(await Bun.file(path).exists());
  await writeFile(path, spec.content, 'utf8');
  return isNew;
}
