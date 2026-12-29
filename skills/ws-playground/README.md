# Playground

This is a Claude Code plugin. It draws a pane beside the chat. It does nothing in other tools.

It has no `SKILL.md` on purpose: Claude Code would give the name `/ws-playground` to the skill and refuse the plugin's command.

## What it does

It shows the last answer as it would read with one of your skills. The skills are the folders in `agent/skills/` of the workspace (`$WS_WORKSPACE`, else `~/Workspace`). Nothing is added to the chat and no session is saved.

- Pick a tile. The skill rewrites the answer, and the pane asks for the full window.
- The result and the scorecard show in the full window only. After `Esc`, pick the tile again to reopen it.
- `original` and the rewrite take turns in the same place. Two bars compare their length.
- `mute` takes a skill off the list. The choice is kept across sessions. No file of yours changes.
- A skill marked `text only here` uses tools in normal work. A run here has none, so it shows only what the skill would say.

A run uses the session's model and costs tokens. The results are cleared when you send the next message.

## Keys

The keys work while the pane has the keyboard.

| Key | What it does |
|---|---|
| `Tab` | switch between skills and buttons |
| `Enter` | pick |
| `o` | original or rewrite |
| `b` | back to the list |
| `Esc` | back to the chat |

The arrow keys do nothing in the side pane. In the full window Claude Code handles them itself.

## Commands

| Command | What it does |
|---|---|
| `/ws-playground` | open the pane |
| `/ws-playground off` | close it |

## Turn it on and off

```bash
ws skill install ws-playground --tool claude
ws skill uninstall ws-playground --tool claude
```

Sessions that are already open keep their state until they restart.
