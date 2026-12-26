import { ModelListUnavailableError, ModelUnknownError } from '../../core/errors.ts';
import type { AgentProvider } from '../../core/providers/types.ts';
import type { Deps } from '../deps.ts';
import { runProviderCommand } from '../provider-command.ts';

// Bounded, so a list that never comes cannot hang a spawn. opencode asks the
// network first, and has taken 16 seconds. It waits a minute more for a lock that
// another run of it left behind.
const LIST_TIMEOUT_MS = 120_000;

// Refuses a model the provider's own CLI does not list. opencode and agy fall
// back to another model when they do not know the one asked for (umbel#53). The
// list comes from the launch's binary, with the launch's environment and cwd, so
// it reads the configuration the worker would.
export async function checkModel(
  d: Pick<Deps, 'exec'>,
  provider: AgentProvider,
  launch: { bin: string; model: string; cwd: string; env: Record<string, string> },
): Promise<void> {
  if (provider.listModels === undefined) return;
  const { bin, model, cwd, env } = launch;
  let out: string;
  try {
    const opts = { cwd, env, timeoutMs: LIST_TIMEOUT_MS };
    out = await runProviderCommand(d, provider, provider.listModels(bin), opts);
  } catch (err) {
    throw new ModelListUnavailableError(model, err instanceof Error ? err.message : String(err));
  }
  const listed = out
    .split('\n')
    .map((line) => line.trim().split(/\s+/)[0] ?? '')
    .filter((id) => id !== '');
  if (!listed.includes(model)) throw new ModelUnknownError(provider.name, model, listed);
}
