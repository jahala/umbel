import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseWorkflow, topoSort } from '../../src/core/workflow.ts';
import { helpForTopic } from '../../src/faces/mcp-help.ts';

const GUIDE = join(import.meta.dir, '../../docs/workflows.md');

const yamlBlocks = (text: string): string[] =>
  [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');

describe('every documented workflow is one umbel runs', () => {
  test('docs/workflows.md', async () => {
    const blocks = yamlBlocks(await readFile(GUIDE, 'utf8'));
    expect(blocks.length).toBeGreaterThan(3);
    for (const block of blocks) expect(topoSort(parseWorkflow(block).steps)).not.toBeEmpty();
  });

  test('umbel_help workflow', () => {
    const blocks = yamlBlocks(helpForTopic('workflow'));
    expect(blocks).toHaveLength(1);
    for (const block of blocks) expect(topoSort(parseWorkflow(block).steps)).toHaveLength(2);
  });
});
