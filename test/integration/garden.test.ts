import { expect, test } from 'bun:test';
import garden from '../../garden.json';
import pkg from '../../package.json';
import { mcpClient } from '../support/mcp.ts';

// garden.json tells the umbrella what umbel offers and what it costs a session
// before anyone speaks. The umbrella counts four characters to a token, and asks
// every bed to stay within the budget.
const CHARS_PER_TOKEN = 4;
const TOKEN_BUDGET = 900;

test('garden.json states the version, the tools and their cost as they are', async () => {
  const client = await mcpClient({});
  const { tools } = await client.listTools();
  const chars = JSON.stringify(tools).length + (client.getInstructions() ?? '').length;

  expect(garden.version).toBe(pkg.version);
  expect(garden.faces.mcp.tools).toBe(tools.length);
  expect(garden.context.upfront_tokens).toBe(Math.ceil(chars / CHARS_PER_TOKEN));
  expect(garden.context.upfront_tokens).toBeLessThanOrEqual(TOKEN_BUDGET);
});
