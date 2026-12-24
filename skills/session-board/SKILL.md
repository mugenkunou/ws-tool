---
name: session-board
description: Explain the session board, the panel beside the chat that shows what the agent does now, where it works, what it checked and what it changed. Run by the user only.
disable-model-invocation: true
---

# Session board

This is a Claude Code plugin. It draws a panel beside the chat. It does not work in other tools.

If the user typed this skill, answer their question from this page. With no question, explain the board in at most ten lines. Do not run the commands below unless the user asks.

## What it shows

- **Now**: what the agent does at this moment, and for how long.
- **Attention**: signs of trouble, such as a check that failed, files changed since the last check, or many requests in a loop.
- **Where, Checks, Changed**: the place of work, the state of the checks, the number of changes.
- **Sections**: You said, Standing on, Rules, Decisions, Checks, Changed. A section with nothing in it is not drawn.

A small model (Haiku) reads your prompts and the agent's answers to fill You said and Decisions. This uses a few tokens each turn. `/board off` stops it. The board adds nothing to the agent's context, unless you press one of its two buttons.

## Keys

| Key | What it does |
|---|---|
| `ctrl+x tab` | go to the board, and back to the prompt |
| `s` | ask the agent for its status; it goes on after that |
| `w` | ask the agent to wrap up with what is proven so far |
| `1` to `6` | open or close a section |

`s`, `w` and the numbers work only while you are on the board.

## Commands

| Command | What it does |
|---|---|
| `/board` | open the board, or close it when it is open |
| `/board close` | close the board |
| `/board on`, `/board off` | switch the small model on or off |
| `/board clear` | empty the board |
| `/board help` | list the keys and signs |

The board opens by itself when the terminal has 144 columns or more. In a narrower one, type `/board`. If you close it, it stays closed in that session until you type `/board`.

## Your own rules

`~/.config/ws/session-board.json` is optional. It tells the board which of your scripts and hosts name a place, such as a storage bucket. `README.md` in this folder has the format and an example.

## Turn it on and off

One session:

```bash
claude --plugin-dir "$(ws skill show session-board --path)"
```

Every session:

```bash
ws skill install session-board --tool claude
```

Off again:

```bash
ws skill uninstall session-board --tool claude
```

Sessions that are already open keep their state until you restart them.
