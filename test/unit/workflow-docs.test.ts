import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseWorkflow, topoSort } from '../../src/core/workflow.ts';
import { helpForTopic } from '../../src/faces/mcp-help.ts';

const ROOT = join(import.meta.dir, '../..');

const yamlBlocks = (text: string): string[] =>
  [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');

describe('every documented workflow is one umbel runs', () => {
  test.each([
    ['docs/workflows.md', 4],
    ['README.md', 1],
  ])('%s', async (file, atLeast) => {
    const blocks = yamlBlocks(await readFile(join(ROOT, file), 'utf8'));
    expect(blocks.length).toBeGreaterThanOrEqual(atLeast);
    for (const block of blocks) expect(topoSort(parseWorkflow(block).steps)).not.toBeEmpty();
  });

  test('umbel_help workflow', () => {
    const blocks = yamlBlocks(helpForTopic('workflow'));
    expect(blocks).toHaveLength(1);
    for (const block of blocks) expect(topoSort(parseWorkflow(block).steps)).toHaveLength(2);
  });
});
