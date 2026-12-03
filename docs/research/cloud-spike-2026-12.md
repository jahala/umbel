# Cloud host spike, check 3: umbel workers in a Cloudflare sandbox

Run on 2026-12-03 against Jan's Cloudflare account, judged by the kill criteria in `docs/plans/cloud-host.md` (branch `plan/cloud-host`). Code on branch `spike/cloud-host`.

**Verdict: pass.** All five kill criteria pass. A first attempt at criterion 3 stalled for a reason in the test, not the box; it is reported below with the rerun that passed.

| # | Criterion (pass mark fixed in the plan) | Result | Measured |
| --- | --- | --- | --- |
| 1 | Warm spawn to first turn start over 15 s, or cold over 2 min: fail | **pass** | warm 10.15 s and 10.16 s; cold 10.23 s (container start inside the spawn) |
| 2 | An active hour over 0.15 US dollars of sandbox time: fail | **pass** | 0.013 US dollars per hour at the long turn's measured 4.0 % CPU; 0.082 at 100 % of the one vCPU |
| 3 | A turn over 20 min must finish with no umbel running on the Mac | **pass** | a 22 min 3 s turn finished with no umbel on the Mac; the alarm kept the box awake 22 times |
| 4 | A forced restart (destroy, then start) must keep the files and the last answer | **pass** | destroy, then start in 0.78 s: 13-line `progress.txt` and the answer `DONE 13 steps` came back |
| 5 | The contract suite through the cloud host must agree with local | **pass** | 13 of 13 tests; 11 drive the cloud box, 2 are about exec hosts and ran on exec hosts |

## What was built

```
Mac: umbel --host <cloud host> ──HTTPS, Bearer pairing token (Keychain)──▶ Worker umbel-spike-2612031544
                                                                               │ token checked before any Durable Object
                                                                          Box Durable Object (one per box)
                                                                               │ start, exec, stop, destroy, state; alarm
                                                                          container (basic): umbel ─▶ tmux ─▶ claude
                                                                               │ every request out
                                                                          Outbound: swap table, allow-list
```

- **Transport.** A `cloud` host is `{kind: cloud, name, url, box}` beside `exec` in `hosts.json` (`src/core/host.ts`). Each verb is one POST of `{argv: ["umbel", <verb>, ..., "--json"], env, timeoutMs}` to `/box/<box>/exec` (`src/adapters/host-cloud.ts`). The answer `{stdout, stderr, code}` goes through `answerOf`, the parsing the exec host used, now in core and shared by both transports. Only the variables a spawn names with `--env KEY` travel, in the body. `host add NAME --url URL --box BOX` checks the Worker's `/version` contract with the token before it saves the host.
- **Worker** (`cloud/`). Routes `GET /version`, `POST /box/<name>/{start,exec,stop,destroy}`, `GET /box/<name>/state`, all behind a constant-time token check (`cloud/src/auth.ts`). `@cloudflare/sandbox` 1.0.3 for `DirectoryBackup`; the container through `ctx.container` on the `durable_object` policy, `basic` instance; wrangler 4.159.0.
- **Box** (`cloud/src/box.ts`). Each exec runs as the user `umbel` (uid 1000) with the box's own environment: `ctx.container.exec` does not inherit the start environment, only `PATH` (Cloudflare's Durable Object Container API page, dated 2026-11-30). Inactivity timeout 10 min.
- **Keep-alive.** The alarm runs `umbel status --json` in the box every 60 s and re-arms while any worker is `busy`. When none is, it backs up `/home/umbel/work`, `/home/umbel/.umbel` and `/home/umbel/.claude` to R2 and does not re-arm. A start that finds the container stopped restores the latest backups before it answers. Every alarm writes one line to a log the `state` route returns (kept to 200 lines).
- **Secrets.** The worker's `ANTHROPIC_AUTH_TOKEN` is the placeholder `umbel-cloud-placeholder`, passed with `--env` like the other `ANTHROPIC_*` variables. The Outbound entrypoint's swap table has two rows for `api.deepseek.com` (`authorization` and `x-api-key`), each swapping the placeholder for the Worker secret `DEEPSEEK_API_KEY` only when the header holds it. Every other host gets 403.
- **Image** (`cloud/sandbox/Dockerfile`). `debian:trixie-slim` (digest-pinned), bash, ca-certificates, curl, git, jq, procps, tini, tmux; `sandbox-shim` from `cloudflare/sandbox:1.0.3`; umbel built with `bun build --compile --target bun-linux-x64-baseline`; Claude Code 2.1.335 for the user `umbel`, checked against the npm registry's SHA-512; `CLAUDE_CONFIG_DIR=/home/umbel/.claude` holding `.claude.json` with `{"hasCompletedOnboarding":true,"theme":"dark"}` and a `settings.json` that turns off non-essential traffic and the auto-updater; a git repository at `/home/umbel/work`. **Spike-only layer:** `test/fixtures/fake-claude.sh`, its dialog fixture and `bc` (this branch's fakes still sleep through `bc`; the fix is on `fix/fakes-no-bc`). The Worker var `UMBEL_CLAUDE_BIN` points the box's umbel at the fake for the contract run; deploy 4 removed it.

