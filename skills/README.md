# Built-in skills

Each folder here is a skill that ships inside the ws binary: `<name>/SKILL.md`
plus any sibling `.md` files it references. `ws skill` extracts them, read-only,
to `$XDG_DATA_HOME/ws/skills/<name>/` (default `~/.local/share/ws/skills`) and
links tools to that copy, so a new ws updates every tool.

While editing them, `ws skill install --dev` links the managed copy to this
checkout instead, so edits are live.

When you rename or remove a skill here, add its old name to `Retired` in
`internal/skill/builtin.go`. The next ws run then removes the old managed copy
and moves the tool links to the new name.

## The skills

| Skill | Use |
|---|---|
| `ws-run` | Do a task on a real system with the blocks in the workspace. |
| `ws-write` | Turn a task done once into reusable blocks. |
| `ws-pinpoint` | After an unclear answer: an independent critic reads it, the agent proves the open causes within a time budget and restates it as Problem, Cause, Fix. |
| `ws-audit` | Check a session against `ws-audit/principles.md` with an independent reader of the transcript. |
| `ws-map` | A pane beside the chat: the goal, where the work stands, what needs your decision, the direction taken. |
| `ws-playground` | A pane beside the chat: the last answer as it reads with one of your skills. |

`ws-map` and `ws-playground` are Claude Code plugins: their folders hold `.claude-plugin/plugin.json` and no `SKILL.md`, which would take the command's name.
After a change, run `claude plugin test` and `claude plugin validate` on the folder.

`ws-pinpoint` and `ws-audit` run only when the user types them
(`disable-model-invocation: true`). Both read the session's transcript with
`scripts/session-dump.py` and start a subagent, so they work in Claude Code only.
