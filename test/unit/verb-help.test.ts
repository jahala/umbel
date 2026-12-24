import { describe, expect, test } from 'bun:test';
import { VERB_HELP, verbHelpText } from '../../src/faces/verb-help.ts';
import { VerbSchemas } from '../../src/faces/verbs.ts';

const kebab = (field: string): string => field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

describe('per-verb help', () => {
  test('every verb the CLI routes has a help page, and no others', () => {
    expect(Object.keys(VERB_HELP).sort()).toEqual(Object.keys(VerbSchemas).sort());
  });

  test('every schema field is a flag, a positional or declared MCP-only', () => {
    for (const verb of Object.keys(VerbSchemas)) {
      const help = VERB_HELP[verb as keyof typeof VERB_HELP];
      const fields = new Set([
        ...help.flags.flatMap((row) => (row.field !== undefined ? [row.field] : [])),
        ...help.positionals.flatMap((row) => (row.field !== undefined ? [row.field] : [])),
        ...(help.mcpOnlyFields ?? []),
      ]);
      const schemaFields = Object.keys(VerbSchemas[verb as keyof typeof VerbSchemas].shape);
      expect(schemaFields.filter((field) => !fields.has(field))).toEqual([]);
      expect([...fields].filter((field) => !schemaFields.includes(field))).toEqual([]);
    }
  });

  test('the rendered help lists every flag and the usage line', () => {
    for (const verb of Object.keys(VERB_HELP)) {
      const help = VERB_HELP[verb as keyof typeof VERB_HELP];
      const text = verbHelpText(verb);
      expect(text).toBeDefined();
      expect(text).toContain(`umbel ${verb}`);
      expect(text).toContain(help.usage);
      for (const row of help.flags) {
        expect(text).toContain(row.flag ?? `--${kebab(row.field ?? '')}`);
      }
      for (const positional of help.positionals) {
        expect(text).toContain(positional.token);
      }
    }
  });

  test('an unknown verb has no help page', () => {
    expect(verbHelpText('bogus')).toBeUndefined();
  });
});
