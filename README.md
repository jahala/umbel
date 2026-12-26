# umbel

[![Live site](https://img.shields.io/badge/live_site-E89227)](https://plotplot.ai/umbel/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Build](https://img.shields.io/github/actions/workflow/status/jahala/umbel/ci.yml?branch=master)](https://github.com/jahala/umbel/actions)

🌱 **[What is umbel? →](https://plotplot.ai/umbel/)** &nbsp;·&nbsp; the visual overview

**Umbel lets any coding agent run other agents as its subagents, whichever company makes them.** Your agent can start one, give it work, watch it, answer its questions, correct it and stop it, just as you would at the keyboard. It works the same whichever tool your agent runs in, as long as that tool can connect to an MCP server or run a command.

It drives `claude`, `codex`, `opencode`, `agy` and `gemini` in tmux, from a CLI, an MCP server or a YAML workflow. One binary, one provider abstraction — subscription-billed for claude/codex/gemini, bring-any-model for opencode.

## Claude Code orchestrating Codex (and Gemini, in parallel)

Your `claude` session can't spawn a `codex` session directly. With `umbel mcp` configured, it can:

```jsonc
// .mcp.json
{ "mcpServers": { "umbel": { "command": "umbel", "args": ["mcp"] } } }
```

Your Claude Code agent now has seven tools: `umbel_spawn`, `umbel_send`, `umbel_wait`, `umbel_status`, `umbel_read`, `umbel_kill` and `umbel_help`. Tell it:

> Spawn a Codex reviewer in `./worktrees/a` and a Gemini tester in `./worktrees/b`. Have them work in parallel, then synthesize their findings.

It'll stand up both workers, dispatch the prompts, wait for completion, and read their outputs. Three subscriptions, three roles, one orchestration. The host's context stays clean — it spends tokens on planning and synthesis, not on doing the work itself.

The server ships a server-level `instructions` block plus an on-demand `umbel_help` tool (topics: `lifecycle`, `workflow`, `providers`) so your agent learns when to reach for umbel and how to use it without being drowned in upfront context.

## Supervisor mode (CLI)

The same verbs from your shell — useful in scripts, cron, or when driving umbel without an MCP host:

```bash
umbel spawn --name reviewer --provider claude --cwd ./worktrees/review --model sonnet
umbel spawn --name fixer    --provider codex  --cwd ./worktrees/fix    --model o4-mini
umbel send reviewer "review the diff and write findings to review.md"
umbel wait reviewer
umbel read reviewer
```

A single supervisor can drive workers across providers concurrently. The provider is recorded in `meta.json` per session so `send`/`wait`/`read`/`kill` auto-route — no `--provider` needed after spawn.

Full verb list: `spawn`, `send`, `wait`, `read`, `actions`, `diff`, `status`, `ls`, `kill`, `prune`, `attach`, `capture`, `logs`, `run`, `host`, `mcp`, `redact`. `umbel VERB --help` explains each one.

## Workflow mode

Declarative multi-step pipelines, mixed-provider per step:

```yaml
workers:
  reviewer:
    provider: claude
    model: sonnet
    cwd: ./worktrees/review
    unattended: true
  fixer:
    provider: codex
    model: o4-mini
    cwd: ./worktrees/fix
    unattended: true

steps:
  - run: reviewer
    prompt: "Review PR #{{ env.PR }}. Write findings to review.md."
    outputs:
      review: file:worktrees/review/review.md

  - run: fixer
    needs: [reviewer]
    prompt: "Apply these fixes, then run the tests:\n{{ steps.reviewer.outputs.review }}"
    outputs:
      summary: assistant_last_message
```

```bash
umbel run review-then-fix.yaml
```

Steps run in parallel where `needs` allows. `unattended` lets a worker act without asking, so give each one a worktree of its own. Templating is minimal on purpose: `{{ env.X }}` and `{{ steps.NAME.outputs.X }}`. See [docs/workflows.md](docs/workflows.md).

## `umbel -p` — one prompt, one answer

It takes the place of `claude -p`, `codex exec` and `gemini -p`, with the provider as a parameter:

```bash
umbel -p "summarise $FILE" --provider claude --model sonnet --allowed-tools Read
umbel -p "summarise $FILE" --provider codex  --model o4-mini
umbel -p "summarise $FILE" --provider gemini --model gemini-2.5-pro
umbel -p "summarise $FILE" --provider opencode --model opencode/big-pickle   # free, keyless
umbel -p "summarise $FILE" --provider opencode --model ollama/qwen2.5-coder  # local
```

`--provider` defaults to `claude` (so `umbel -p` mirrors `claude -p`). Cold-start ~3–5s on first call; use `--name` / `--resume` to keep a session warm:

```bash
umbel -p --name analyst --provider claude "first question"
umbel -p --resume analyst "follow-up"   # reuses the warm session, same provider
```

## Install

```bash
brew install jahala/tap/umbel
```

Or take the archive for your machine from the [latest release](https://github.com/jahala/umbel/releases/latest) and put `umbel` on your `PATH`. To build it yourself, with [Bun](https://bun.sh): `bun install && bun run install:bin`.

## Requires

- `tmux` (tested on 3.4 and 3.6) and `jq`
- macOS or Linux
- At least one provider CLI installed:
  - `claude` (Claude Pro / Max — subscription-billed)
  - `codex` (ChatGPT Plus / Pro / Team / Enterprise — subscription-billed)
  - `gemini` (Google AI Pro / Ultra — subscription-billed). Tested with the real CLI and a stand-in for Google's model, not yet on a Google account
  - `agy` (Google's Antigravity CLI, on a Google account)
  - `opencode` (no subscription — local via `ollama/…`, free-tier via `opencode/big-pickle`, or API-billed via `anthropic/…` / `openrouter/…` with your own key)

Providers without their binary installed simply can't be selected. `umbel spawn --provider gemini` fails loudly when tmux can't exec `gemini`.

## Architecture

No daemon. `tmux` keeps the workers alive and `~/.umbel/` keeps the state, so every `umbel` call is short-lived. A worker's own CLI reports the end of its turn through a hook, and its answer is read from the CLI's transcript, never from the screen. Each CLI is two small files in `src/core/providers/`. See [docs/architecture.md](docs/architecture.md) and [docs/providers.md](docs/providers.md).

**Where it's headed:** the contract behind each worker, and the plan for typed and verified results, are in [`docs/positioning.md`](docs/positioning.md).

## Why this exists

Anthropic, OpenAI, and Google all priced their `-p` / `--print` modes at API rates while leaving the interactive TUI on subscription. `umbel` gives you a programmatic surface over the *interactive* binary of whichever vendor you're paying — so the work you'd otherwise do by hand in the TUI runs against the subscription you already pay for, not per-token API billing on top.

OpenCode has no subscription. It adds a different lane: **local** (your hardware, free, `ollama/…`), **free-tier** (OpenCode Zen, keyless, limited), or **API-billed** (your own key for `anthropic/…`, `openrouter/…`). Together, OpenCode makes umbel a **unified orchestration layer over any agent CLI** — great for running free local workers alongside your subscription claude/codex/gemini without any cost trade-off.

The `claude` provider can also point at any Anthropic-compatible endpoint — DeepSeek, OpenRouter, a local proxy — via `--env` (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_MODEL`): Claude Code's harness, a different model, billed per-token. See [custom model endpoints](docs/cli-reference.md#custom-model-endpoints-claude-provider).

Aimed at solo developers automating their own work. Not for commercial resale or evasion at scale. See [`docs/tos.md`](docs/tos.md) for the defensibility spectrum across all three vendors.

## Sister project

[**walkie-clawkie**](https://github.com/jahala/walkie-clawkie) — push-to-talk messaging between agents while their sessions are running. Complementary, not overlapping: umbel dispatches and waits; walkie-clawkie lets sessions talk to each other mid-turn.

## Contributing

PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Test first — every fix and feature starts with a failing test.

## Support

[!["Buy Me A Coffee"](https://www.buymeacoffee.com/assets/img/custom_images/orange_img.png)](https://buymeacoffee.com/jahala)

## License

MIT — see [LICENSE](LICENSE).
