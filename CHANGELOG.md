# Changelog

## [Unreleased]

- The prompt keeps its line breaks in the transcript (`promptEntry()`): the first line carries `❯`,
  the rest indent under it, instead of `flatLine()` collapsing the whole task into one row.
- A tool's outcome folds into its own `⏺ tool args` row — the icon turns `✓`/`✗` and the duration is
  appended in place — matched by `toolCallId`, so parallel calls to the same tool stay attributable
  instead of trailing unattributed `✓ bash (0.0s)` rows. A result with no matching start row (already
  evicted) still stands alone.
- The list and detail header show what a running child is doing, in colour: `◉ streaming` (text
  arriving), `◉ tool` (a tool executing) or `◉ waiting` (waiting for the LLM); `Subagent.phase` is
  updated from the RPC events.
- Long labels marquee through their slot in the list instead of ending in `…`, so the duration,
  tokens and model after them stay visible. The overlay redraws itself on a 500 ms tick, so durations
  (and the marquee) advance without moving the selection.
- The per-turn 30-minute watchdog is gone, along with `timeoutSeconds`,
  `PI_SUBAGENT_TIMEOUT_SECONDS` and `turnTimeoutMs`. The child is a normal Pi process, so its network
  reads follow Pi's own `httpIdleTimeoutMs` (its default, a number of ms, or `disabled`); a turn is
  never stopped for merely running long.

## [0.3.2] - 2026-12-21

