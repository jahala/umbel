import type { RunOpts } from '../adapters/exec.ts';
import type { AgentProvider } from '../core/providers/types.ts';
import type { Deps } from './deps.ts';

// About four seconds of patience in all.
const RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000];

// Runs one of a provider's own commands. A CLI that keeps its sessions in one
// local database refuses while another of its processes holds the lock, which
// says nothing about what was asked, so that failure alone is retried
// (umbel#169, umbel#172). The caller bounds each attempt.
export async function runProviderCommand(
  d: Pick<Deps, 'exec'>,
  provider: AgentProvider,
  argv: readonly string[],
  opts: RunOpts & { timeoutMs: number },
): Promise<string> {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await d.exec.run(argv, opts);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (provider.busyStoreMatch?.test(message) !== true) throw err;
      await Bun.sleep(delay);
    }
  }
  return await d.exec.run(argv, opts);
}
