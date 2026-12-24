# Built-in skills

Each folder here is a skill that ships inside the ws binary: `<name>/SKILL.md`
plus any sibling `.md` files it references. `ws skill` extracts them, read-only,
to `$XDG_DATA_HOME/ws/skills/<name>/` (default `~/.local/share/ws/skills`) and
links tools to that copy, so a new ws updates every tool.

While editing them, `ws skill install --dev` links the managed copy to this
checkout instead, so edits are live.

## The skills

| Skill | Use |
|---|---|
| `workspace-run` | Do a task on a real system with the blocks in the workspace. |
| `workspace-write` | Turn a task done once into reusable blocks. |
| `pinpoint` | After an unclear answer: an independent critic reads it, the agent proves the open causes within a time budget and restates it as Problem, Cause, Fix. |
| `audit-session` | Check a session against `audit-session/principles.md` with an independent reader of the transcript. |
| `suspects` | Answer a "why does this fail" question as candidate causes with evidence; the user picks the direction. |
| `session-board` | A panel beside the chat: what the agent does now, where it works, what it checked and changed. |

`session-board` is a Claude Code plugin that rides the skill shelf: its folder also holds `.claude-plugin/plugin.json`.

`pinpoint`, `audit-session` and `suspects` run only when the user types them
(`disable-model-invocation: true`). The first two read the session's transcript
with `scripts/session-dump.py` and start a subagent, so they work in Claude Code only.