## Method

One Worker, `umbel-spike-2612031544`, deployed by hand with the pinned wrangler from `cloud/` through a throwaway copy of `wrangler.jsonc` with every name set to the Worker's. Two boxes, one at a time: `contract1` with the fake claude (Worker var `UMBEL_CLAUDE_BIN`), then `real1` with Claude Code on DeepSeek. The Mac drove them with `umbel` from this branch (`bun run src/main.ts`), on its own state root, with `UMBEL_STATE` and `UMBEL_SESSION_ID` stripped from the environment. The workers' variables were exported on the Mac and passed by name: `ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic`, `ANTHROPIC_MODEL` and the small, haiku, sonnet and opus model variables set to `deepseek-flash`, and `ANTHROPIC_AUTH_TOKEN=umbel-cloud-placeholder`. Every spawn used `--unattended`.

Timing came from a small driver that timestamped each `umbel` run on the Mac. The turn start is the `turn-start` line umbel's hook writes to `events/log` in the box, in nanoseconds, moved to the Mac's clock by an offset measured with `date +%s%N` in the box between two Mac timestamps (offset 40 to 66 ms, round trip 184 ms). CPU is the `usage_usec` delta of `/sys/fs/cgroup/cpu.stat` read through the exec route. The counter started at 0.018 s in a fresh container, so here it is per container, unlike the VM-wide counter conducted saw.

Checks before any spend: the image built and ran on this Mac (`id` uid 1000, `umbel 0.0.1`, `2.1.335 (Claude Code)`, `tmux 3.5a`), and a fake-claude spawn, send, wait and read passed inside it. Real Claude Code cannot be checked under Docker's amd64 emulation here: it crashes at start ("CPU lacks AVX support").

## 1. Spawn to first turn start: pass

From the start of `umbel spawn --host` on the Mac to the turn start in the box. The prompt was "Reply with exactly the word pong and nothing else."; every answer was `pong`.

| Worker | Box | spawn | send done | turn start | stop seen |
| --- | --- | --- | --- | --- | --- |
| `w1` | stopped: the spawn started the container | 9.12 s | 10.59 s | **10.23 s** | 12.33 s |
| `w2` | running, `w1` alive | 8.66 s | 10.43 s | **10.15 s** | 13.06 s |
| `w3` | running, `w1` and `w2` alive | 8.60 s | 10.63 s | **10.16 s** | 13.54 s |

The spawn is almost all Claude Code starting on a quarter vCPU: the HTTPS round trip is about 0.2 s, a container start 0.8 to 4.3 s. Warm passes with 4.8 s to spare; that margin is the number to watch. Other cold starts: the first start after the deploy, through the `start` route with no spawn, took **13.3 s** (13,273 ms ready); a start that restored three backups took 4.3 s and 0.78 s. No start came near the 2-minute mark, and none was cut by a request limit.

## 2. Cost of an active hour: pass

Prices from [Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/), page dated 2026-11-13, read 2026-12-03: memory 0.0000025 US dollars per GiB-second and disk 0.00000007 per GB-second, both on the provisioned size; CPU 0.000020 per vCPU-second of active use. `basic` is 1/4 vCPU, 1 GiB and 4 GB; in the box `nproc` said 1 and `MemTotal` 1,225,280 kB.

