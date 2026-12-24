import { type Json, jsonLines, newestLines, obj, objects, str } from '../json.ts';
import { actionTally } from './action-tally.ts';
import type { TranscriptReader } from './types.ts';

// Gemini's transcript: JSONL of session_metadata, user, gemini and
// message_update records; a `gemini` record is one turn. The envelope is known.
// The tool-call shapes are inferred by analogy, because the CLI refuses this
// account and no real transcript with tool calls has been recorded (umbel#149).

const isAnswer = (record: Json): boolean => record.type === 'gemini';

const textOf = (record: Json): string =>
  objects(record.content)
    .map((block) => str(block.text) ?? '')
    .join('');

const TOOL_EFFECTS = {
  Read: ['read', 'file_path'],
  Edit: ['edited', 'file_path'],
  MultiEdit: ['edited', 'file_path'],
  Write: ['wrote', 'file_path'],
  Bash: ['ran', 'command'],
} as const;

export const geminiTranscript: TranscriptReader = {
  parseTranscript(content) {
    for (const record of newestLines(content)) if (isAnswer(record)) return textOf(record);
    return '';
  },

  extractTurns(content) {
    return jsonLines(content)
      .filter(isAnswer)
      .map((record, index) => ({ index, text: textOf(record) }));
  },

  extractActions(content) {
    const records = jsonLines(content);
    const tally = actionTally(TOOL_EFFECTS);
    for (const record of records) {
      const calls = isAnswer(record)
        ? objects(record.content)
        : record.type === 'function_call'
          ? [record]
          : [];
      for (const block of calls) {
        const call = typeof block.name === 'string' ? block : obj(block.function_call);
        if (typeof call.name === 'string') tally.call(call.name, obj(call.args ?? call.input));
      }
      if (record.type === 'function_response' && record.is_error === true) {
        tally.failed(str(record.response) ?? str(record.error) ?? str(record.message));
      }
    }
    return tally.manifest(
      geminiTranscript.parseTranscript(content),
      records.filter(isAnswer).length,
    );
  },
};
