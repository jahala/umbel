import type { RunOpts } from '../adapters/exec.ts';
import type { AgentProvider } from '../core/providers/types.ts';
import type { Deps } from './deps.ts';

// About four seconds of patience in all.
const RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000];

// A CLI that keeps its sessions in one local database refuses to run while
// another of its processes holds it, which says nothing about what was asked, so
// that failure alone is retried (umbel#169, umbel#172). The caller bounds each
// attempt.
export async function retryWhileStoreBusy<T>(
  provider: Pick<AgentProvider, 'busyStoreMatch'>,
  attempt: () => Promise<T>,
): Promise<T> {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await attempt();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (provider.busyStoreMatch?.test(message) !== true) throw err;
      await Bun.sleep(delay);
    }
  }
  return await attempt();
}

// Runs one of a provider's own commands.
export async function runProviderCommand(
  d: Pick<Deps, 'exec'>,
  provider: AgentProvider,
  argv: readonly string[],
  opts: RunOpts & { timeoutMs: number },
): Promise<string> {
  return await retryWhileStoreBusy(provider, () => d.exec.run(argv, opts));
}
