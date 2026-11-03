# Changelog

## [0.1.0]

- `subagent` tool: spawns one `pi --mode rpc` child per subagent, waits for the turn and returns
  the final answer.
- `/subagents` command: overlay with live transcript, abort, steer/follow-up and drop.
- Subagents inherit the current session model (`model` parameter and `PI_SUBAGENT_MODEL` override it).
- Each subagent gets its own session under `~/.pi/agent/subagent-sessions/`.
