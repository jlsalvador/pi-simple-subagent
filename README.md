# pi-simple-subagent

KISS subagents for [Pi](https://pi.dev): **one subagent = one `pi --mode rpc` process**.
No frameworks, no global state, no layers: the child is driven by `RpcClient` (the official RPC
client), and everything the UI shows comes from that channel.

- **`subagent` tool**: the model delegates a self-contained task. The call returns as soon as the
  child is running; the answer arrives later as a `subagent-notification` message. Several calls in
  one assistant message run in parallel.
- **`subagent_stop` tool**: the model cancels work UNIX-style, by `id` (`sa-1`) or by label:
  `signal: "stop"` stops the running turn and keeps the process alive for inspection,
  `signal: "kill"` terminates it and keeps the entry listed (also freeing a `maxRunning` slot).
- **`/subagents`** (`Ctrl+Alt+A`): pick a subagent to open an overlay with its live transcript,
  status, model, tokens and session path. It opens on the newest agent, and the list runs newest
  first (the most recent turn is the top row) while the selection follows its agent, not the row. The
  rows are live: a subagent started or dropped while the modal is open shows up or disappears at once.
  A running row shows what the child is doing right now, in colour: `◉ streaming` (green, text
  arriving), `◉ tool` (a tool executing) or `◉ waiting` (idle, waiting for the LLM). Long labels
  marquee through their slot so the duration, tokens and model stay visible, and the list redraws on
  its own so durations tick without touching the selection.
  The footer follows the selection, like the sibling `pi-simple-background-tasks` overlay: `s` send /
  follow-up, `d` stop while the turn runs
  (hidden once the stop is requested) and `d` delete for `done`, `stopped` or `killed` entries, `D` kill
  while the turn runs, `a` stop all running agents, `q`/`x` close, `w` wrap, `f` fullscreen, and
  `↑↓`/`j`/`k`/`PgUp`/`PgDn`/`g`/`G` scroll.

## Install

Published as [`pi-simple-subagent`](https://www.npmjs.com/package/pi-simple-subagent) on npm and
maintained on [GitHub](https://github.com/jlsalvador/pi-simple-subagent).

```bash
# from the npm registry (declared in ~/.pi/agent/settings.json)
pi install npm:pi-simple-subagent

# or straight from the repository, pinned to a tag
pi install git:github.com/jlsalvador/pi-simple-subagent@v0.3.2

# try it for one invocation without adding it to settings
pi -e npm:pi-simple-subagent
```

Pi discovers the extension on start; `/reload` picks up a new version.

## Development

```bash
git clone https://github.com/jlsalvador/pi-simple-subagent.git
cd pi-simple-subagent
npm install            # peer packages (@earendil-works/*, typebox) plus dev deps
pi install .           # register this checkout as a package

node scripts/check-load.mjs                  # extension loads + /subagents registered (no model call)
npm run check                                 # biome (lint + format)
npm test                                      # overlay rendering + helper tests (no model call)
npm run typecheck                             # tsc --noEmit
```

## Model

By default a subagent uses **the model selected in the current session** (it is passed explicitly
as a single `--model provider/model` to the child instead of letting the child resolve its own default).

Precedence:

1. `model` parameter of the tool (`provider/model`),
2. `PI_SUBAGENT_MODEL` environment variable (`provider/model`) — handy to pin every subagent to a
   cheap or local model,
3. the parent session's model.

```bash
export PI_SUBAGENT_MODEL=llama.cpp/unsloth/Qwen3.8-27B-GGUF:Q2_K_XL
```

## Sessions and inspection

Every subagent writes its own session under `~/.pi/agent/subagent-sessions/` (override:
`PI_SUBAGENT_SESSION_DIR`; the exact path is returned in the tool result and shown in the overlay).
When a turn ends the process stays alive so it can still be inspected; it is closed on Pi shutdown,
when the retention limit (`maxRetained`, 20 by default) evicts it, or with `d` in `/subagents`.
`/reload` fires `session_shutdown`, so it stops every child and the list starts empty again: the
extension keeps no state on disk. The only thing it writes is the final answer of each turn, as a
`.md` next to that session file (see [Completion notifications](#completion-notifications)).

### Untrusted output

The transcript is text, not a terminal emulator: the child's output may hold control sequences (a
guest console log from QEMU serial, systemd's colour codes) and they are sanitised as the overlay
draws them. SGR colours and OSC 8 hyperlinks are kept — `pi-tui` measures both, so the box keeps its
width — while every other escape becomes a visible control picture (`␛[6n`, `␛[2J`, `␛]0;title…`), as
do a raw CR (`␍`), BEL (`␇`), NUL (`␀`) and the C1 range (`⟨U+009B⟩`). Tabs expand to the three
columns the width calculation assumes, and a chunk that holds line breaks is split into one row per
line before layout. Everything Pi draws from us goes through the same sanitiser — the overlay's
transcript and labels, the tool results (label, error, and the failing lookup that lists every label),
the notification body and header, and the UI notices — while the answer file stays raw, because it is
the reader's copy rather than a terminal surface.

Consumed from RPC:

| Signal                                 | Use                                                    |
| -------------------------------------- | ------------------------------------------------------ |
| `message_update` / `message_end`       | live transcript and final answer                       |
| `tool_execution_start/end`             | `⏺ tool args` row, folded in place to `✓`/`✗ … (0.4s)` |
| `auto_retry_start`, `compaction_start` | transcript notes                                       |
| `agent_settled`                        | turn end (`done` / `stopped` status)                   |
| `get_state`                            | model and session file                                 |
| `stop`, `steer`, `prompt`              | overlay `k` and `s` keys                               |

## Stopping a subagent

`stop` ends the running turn but leaves the process alive, so the subagent stays inspectable and
accepts a follow-up. `kill` interrupts the work in progress: it terminates the process, so nothing
of that turn survives. The overlay puts them on `d` and `D`, and once the turn is over the same `d`
deletes the entry:

| Where       | Action                                     | Effect                                                          |
| ----------- | ------------------------------------------ | --------------------------------------------------------------- |
| overlay `d` | `subagent_stop` `signal: "stop"` (default) | while running: stop the turn; the process stays alive           |
| overlay `D` | `subagent_stop` `signal: "kill"`           | while running: interrupt the work in progress and kill it       |
| overlay `a` | —                                          | stop every running agent at once                                |
| overlay `d` | —                                          | delete a `done`, `stopped` or `killed` entry (also disposes it) |

The tool targets a subagent by `id` (`sa-1`) or by the label it was started with; an ambiguous
label is refused with the candidate ids. `stop` requires a running turn (it refuses a settled one:
use `kill` to release it), and the stop still delivers the usual `stopped` notification. `kill`
works on any retained subagent and frees a `maxRunning` slot.

## Completion notifications

A finished turn is delivered to this session like a background task: a custom message
(`subagent-notification`) sent with `deliverAs: "steer"`, so it wakes the session instead of being
polled. Per call, `notifyOnCompletion` (default `true`) and `triggerOnCompletion` (default `true`)
control delivery:

| `notifyOnCompletion` | `triggerOnCompletion` | Result                          |
| -------------------- | --------------------- | ------------------------------- |
| `true`               | `true`                | notification starts a new turn  |
| `true`               | `false`               | notification is passive (shown) |
| `false`              | —                     | nothing is delivered            |

The body carries `id`, `label`, `status`, `duration-seconds`, `tokens`, `session-file`, a pointer
to the answer and a guidance line; `details` mirrors the tool result. `/subagents` stays available
for live inspection while the turn is still running.

**The answer is not pasted into the notification.** A turn's final answer is written as a sibling
`.md` of the child's session file (same name, `.md` extension), newlines and markdown intact, and the
body reports `<result-file>` plus `<result-chars>`:

```xml
<subagent-notification>
  <id>sa-3</id>
  <label>review</label>
  <status>done</status>
  <duration-seconds>12.4</duration-seconds>
  <tokens>8000</tokens>
  <session-file>~/.pi/agent/subagent-sessions/2026-…_<uuid>.jsonl</session-file>
  <result-file>~/.pi/agent/subagent-sessions/2026-…_<uuid>.md</result-file>
  <result-chars>18422</result-chars>
  <guidance>… The full answer is in <result-file>: read it when you need the content.</guidance>
</subagent-notification>
```

So a cheap answer costs no extra tokens at all, and a long one costs a single `read` of a clean
markdown file instead of a truncated copy in every notification. A follow-up turn that answers
overwrites that file, so it always holds the latest answer; a turn that produces none reports no file
(the previous one stays on disk, unreferenced) and the body says `(no output)`. When the child reports
no session file (or the write fails) the notification falls back to an inline `<result>` preview
instead of losing the answer.

## Usage and cost

On Pi 1.8+, every assistant message of a subagent is recorded in this session with
`pi.appendUsage({ kind: "subagent", provider, model, usage, note: "<id> <label>" })`. The footer's
cost and the `/session` per-model breakdown therefore include what the subagents spent, while the
subagent stays a separate session. Older hosts lack the hook and are skipped.

## Configuration

Optional, following the Pi extension-config pattern:

- global: `<agent dir>/extensions/pi-subagent.json`
- project: `<cwd>/.pi/pi-subagent.json` (overrides the global keys)

```json
{
	"sessionDir": "~/agent/subagent-sessions",
	"maxRetained": 20,
	"maxRunning": 8
}
```

Unknown keys and invalid values are hard errors. Environment variables override both files:
`PI_SUBAGENT_SESSION_DIR`, `PI_SUBAGENT_MAX_RETAINED`, `PI_SUBAGENT_MAX_RUNNING` (plus
`PI_SUBAGENT_MODEL` and `PI_CLI_PATH` above). There is no per-turn watchdog in this extension: the
child is a normal Pi process and its network reads time out (or not) according to Pi's own
`httpIdleTimeoutMs` setting — Pi's default when unset, a number of milliseconds, or `disabled`,
which turns the timeout off. A turn is never stopped just for taking long.

## Deliberate limits

- The child runs with its normal extensions (so built-in/custom providers like `llama.cpp` work and
  the session model is usable). Recursion is prevented the other way: the child is spawned with
  `PI_SUBAGENT_CHILD=1`, which makes this extension a no-op inside the child — no `subagent` tool,
  no `/subagents`. The child's UI dialogs (`select`, `confirm`, `input`, `editor`) are
  **auto-cancelled** and noted in the transcript, because nobody can answer them from here.
- `RpcClient` spawns the CLI with `node`; the CLI path is derived from the running Pi process
  (override: `PI_CLI_PATH`).
- At most 8 subagents run at once (`maxRunning`); beyond that the tool refuses with an explicit
  error instead of queueing.
- `scratch/` holds manual smoke tests that **make real model calls** (nothing runs them
  automatically).

## Layout

```
src/extension.ts   `subagent` tool + `/subagents` command + footer status
src/subagent.ts    RPC child process, transcript, stop/steer, session
src/viewer.ts      TUI overlay (transcript + scrolling + actions)
```