- A subagent transcript or label can no longer desynchronise the overlay's frame. The box is text, not
  a terminal emulator, so the child's output is sanitised as it is drawn: SGR (`ESC[...m`) and OSC 8
  hyperlinks are kept, and every other escape — `ESC[6n` (which the real terminal answers, delivering
  the cursor position into Pi's input stream), `ESC[2J`, `ESC[?25l`, `ESC[!p`, `ESC[1G`, `ESC7`/`ESC8`,
  `ESC c`, `ESC(B`, `ESC]0;title`, DCS — becomes a visible control picture instead. A raw CR, BEL, NUL
  and the C1 range are pictured too, and a tab expands to the three columns `visibleWidth` counts, so a
  guest console log (QEMU serial, systemd) can be read without moving the cursor or the borders.
- A stored transcript chunk that holds line breaks is split into rows before layout: `record()` keeps
  whatever the child emitted, and with `w` (truncate) a newline inside a row used to break the frame.
  Everything Pi draws from us goes through the same sanitiser: the overlay's transcript and labels,
  the tool results (`label`, `error`, the failing lookup that lists every label), the notification
  body and header, and the UI notices. The answer file is the exception: it is written raw, because
  it is the reader's copy, not a terminal surface.
- Transcript entries are no longer capped at record time: `flatLine()` collapses whitespace without
  cutting, so `w` (wrap) shows the whole entry and only truncate mode clips the row at the border,
  using the same single-glyph `…` ellipsis as `oneLine` instead of pi-tui's ASCII `...`.

## [0.3.1] - 2026-12-10

- A blank `model` parameter no longer bypasses the session model. A model that fills the optional
  string with `""` instead of omitting it shadowed the inherited model (`""` is not nullish, so the
  `??` chain stopped there), and the child was spawned without `--model`, quietly running on its own
  default (the global `defaultModel`) while the parent session used something else. Blank now counts
  as unset, and `resolveModel()` trims both the explicit value and `PI_SUBAGENT_MODEL` before falling
  back to `ctx.model`; `Subagent#start()` trims as well.

## [0.3.0] - 2026-12-09

- `/subagents` follows the session while it stays open: a subagent started after the modal was opened
  now appears in the list (and a dropped one disappears), instead of the rows staying frozen at what the
  overlay saw when it opened. It also opens on the newest agent, which is the row the list leads with.
- The detail header reads like a list row — `sa-3 · ◉ running · label · 5.0s · ↕12k · model`, with the
  id dimmed — instead of leading with the icon and splitting it from the status. The plain-text
  transcript of the non-TUI modes uses the same field order (id, status, label, duration, model, path).
- The empty list no longer opens with a blank row: that gap separates the body from the header, and an
  empty list has no header, so the "No subagents in this session yet." message now sits right under the
  top border.
- The completion notification no longer carries a truncated copy of the answer. Each turn writes its
  final answer as a `.md` beside the child's session file (same name, `.md` extension), newlines and
  markdown intact, and the body reports `<result-file>` and `<result-chars>` instead of `<result>`: the
  parent reads the file only when it needs the content, so short answers cost nothing extra and long
  ones are no longer amputated mid-sentence. A follow-up turn that answers overwrites the file, so it
  always holds the latest answer; with no session file (or a failed write) the notification falls back
  to the old inline preview.
- Fixed a stale-answer leak: the result was kept across turns, so a follow-up that was killed, stopped
  or refused without a complete assistant message reported the **previous** turn's answer as its own.
  The answer (and its file) now belongs to the turn, and a prompt rejected before the turn starts still
  keeps the answer it never replaced.
- `/subagents` lists the newest subagent first. The shared list stays append-ordered, so eviction still
  drops the oldest entry; only the rows are reversed, and the selection follows its agent (actions and
  the reopened list keep referring to the agent, not to a row number).

## [0.2.0] - 2026-12-06

- Terminology: the action is **stop** everywhere (`stop`, `stopped`). The overlay keys now mirror
  `pi-simple-background-tasks`: `d` stop / `d delete` (contextual) and `D` kill, `a` stop all; the
  old `k` stop and `K` kill are gone, and `j`/`k` scroll the transcript again (`↑↓`/`PgUp`/`PgDn`/
  `g`/`G` still work).
- The settled status is `stopped` instead of `aborted` in the tool result and the notification
  body; `Subagent#stop()` and `stopFallbackMs` replace `abort()`/`abortFallbackMs`.
- `stop` and `kill` are now documented by what they do to a running turn: `stop` ends the turn and
  keeps the process (the subagent stays inspectable and accepts a follow-up), `kill` interrupts the
  work in progress by terminating the process. A kill no longer removes the entry: it stays listed
  as `killed` (`⊘`), which still frees a `maxRunning` slot. `subagent_stop signal: "kill"` and the
  overlay's `D` both behave that way.
- `d` becomes delete for `done`, `stopped` and `killed` entries: it removes the entry from
  `/subagents` and disposes the process, so nothing has to be killed first. It never shows while
  the turn runs (there `d` stops), and an `error` entry stays listed until eviction or shutdown.
- Both footers (list and detail) follow the selection and show the same actions: `s send · d stop ·
  D kill` while a turn runs, `stopping…` once the stop is requested, `d delete` for settled
  entries, and `a stop all` while anything is running. `d`/`D`/`a`/`s` also work from the list, so
  an entry can be stopped or deleted without opening it, and a kill no longer closes the overlay.
- The overlay frame takes the theme's `borderAccent` token instead of `dim`, so the box is visible in
  every theme (the side `│` lines stay dim); no hardcoded RGB like the sibling overlay.
- The empty state is the same overlay now (message plus the usual frame and footer, `f fullscreen`
  included) instead of a bare box that only offered `q/x close`.
## [0.1.4]

- Pi 1.8's `pi.appendUsage()` accounts every subagent assistant message in the parent session, so
  the footer's cost and the `/session` per-model breakdown now include what the subagents spent
  (`kind: "subagent"`, note `<id> <label>`). Hosts older than 1.8 lack the hook and are skipped.
- `ncu -u`: `@biomejs/biome` `^2.6.10`, `@types/node` `^26.6.11`; `biome.json` migrated to the
  2.6.10 schema and the README blank line the new formatter wants.

## [0.1.3]

- New `subagent_stop` tool: the model can cancel a subagent UNIX-style, targeting it by `id`
  (`sa-1`) or by its label. `signal: "stop"` (default) aborts the running turn and keeps the
  process alive for inspection; `signal: "kill"` terminates the process and drops it from
  `/subagents`, which also frees a `maxRunning` slot. Same two actions as the overlay's `a`/`d`
  keys. An ambiguous label is refused with the candidate ids, and `stop` refuses an agent that is
  not running (`kill` releases it).
## [0.1.2]

- `/subagents` is now a multi-agent overlay: `↑`/`↓` select an agent (and scroll in the
  transcript), `→`/`Enter` open the detail, `←` go back, `j`/`k` scroll a line, `PgUp`/`PgDn`
  scroll by page, `g`/`G` jump to top/bottom, `w` toggles wrap and `f` goes fullscreen.
- Close with `q`, `x` or `esc`.
- Overlay is anchored top-right at 96 columns (minimum 64) so it no longer covers the whole screen.
- The empty overlay separates its message from the footer with a blank row, like the list and
  detail views.
- `npm test`: a `node:test` suite that renders the overlay against a fake TUI (empty state,
  list counts, scrolling, detail view, actions, fullscreen gating) plus unit tests for the
  `textOf`, `oneLine`, `firstWords`, `formatTokens` and `formatDuration` helpers. No model calls.
- List rows and the detail header put duration and a compact token badge (`↕116k`) before the
  model, so a long model name is truncated instead of the metrics.
- `pi-subagent.json` plus `PI_SUBAGENT_*` overrides configure `sessionDir`, `maxRetained`,
  `maxRunning` and `timeoutSeconds`.
- A child that dies mid-turn now fails the turn immediately instead of hanging until the timeout,
  an abort's fallback timer no longer closes a follow-up turn, a rejected follow-up rolls the
  status back, and the footer count refreshes when an agent settles outside a tool call.
- At most `maxRunning` (8) subagents run at once; the transcript keeps the last 4 000 lines and the
  overlay coalesces streaming redraws.
- The `subagent` tool no longer waits for the turn: it returns once the child runs and delivers the
  answer as a `subagent-notification` steering message (`notifyOnCompletion` /
  `triggerOnCompletion`, default on), with a compact renderer and a per-turn timeout watchdog.

## [0.1.1]

- `/subagents` overlay now draws a rounded box border around the transcript.
- Subagents keep their own extensions so the session model (e.g. a `llama.cpp` local model)
  resolves; recursion is prevented with a `PI_SUBAGENT_CHILD` env gate instead of `--no-extensions`.
- Model is passed as a single `--model provider/model`; dropped the flaky `--name` flag.

## [0.1.0]

- `subagent` tool: spawns one `pi --mode rpc` child per subagent, waits for the turn and returns
  the final answer.
- `/subagents` command: overlay with live transcript, abort, steer/follow-up and drop.
- Subagents inherit the current session model (`model` parameter and `PI_SUBAGENT_MODEL` override it).
- Each subagent gets its own session under `~/.pi/agent/subagent-sessions/`.
