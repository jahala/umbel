import { type Json, jsonLines, newestLines, num, obj, objects, str } from '../json.ts';
import { actionTally } from './action-tally.ts';
import type { TranscriptReader } from './types.ts';
import { sumUsage } from './usage.ts';

// agy's stream-json print mode (umbel#113), JSONL keyed by `event`: `init` at
// startup, one `step_update` per step, one `result` per turn. Verified against
// Antigravity CLI 1.2.10 (test/fixtures/agy/).

const isResult = (line: Json): boolean => line.event === 'result';

const resultsIn = (content: string): Json[] =>
  jsonLines(content)
    .filter(isResult)
    .map((line) => obj(line.result));

// SUCCESS carries the answer in `response`, which agy ends with a newline.
// ERROR carries the turn's only text in `error`.
function textOf(result: Json): string {
  if (result.status === 'SUCCESS') return (str(result.response) ?? '').replace(/\n+$/, '');
  return result.status === 'ERROR' ? (str(result.error) ?? '') : '';
}

// Parameter names verified on 1.2.10, except multi_replace_file_content and
// sed_file, which are taken to follow the rest of the edit family.
const TOOL_EFFECTS = {
  run_command: ['ran', 'CommandLine'],
  view_file: ['read', 'AbsolutePath'],
  write_to_file: ['wrote', 'TargetFile'],
  replace_file_content: ['edited', 'TargetFile'],
  multi_replace_file_content: ['edited', 'TargetFile'],
  sed_file: ['edited', 'TargetFile'],
} as const;

export const agyTranscript: TranscriptReader = {
  parseTranscript(content) {
    return textOf(resultsIn(content).at(-1) ?? {});
  },

  // Open only while the newest of a user_input step and a result is the step.
  turnEnded(content) {
    for (const line of newestLines(content)) {
      if (isResult(line)) return true;
      if (line.event === 'step_update' && obj(line.step_update).step_type === 'user_input') {
        return false;
      }
    }
    return true;
  },

  turnFailure(content) {
    const newest = resultsIn(content).at(-1);
    if (newest?.status !== 'ERROR') return undefined;
    return { message: textOf(newest) || 'agy ended the turn with an error' };
  },

  extractTurns(content) {
    return resultsIn(content).map((result, index) => ({ index, text: textOf(result) }));
  },

  // Usage is cumulative across the conversation, so a turn's share is the newest
  // result minus the one before it.
  extractUsage(content) {
    const [newest, previous] = resultsIn(content)
      .slice(-2)
      .reverse()
      .map((result) => obj(result.usage));
    const share = (key: string): number | undefined => {
      const now = num(newest?.[key]);
      return now === undefined ? undefined : Math.max(0, now - (num(previous?.[key]) ?? 0));
    };
    return sumUsage([
      {
        inputTokens: share('input_tokens'),
        outputTokens: share('output_tokens'),
        cacheReadTokens: share('cache_read_tokens'),
      },
    ]);
  },

  extractActions(content) {
    const tally = actionTally(TOOL_EFFECTS);
    for (const line of jsonLines(content)) {
      if (isResult(line)) {
        const result = obj(line.result);
        if (result.status === 'ERROR') tally.failed(str(result.error));
        for (const denied of objects(result.denied_actions)) {
          const action = str(denied.action);
          if (action !== undefined) tally.failed(`permission denied: ${action}`);
        }
        continue;
      }
      const step = obj(line.step_update);
      if (line.event !== 'step_update' || step.step_type !== 'tool') continue;
      const tool = str(step.tool_name);
      const info = obj(step.tool_info);
      if (step.state === 'DONE' && tool !== undefined) tally.call(tool, obj(info.parameters));
      if (step.state === 'ERROR') {
        // A failed step touched nothing, so it is counted and no more.
        if (tool !== undefined) tally.count(tool);
        tally.failed(str(obj(info.error).message));
      }
    }
    return tally.manifest(agyTranscript.parseTranscript(content), resultsIn(content).length);
  },
};
