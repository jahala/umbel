import { describe, expect, it } from 'vitest';
import { keepAwake } from './keepalive.ts';

const run = (stdout: string, code = 0) => ({ stdout, stderr: '', code });
const entry = (name: string, state: string) => ({ name, state, alive: true, cwd: '/w' });

describe("the alarm's busy decision", () => {
  it('keeps the box awake while any worker is busy', () => {
    const out = keepAwake(run(JSON.stringify([entry('a', 'idle'), entry('b', 'busy')])));
    expect(out).toEqual({ awake: true, busy: ['b'] });
  });

  it('lets the box sleep when no worker is busy', () => {
    const out = keepAwake(
      run(JSON.stringify([entry('a', 'idle'), entry('b', 'input'), entry('c', 'dead')])),
    );
    expect(out).toEqual({ awake: false, why: 'no worker is busy' });
    expect(keepAwake(run('[]'))).toEqual({ awake: false, why: 'no worker is busy' });
  });

  it('lets the box sleep, and says why, when status cannot be read', () => {
    const out = keepAwake({ stdout: '', stderr: 'umbel: crashed', code: 1 });
    expect(out.awake).toBe(false);
    expect(out).toMatchObject({ why: expect.stringContaining('umbel: crashed') });
    expect(keepAwake(run('{"not":"a list"}')).awake).toBe(false);
  });
});
