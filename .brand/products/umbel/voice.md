# umbel, voice delta

Inherits the plotplot umbrella voice. One signature line and a terminology table, merged with the
umbrella at read time.

**Signature phrase:** *any agent can run the others.*

## Terminology

| Use | Not | Why |
|---|---|---|
| worker | subprocess, bot, child | An agent CLI umbel runs. It keeps its session from one turn to the next. |
| caller | orchestrator, master | Whoever asks umbel for a worker: an agent, a script or a person. |
| provider | vendor, backend, model | The CLI a worker runs: claude, codex, gemini, opencode or agy. |
| turn | task, run | One prompt and all the work until the worker stops. |
| reason | status, result | Why a wait ended, such as `stop`, `input` or `dead`. The caller branches on it. |
| read-only | sandboxed, safe | The system refuses the worker's writes. It can still read and reach the network. |

Product name is lowercase, except where it opens a sentence in running text.
