export interface RunOpts {
  cwd?: string;
  env?: Record<string, string>;
  // Kill the command when it has not answered in this long. The bound is on the
  // wait for its output, not only on the process: a killed child can leave a
  // child of its own holding the pipe, and the caller must still answer
  // (umbel#98, umbel#153).
  timeoutMs?: number;
  // What the command reads on stdin. Without it stdin is closed, since a child
  // that inherits it can swallow input meant for umbel's own caller.
  input?: string;
}

export class NoAnswerError extends Error {
  override name = 'NoAnswerError';
}

export interface Executed {
  stdout: string;
  stderr: string;
  code: number;
}

// Run a command and return what it printed and its exit code, whatever the
// code. Throws when the command cannot start or does not answer in time.
// Side-effect at the edge.
export async function execute(argv: readonly string[], opts?: RunOpts): Promise<Executed> {
  const proc = Bun.spawn([...argv], {
    cwd: opts?.cwd,
    env: opts?.env,
    stdin: opts?.input === undefined ? 'ignore' : new TextEncoder().encode(opts.input),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const answered = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let output: [string, string, number];
    if (opts?.timeoutMs === undefined) {
      output = await answered;
    } else {
      const bound = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), opts.timeoutMs);
      });
      const raced = await Promise.race([answered, bound]);
      if (raced === undefined) {
        proc.kill('SIGKILL');
        throw new NoAnswerError(
          `command did not answer within ${opts.timeoutMs / 1000}s: ${argv.join(' ')}`,
        );
      }
      output = raced;
    }
    const [stdout, stderr, code] = output;
    return { stdout, stderr, code };
  } finally {
    clearTimeout(timer);
  }
}

// Run a command, capture stdout. Throws on non-zero exit or a timeout.
export async function run(argv: readonly string[], opts?: RunOpts): Promise<string> {
  const { stdout, stderr, code } = await execute(argv, opts);
  if (code !== 0) throw new Error(`command failed (exit ${code}): ${argv.join(' ')}\n${stderr}`);
  return stdout;
}
