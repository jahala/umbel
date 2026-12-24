# Roadmap

**You are here:** version 0.0.1, unreleased. The worker verbs, `-p`, workflows, MCP
and command hosts work on macOS and Linux with claude, codex, opencode and agy. The
direction, typed and verified results, is in
[positioning.md](positioning.md#direction--the-trust-layer-not-yet-built).

Umbel is ready for a first release when every line below holds.

| Claim | State | What closes it |
|---|---|---|
| Every verb works on the real CLIs | claude, codex, opencode and agy pass the smoke suite (24 December 2026) | run it again when a CLI's version moves |
| gemini is supported | not proven | a gemini account that the CLI accepts (#149), or drop the claim |
| A stranger can install it | from source only | tag 0.1.0, then a Homebrew formula |
| The state folder does not grow for ever | sessions: `umbel prune`. Workflow runs and codex rollouts: no | prune covers both (below) |

## Ready to build

- **Prune workflow runs and codex rollouts.** `workflows/` and `codex-home/` only
  grow, and the second holds 3 GB on the machine umbel is built on. Done when `umbel prune` removes those of sessions that are gone, and
  `--dry-run` lists them.
- **One map instead of two.** `docs/tend/` is the older format. Done when its features
  are carried into `docs/tend2/` and the folder is gone.
- **A read-only worker** for planning and audits (#92).
- **The transcript readers as a library** (#64). They are now one pure file per
  provider with no other dependency, so what is left is an entry point and a promise
  to keep it stable.

- **A lighter MCP server** (#85). Its 13 tools cost a session about 2,230 tokens before
  anyone speaks, and the garden asks for 900. Done when `garden.json` says 900 or less.
  Tools would have to go, so which ones is the owner's choice.

## Waiting on something

- Redaction of captures and logs (#82) waits for the shared redactor in
  jahala/plotplot.
- A protocol transport behind the verbs (#164) is a trial, not a commitment.
- Cloud hosts, on `feat/cloud-hosts-secrets`, wait for a run on a live Cloudflare
  account.

## Not planned

Retries, fan-out, budgets and merge policy. They belong to the caller.
