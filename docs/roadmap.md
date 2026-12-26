# Roadmap

**You are here:** version 0.3.0. The worker verbs, `-p`, workflows, MCP
and command hosts work on macOS and Linux with claude, codex, opencode, agy and gemini. The
direction, typed and verified results, is in
[positioning.md](positioning.md#direction--the-trust-layer-not-yet-built).

What a first release promised, and what is still open.

| Claim | State | What closes it |
|---|---|---|
| Every verb works on the real CLIs | claude, codex and opencode pass the smoke suite (26 December 2026); agy last passed on 24 December, before umbel changed how it types | agy again, once its quota is back at the end of December: `UMBEL_SMOKE=1 bun run test:smoke:agy` |
| gemini is supported | the real CLI passes with a scripted model (24 December 2026) | one run on an account Google accepts: `UMBEL_SMOKE=1 bun run test:smoke:gemini` |
| A stranger can install it | Homebrew, or an archive from the release page | nothing |
| The state folder does not grow for ever | `umbel prune` clears dead sessions, workflow runs and, when asked, old codex transcripts | codex's own databases and caches are codex's |

## Ready to build

- **The transcript readers as a library** (#64). They are now one pure file per
  provider with no other dependency, so what is left is an entry point and a promise
  to keep it stable.

## Waiting on something

- Cloud hosts, on `feat/cloud-hosts-secrets`, wait for a run on a live Cloudflare
  account.

## Not planned

Retries, fan-out, budgets and merge policy. They belong to the caller.

A protocol transport behind the verbs (D-16).
