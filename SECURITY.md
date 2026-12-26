# Security Policy

## Reporting a vulnerability

Please **don't** open a public issue. Use GitHub's private advisory flow:

→ <https://github.com/jahala/umbel/security/advisories/new>

We'll acknowledge within 72 hours and coordinate disclosure with you.

## Supported versions

Only the latest minor release receives security updates. Older versions don't.

## Threat model

`umbel` is a developer tool that runs as you, on your machine. It opens no network port and accepts no connection. It:

- runs agent CLIs (`claude`, `codex`, `gemini`, `opencode`, `agy`) in a `tmux` server of its own;
- installs its hook scripts in `$UMBEL_STATE/hooks/` (default `~/.umbel/`) and keeps each session's record in `$UMBEL_STATE/sessions/<name>/`;
- keeps a `CODEX_HOME` for its codex workers in `$UMBEL_STATE/codex-home/`, with a link to your `auth.json`;
- writes one plugin file in opencode's global plugin directory, which does nothing for an opencode you start yourself;
- gives its gemini workers a settings file of their own in `$UMBEL_STATE/gemini/`. It changes none of yours.

**What umbel protects.** A worker inherits a short, named list of your environment variables. The values reach it through a tmux buffer, never on a command line, and are never written to disk.

What umbel itself writes of a worker's output (its last screen, a permission prompt, a workflow's outputs) loses its secrets first. A secret is known by its shape or by the name beside it, so one in disguise, such as a password in base64, is missed. So is a value you passed with `--env`, if the worker prints it and nothing about it looks like a secret. The CLIs' own transcripts are theirs, and hold whatever the worker saw.

A worker spawned with `--read-only` cannot change your repository or your other projects: the operating system refuses the write. That stops an agent that oversteps. It is no jail for hostile code, which could ask another program of yours to write for it, or rename a folder above the repository.

**What it does not protect.** Any other worker is not sandboxed. It can do what your user can do. `--unattended` turns off the CLI's own permission prompts, so give such a worker a disposable worktree and check its work before you use it. A host added with `umbel host add` is a command umbel runs, so add only ones you trust.

## Automated security testing

- **Unit, integration and end-to-end tests** on every pull request (`bun run test`).
- **Type checking + lint** on every pull request (`bun run typecheck`, `bun run lint`).
- **Dependency Review** on every pull request, gated on `moderate` severity.
- **OpenSSF Scorecard** on every push to `master`, results uploaded to the Code scanning view.
- **Dependabot** weekly version updates for `npm` and `github-actions`.

## Reporting non-security bugs

Open a regular issue: <https://github.com/jahala/umbel/issues/new/choose>.