| Window | CPU-seconds / seconds | CPU | CPU per hour | Hour total |
| --- | --- | --- | --- | --- |
| the 22-minute turn (one worker running tools, one idle; alarms; backups) | 62.98 / 1,591.7 | 3.96 % | 0.0029 | **0.0129** |
| the contract suite, many umbel and fake-claude processes | 6.34 / 44.9 | 14.1 % | 0.0102 | 0.0202 |
| idle, one Claude Code alive | 0.49 / 120.3 | 0.40 % | 0.0003 | 0.0103 |
| worst case, 100 % of one vCPU | | 100 % | 0.0720 | 0.0820 |

Memory is 0.0090 and disk 0.0010 of every hour total, in US dollars, before the Workers Paid plan's included usage. Durable Object, Worker and R2 charges are not sandbox time and are left out. One idle Claude Code used 235 to 246 MB RSS; the box used 252 to 271 MB in all.

## 3. A turn longer than 20 minutes with no umbel on the Mac: pass

**The turn.** `w5` was told to run 13 Bash calls in sequence, each `bash /home/umbel/work/step.sh N`, a script that sleeps 100 s and appends `step N` to `progress.txt`, then to reply `DONE 13 steps`. The Mac ran `spawn` and `send` and exited at 15:32:55 UTC; `pgrep` found no umbel after that, and nothing called the Worker until 15:59:16.

**What happened**, from the alarm log the `state` route returned and `wrangler tail`: the turn started at 15:32:55.7. The alarm ran every minute from 15:33:00 to 15:54:16 and found `w5` busy each time (22 entries "awake w5"), and the tail showed a DeepSeek request about every 100 s. The stop landed at 15:54:58. At 15:55:19 the alarm found no worker busy, saved three directories (120,042 bytes) and did not re-arm. At 15:59:16 `progress.txt` held `step 1` to `step 13` and `umbel read w5` answered `DONE 13 steps`. The alarm's last run, after those reads, saved again at 16:00:20; at 16:11 the `state` route said `running: false`, so the box had slept by itself. `umbel read w5` then started it, restored the backups and answered `DONE 13 steps` within 2 s.

The turn ran 22 min 3 s, past the 10-minute inactivity timeout, with no client connected. This closes the gap conducted's D105 names.

**The first attempt stalled, and why.** The first prompt asked for `sleep 100 && echo step N >> progress.txt` directly. Claude Code 2.1.335 refuses that in a foreground Bash call, in bypass-permissions mode too ("Blocked: sleep 100 followed by: echo step 1 …"), and the model then asked the user with `AskUserQuestion`. That fired a `permission_prompt` notification, so `status` read the worker as `input`, not `busy`. The alarm did what its rule says: it saved the box and let it sleep, and the tmux session went with the container. This shows a real limit: **a worker waiting for input keeps its box awake for about 11 minutes only**, then reads `dead`. The plan's 30-minute grace for a waiting worker is not built; the brief's rule re-arms on `busy` alone.

## 4. A forced restart keeps the files and the last answer: pass

After the turn and the alarm's backup: `destroy` stopped the container with no backup of its own (0.2 s). `start` answered in 0.94 s, ready in **783 ms**, having restored `/home/umbel/work` (16,423 bytes), `/home/umbel/.umbel` (7,392) and `/home/umbel/.claude` (96,284). Then `git status --short` showed `?? progress.txt` and `?? step.sh`, `progress.txt` had 13 lines ending `step 13`, `umbel read w5` answered `DONE 13 steps` with the turn's usage, and `umbel status w5` said `dead`: the files and transcripts come back, the tmux session does not, as the plan predicts.

What this does not cover: a box destroyed during a turn loses everything since the last backup, and no backup is taken while a worker is busy.

## 5. The contract suite through the cloud host: pass

