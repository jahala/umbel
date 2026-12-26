import { expect, test } from 'bun:test';
import { formula } from '../../../scripts/formula.ts';

const targets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const sums = targets.map((t, i) => `${String(i).repeat(64)}  umbel-${t}.tar.gz\n`);

test('the formula pairs each download with its own checksum', () => {
  const text = formula('1.2.3', sums.join(''));
  for (const [i, target] of targets.entries()) {
    expect(text).toContain(
      `/download/v1.2.3/umbel-${target}.tar.gz"\n      sha256 "${String(i).repeat(64)}"`,
    );
  }
});

test('a missing checksum is refused', () => {
  expect(() => formula('1.2.3', sums.slice(1).join(''))).toThrow('umbel-darwin-arm64.tar.gz');
});
