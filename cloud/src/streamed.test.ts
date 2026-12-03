import { describe, expect, it } from 'vitest';
import { streamed } from './streamed.ts';

describe('a long route', () => {
  it('sends whitespace while it works, so the edge sees a live answer, then the result', async () => {
    const response = streamed(() => scheduler.wait(60).then(() => ({ done: true })), 10);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body.startsWith(' ')).toBe(true);
    expect(JSON.parse(body)).toEqual({ done: true });
  });

  it('answers a failure as an error body', async () => {
    const response = streamed(() => Promise.reject(new Error('no container')), 10);
    expect(JSON.parse(await response.text())).toEqual({ error: 'no container' });
  });
});