`test/e2e/host-contract.test.ts` runs each scenario locally and on the host side and compares the JSON field by field. With `UMBEL_CONTRACT_CLOUD_HOST`, `_URL` and `_BOX` set, the host side is the cloud box. Through the box: `host ls`; spawn, send, wait (stop), read, actions, diff, status, capture, logs, kill and prune; wait settling `input`, `dead` and `timeout`; `ls` with a HOST column; MCP spawn, send, wait, read, ls and kill; a workflow worker; one name on one host and `attach` refused; a literal `--env` refused; the plain-prune sweep. The two tests about exec hosts (a command that cannot run, a host that drops rounds) ran on exec hosts in the same run.

- Run 1: stopped in `beforeAll`: `host add` found no pairing token, because the suite moves HOME for its CLI runs and `security` finds the login keychain through HOME. Fixed (the account's home from `id -P`).
- Runs 2, 3 and 4: **13 of 13 pass**, 46 s, 45 s and 45 s. Runs 3 and 4 ran on the final Worker code.
- The same file without the variables (exec host): 13 of 13. The full suite: 1279 of 1279, exit 0.

## Also recorded

- **Image:** 302,173,824 bytes compressed (`docker image inspect`), 689 MB on disk inside (`du`); Claude Code is 401 MB of it and umbel 90 MB. Docker reports 1.03 GB for the image.
- **Deploy:** the first, with the image build and push, 83 s (73.4 s upload, 2.3 s triggers). A Worker-only deploy, image unchanged, 16 s.
- **Location:** the Worker answered from Oslo (`cf-ray` ending `-OSL`). The container's location is not visible.
- **Secrets stayed out.** In the box `${#ANTHROPIC_AUTH_TOKEN}` and `${#DEEPSEEK_API_KEY}` in the exec environment were 0. `curl https://api.deepseek.com/models` with the placeholder answered 200 through the swap; `https://example.com/` and `http://api.deepseek.com/` answered 403.
- **exec runs as the user it names.** `id` printed `uid=1000(umbel)`. The Containers page's warning that `user` "does not restrict a process" under the `durable_object` policy is about isolation, not identity.

## Where the design did not fit, and what was changed

1. **workers.dev cancels an answer that sends nothing for 60 s.** An 80 s exec was cut at 60.1 s, and `wrangler tail` showed `outcome: canceled`, `wallTime: 60013`, even after the status had gone out. A wait round, an idle-timeout round or a cold start can take that long. `start`, `exec` and `stop` now answer at once and send one space every 15 s until the JSON result (`cloud/src/streamed.ts`); an 80 s exec then came back whole. A failure on those routes is a 200 with `{"error": …}`, which the client reports as a host that did not answer.
2. **`ctx.container.exec` inherits none of the start environment** but `PATH`, so the box passes its whole environment on every exec, and a caller's `--env` cannot override `HOME` or the state root.
3. **The fake claude for the contract run** is chosen by a Worker var, `UMBEL_CLAUDE_BIN`. On an exec host the caller's environment carries it, but nothing of the Mac's environment beyond `--env` names reaches a cloud box, and a Mac path means nothing there. A spike-only knob; deploy 4 removed it.
4. **The Keychain is found through HOME,** and Bun's `os.userInfo().homedir` answers `$HOME`. The token is now read with the account's home from `id -P`.
5. **One cloud host is one box,** so a second box needs its own host name and its own Keychain item holding the same token. Fine for the plan's one box per worker, awkward for a person pairing one Worker.
6. **No route deletes a box's backups or its Durable Object storage.** `destroy` is the brief's forced restart (no backup, records kept). Cleanup took the object keys from the `state` route and deleted them with wrangler, which has no `r2 object list`. The plan's `prune` across a cloud host needs that route.
7. **`ANTHROPIC_*` came from the Mac by name,** as the DeepSeek recipe in cli-reference.md does locally, instead of from the box. The Worker knows only the swap table, so it stays provider-neutral.
8. **The plan file is on branch `plan/cloud-host`,** not in this worktree, and `docs/research/` is in `.gitignore`; this report is committed with `git add -f`.

## Resources created and deleted

All times UTC, 2026-12-03.

| Resource | Created | Deleted |
| --- | --- | --- |
| R2 bucket `umbel-spike-2612031544` | 14:44:51 | 16:13:23, after its 6 objects by exact key (`box-backups/<id>.tar.zst`); a bucket delete succeeds only when empty |
| Worker `umbel-spike-2612031544`, 4 deploys, with the Durable Object class `Box` and secrets `DEEPSEEK_API_KEY`, `PAIRING_TOKEN` | 14:46:18 | 16:12:32, `wrangler delete` |
| Container application `umbel-spike-2612031544` (`f7be25dedd4a49aa9c1fd106de782a03`) | 14:46:18 | 16:12:40, `wrangler containers delete` |
| Image `umbel-spike-2612031544-box-box:wrangler-mx7o2176` (`sha256:3db3cc7e…`) | 14:46:18 | 16:13:06, `wrangler containers images delete` |
| Keychain item `umbel-cloud` / `umbel-spike-2612031544` | 14:46:30 | after the run; a lookup then exits 44 (not found) |
| Container starts: 5 of the 12 allowed, one box at a time | 14:46:43, 15:01:12, 15:31:54, 16:11:12, 16:11:20 | last container destroyed 16:11:43 |
| Local images `umbel-spike-local:check` and the wrangler-tagged registry image | during the run | `docker image rm` |

Final checks, all exit 0 with no `umbel-spike` entry: `wrangler containers list --json`, `wrangler containers images list --json`, `wrangler r2 bucket list`. The container and bucket lists match the ones read before the run. `wrangler deployments list --name umbel-spike-2612031544` answers "This Worker does not exist on your account. [code: 10007]" and the workers.dev URL answers 404. As in conducted's spike, no wrangler command lists Durable Object namespaces, so the namespace's deletion with its Worker is not proven by a list. Docker's build cache on this Mac keeps the image's layers; it is shared with other projects and was left alone. The local state root, driver and logs under `/tmp/umbel-spike`, `cloud/sandbox/build/` and the throwaway `cloud/wrangler.spike.jsonc` were trashed.

## Spend

- **Sandbox:** about 67 minutes of container time on `basic` in five starts, and about 100 CPU-seconds. At the rates above that is 0.010 US dollars of memory, 0.001 of disk and 0.002 of CPU: about **0.013 US dollars**, inside the Workers Paid plan's included usage. The account's bill was not read.
- **DeepSeek:** 71,151 uncached input, 244,096 cached input and 4,786 output tokens over five workers, about **0.014 US dollars** at the off-peak `deepseek-flash` prices on DeepSeek's pricing page (read 2026-12-03). The account balance went from 7.13 to 7.12 US dollars.

## Not measured or not built

- A Mac-side `wait` over the cloud host on a long turn. Criterion 3 had no Mac umbel by design; an 80 s exec shows a 50 s wait round fits.
- A backup during a busy turn, and the 30-minute grace for a worker waiting on input (see criterion 3).
- A cold start in a location that never pulled the image, and the container's location.
- `umbel host deploy`, `host remove`, code in and out, subscriptions: out of scope.
- Durable Object, Worker request and R2 charges.

## Dogfood: what the tools got wrong or made hard

GitHub is suspended, so these are listed here instead of filed.

- **umbel: `read` returns another worker's answer when two claude workers share a cwd and the asking one has not stopped yet.** Seen in the box: `w4` (turn blocked on a question, no Stop) had `meta.jsonlPath` set at spawn to `w3`'s transcript, the newest file in `~/.claude/projects/-home-umbel-work/` before `w4`'s own existed, although `events/worker-session` named its own (`8b58715d…`). `umbel read w4` printed `pong`, `w3`'s answer. Repro: spawn two claude workers in one cwd, finish a turn on the first, spawn the second, send it a turn that blocks on a permission prompt, `read` the second. Local behaviour, so not touched here.
- **umbel: `spawn` exits 0 for a claude that dies at start.** Under Docker's amd64 emulation on this Mac, Claude Code 2.1.335 crashes at once (SIGSEGV, "CPU lacks AVX support"); `umbel spawn` still printed the session and exited 0, and `status` then said `dead`. Repro: the box image under `docker run --platform linux/amd64` on Apple silicon, `umbel spawn --name x --cwd ~/work`.
- **umbel: the claude worker's `input` reason for `AskUserQuestion` reads as a permission prompt.** The notification was `permission_prompt` with "Claude needs your permission" and `tool_name: null`, for a question with options, so `status` would say permission where question is meant.
- **Claude Code 2.1.335 blocks a foreground `sleep N && …` Bash call** ("Blocked: sleep 100 followed by: echo step 1 …"), even in bypass-permissions mode, and the model then asks the user. Any test or workflow that sleeps in a Bash call stalls on input. Not an umbel bug; the long-turn design had to move the sleep into a script.
- **Bun 1.3.14: `os.userInfo().homedir` answers `$HOME`**, where Node answers the passwd entry. It made the Keychain lookup fail whenever HOME was moved; umbel now reads `id -P`.
- **wrangler 4.159: no `r2 object list`.** Emptying a bucket needs the keys from somewhere else (here, the Box's `state` route). `r2 bucket create` also asks "add it to your config?" and silently answers no in a non-interactive run.
- **workers.dev cancels a silent answer at 60 s** (tail: outcome `canceled`, wallTime 60013 ms), with the status already sent. Not in the Sandbox SDK or Containers docs read for this run. Fixed here with a whitespace heartbeat.
- **Sandbox/Containers docs:** "`user` does not restrict a process in a deployed container with the `durable_object` scheduling policy" reads as if `user` were ignored; it is honoured (`id` printed uid 1000 through `exec` with `user: "umbel"`). The page means it is not a security boundary.
- **weeder (pre-commit), false positives with text:** S4 "`sameToken` / `outboundRequest` / `PLACEHOLDER` / `SwapRule` was exported by this change, and only tests reach it from outside its own file": each runs in the product path inside its own file and is exported so its test can reach it. (The same warning on `CloudExecRequestSchema` was right when given: `cloud/` used it from the next commit.) S3 "production code was added that prints for a person to read: `console.log`" in `cloud/src/outbound.ts`: in a Worker, `console` is the log channel (`observability.enabled`). T12 "passes "Bearer the-box-own-key" in and checks only that the same string comes back out": pass-through untouched is the behaviour under test. D1 fires on every `package.json` edit, including the `lint` script.
- **tilth was not used.** The session searched and read with shell tools, so it has no findings on tilth.

## Build step 1, hosts and secrets (branch `feat/cloud-hosts-secrets`)

Code and tests landed on 2026-12-03 in commit `9561bee`. The live proof on a throwaway Worker has not run yet: the code was finished after 21:30, and quiet mode (22:00 to 08:00) rules out a deploy and a Docker build. What it must show, and nothing below claims: two DeepSeek workers on one host in two boxes, both answering; only `umbel-secret:<NAME>` placeholders in a box's environment; a placeholder refused on an allowed host whose row does not carry its name; the contract suite through the cloud host on the `box-test` image; every resource deleted and proven gone.

**Which header each CLI writes its key in**, seen by pointing the installed binary at a listener on 127.0.0.1 that answered 401, with a placeholder key and a home under /tmp:

| CLI | Variable | Header seen |
| --- | --- | --- |
| Claude Code 2.1.335 | `ANTHROPIC_API_KEY` | `x-api-key: umbel-secret:ANTHROPIC_API_KEY` |
| Claude Code 2.1.335 | `ANTHROPIC_AUTH_TOKEN` | `authorization: Bearer umbel-secret:ANTHROPIC_AUTH_TOKEN` |
| codex 0.154.0, a provider with `env_key = "OPENAI_API_KEY"` | `OPENAI_API_KEY` | `authorization: Bearer umbel-secret:OPENAI_API_KEY` |
| git 2.53.0, a credential helper giving the placeholder as password | `GH_TOKEN` | `authorization: Basic <base64 of x-access-token:umbel-secret:GH_TOKEN>`, after a 401 |

Not seen: gemini (the Homebrew node it runs on fails to load `libsimdjson.33.dylib` on this Mac), opencode (not run), gh (only its binary's `token %s` string). codex's default OpenAI provider ignored `OPENAI_BASE_URL` and opened `wss://api.openai.com/v1/responses`, a WebSocket, with the placeholder; OpenAI answered 401, so nothing was spent. Whether the Worker's outbound handler carries a WebSocket upgrade is not known yet, and it decides whether codex works in a box.
