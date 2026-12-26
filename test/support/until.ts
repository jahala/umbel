// Far above what any awaited event takes on a slow machine. It ends a hang.
const LIMIT_MS = 30_000;

// Waits for `look` to see something, and returns it. `event` names it for the error.
export async function until<T>(
  event: string,
  look: () => T | Promise<T>,
  limitMs = LIMIT_MS,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const seen = await look();
    if (seen) return seen;
    if (Date.now() > deadline) throw new Error(`not within ${limitMs} ms: ${event}`);
    await Bun.sleep(25);
  }
}
