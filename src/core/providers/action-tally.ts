import { type Json, str } from '../json.ts';
import type { ActionManifest } from './types.ts';

// What a tool did, and the parameter that says to what.
type ToolEffect = readonly ['read' | 'edited' | 'wrote' | 'ran', param: string];
export type ToolEffects = Readonly<Record<string, ToolEffect>>;

export interface ActionTally {
  count(tool: string): void;
  // Counts the tool and records its effect, when `effects` knows the tool.
  call(tool: string, input: Json): void;
  read(path: string | undefined): void;
  edited(path: string | undefined): void;
  wrote(path: string | undefined): void;
  ran(command: string | undefined): void;
  failed(message: string | undefined): void;
  manifest(finalMessage: string, turnCount: number): ActionManifest;
}

// Collects one transcript's actions. Every provider reports the same digest, so
// the rules live here once: a file is listed once, a command every time it ran,
// and an absent or empty value is no entry.
export function actionTally(effects: ToolEffects = {}): ActionTally {
  const tools = new Map<string, number>();
  const files = { read: new Set<string>(), edited: new Set<string>(), wrote: new Set<string>() };
  const commands: string[] = [];
  const errors: string[] = [];

  const tally: ActionTally = {
    count(tool) {
      tools.set(tool, (tools.get(tool) ?? 0) + 1);
    },
    call(tool, input) {
      tally.count(tool);
      if (!Object.hasOwn(effects, tool)) return;
      const effect = effects[tool];
      if (effect !== undefined) tally[effect[0]](str(input[effect[1]]));
    },
    read(path) {
      if (path) files.read.add(path);
    },
    edited(path) {
      if (path) files.edited.add(path);
    },
    wrote(path) {
      if (path) files.wrote.add(path);
    },
    ran(command) {
      if (command) commands.push(command);
    },
    failed(message) {
      if (message) errors.push(message);
    },
    manifest: (finalMessage, turnCount) => ({
      toolsUsed: Object.fromEntries(tools),
      filesRead: [...files.read],
      filesEdited: [...files.edited],
      filesWritten: [...files.wrote],
      bashCommands: commands,
      errors,
      finalMessage,
      turnCount,
    }),
  };
  return tally;
}
