# Mission map

This is a Claude Code plugin. It draws a pane beside the chat. It does nothing in other tools.

It has no `SKILL.md` on purpose: Claude Code would give the name `/ws-map` to the skill and refuse the plugin's command.

## What it shows

- **The bar**: LIVE while the agent works, STANDBY when it waits for the user. Its colour is the colour of the phase.
- **Goal**, with the four phases: plan, build, test, feedback. The work can return to a phase; `×2` counts the visits. The phase changes only the colours, never what the sections hold.
- **Now**, or **Result** when the agent stopped.
- **Your move**: decisions for the user, each with a suggested answer. Drawn only when there is one.
- **Progress**: at most three big pieces of the work.
- **Direction**: at most four standing decisions, taken and ruled out.
- **Usage**, at the foot: how full the context window is (live), and the plan limits that `/usage` shows, as bars that run through the phase colours and end red. The map reads the limits every 10 minutes while the pane is visible, with `claude -p /usage`, which asks no model.

The map is for viewing only. The user steers in the chat.

A small model (Haiku) reads the conversation and writes the brief: when the user sends a message, when the agent stops, and at most every 25 seconds in between. This uses tokens. It makes no calls while the pane is not visible. The map adds nothing to the agent's context.

## Commands

| Command | What it does |
|---|---|
| `/ws-map` | open the map |
| `/ws-map now` | bring it up to date now |
| `/ws-map demo` | play a made-up 30-second project |
| `/ws-map off` | close it; no more model calls |

The map stays closed until the user types `/ws-map` or a `ws-` skill runs (`ws-run`, `ws-write`, `ws-pinpoint`, `ws-audit`), typed or started by the agent. When the agent starts the skill, the terminal must have about 144 columns; in a narrower one, type `/ws-map`.

## Turn it on and off

```bash
ws skill install ws-map --tool claude
ws skill uninstall ws-map --tool claude
```

Sessions that are already open keep their state until they restart.
