import { expect, test } from 'bun:test';
import garden from '../../garden.json';
import pkg from '../../package.json';
import { mcpClient } from '../support/mcp.ts';

// garden.json tells the umbrella what umbel offers and what it costs a session
// before anyone speaks. The umbrella counts four characters to a token, and asks
// every bed to stay within the budget.
const CHARS_PER_TOKEN = 4;
const TOKEN_BUDGET = 900;

// What it installs is the release of the version it states (umbel#215).
test('garden.json installs the archives of its own version, one for each target', () => {
  const downloads = `https://github.com/jahala/umbel/releases/download/v${pkg.version}`;
  expect(garden.install).toEqual({
    binaries: {
      'aarch64-apple-darwin': `${downloads}/umbel-darwin-arm64.tar.gz`,
      'x86_64-apple-darwin': `${downloads}/umbel-darwin-x64.tar.gz`,
      'aarch64-unknown-linux-gnu': `${downloads}/umbel-linux-arm64.tar.gz`,
      'x86_64-unknown-linux-gnu': `${downloads}/umbel-linux-x64.tar.gz`,
    },
  });
});

test('garden.json states the version, the tools and their cost as they are', async () => {
  const client = await mcpClient({});
  const { tools } = await client.listTools();
  const chars = JSON.stringify(tools).length + (client.getInstructions() ?? '').length;

  expect(garden.version).toBe(pkg.version);
  expect(garden.faces.mcp.tools).toBe(tools.length);
  expect(garden.context.upfront_tokens).toBe(Math.ceil(chars / CHARS_PER_TOKEN));
  expect(garden.context.upfront_tokens).toBeLessThanOrEqual(TOKEN_BUDGET);
});
