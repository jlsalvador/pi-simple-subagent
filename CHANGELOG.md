# Changelog

## [0.1.2]

- `/subagents` is now a multi-agent overlay: `←`/`→` switch between agents, `↑`/`↓` (and
  `j`/`k`) scroll, `PgUp`/`PgDn` scroll by page, `g`/`G` jump to top/bottom.
- Close with `q`, `x` or `esc`.
- Overlay is anchored top-right at 60% width so it no longer covers the whole screen.
- The empty overlay separates its message from the footer with a blank row, like the list and
  detail views.
- `npm test`: a `node:test` suite that renders the overlay against a fake TUI (empty state,
  list counts, scrolling, detail view, actions, fullscreen gating) plus unit tests for the
  `textOf`, `oneLine`, `firstWords`, `formatTokens` and `formatDuration` helpers. No model calls.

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
