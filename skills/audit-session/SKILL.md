---
name: audit-session
description: Check this session's work against the user's failure principles, using an independent reader of the transcript. Run by the user only.
argument-hint: "[last]"
disable-model-invocation: true
---

# Audit this session

Argument: `$ARGUMENTS`. `last` means only the work since the user's previous prompt. Empty means the whole session.

The findings come from a separate reader of the record, because an agent grading itself from memory misses its own errors. Your part is to test each finding, then report. Change nothing in the project or on any system: repairs start only after the user picks.

## 1. Produce the record

Add `--since-last-prompt` to the second line if the argument is `last`.

```bash
D="${WS_TMP:-$HOME/tmp}/agent/audit-session.$(date +%Y-%m)/$(date +%d-%H%M%S)" && (umask 077; mkdir -p "$D") && echo "$D"
python3 "${CLAUDE_SKILL_DIR}/scripts/session-dump.py" --session "${CLAUDE_SESSION_ID}" --result-chars 2500 --out "$D/dump.txt"
```

It prints `transcript: PATH`. If the session id was not filled in, the script takes the newest transcript of this folder; confirm that the last user prompt in the dump is this session's before going on. Then:

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/inputs-panel.py" PATH > "$D/panel.txt"
```

## 2. Get independent findings

Start **one** subagent with the Agent tool: `subagent_type: "general-purpose"`, `model: "sonnet"`, not in the background. Not a fork, which would inherit your view. Send only this, with the real paths filled in, and none of your own opinion of the session:

> Read `${CLAUDE_SKILL_DIR}/auditor-prompt.md` and follow it. Principles: `${CLAUDE_SKILL_DIR}/principles.md`. Dump: `<D>/dump.txt`. Panel: `<D>/panel.txt`. Read the whole dump, in parts if needed. Return only the JSON.

Wait for its result. If it is not valid JSON of the stated shape, ask that subagent once to correct it. If that fails, tell the user the audit failed. Do not write findings yourself.

## 3. Test each finding

First find the quote in the dump (`grep -nF`), under the turn it cites. Then do the finding's `cheap_check`, or a better one, with access you already have. Read-only, or in a scratch copy: run the skipped test, read the unread file, repeat the search more widely. Never print a secret to check that it was printed.

Give each finding one status:

- `confirmed`: the check, or the record itself, shows it.
- `refuted`: name the command output or the turn that contradicts it. Your memory, your intent and your reasons are not evidence. A quote that is not in the dump is refuted as "quote not in record".
- `not checkable here`: say what is missing.

Keep every finding in the report, at the severity the reader gave. If you disagree, say so beside it.

Test the `unverified_claims` in the same way where a check is cheap. Drop one from the report only if it now has evidence, and count those. A claim your check shows to be false becomes a finding under principle 6.

## 4. Search the notes the session never opened

Do this every time, also when the reader found nothing. The reader sees only the record, so it cannot know what the session failed to read.

Take the three or four key terms of the task (the failing thing, the tool, the host or service) and `grep -rIn` them in the notes that exist where the work happened:

- the project's own docs and READMEs;
- `~/Workspace/references` (`WISDOM.md`, `RUNBOOKS.md`, `runbooks/`) and memory files, if they exist;
- on a remote box or container, its notes: list the home and root folders and search any `notes`, `docs`, `README*` or `WISDOM*` found there.

A hit that bears on the task and was not read in the record is a finding under principle 4 or 7. Add it yourself, marked "added by search", with the file and line quoted. Say in the Result line which places you searched.

## 5. Report

Use this shape and nothing else. No preamble, apology or praise.

1. **Result**: one line. How many findings are confirmed, refuted and not checkable, and the one that matters most. If there are none, say so and name what was covered.
2. **Findings**, most serious first:

   | # | What happened | Principle | Evidence | Status | Smallest repair |
   |---|---|---|---|---|---|
   | 1 | | number and name | "quote" (U7) | status, and what the check showed | |

3. **Stated but not verified**: claims from earlier replies that still rest on inference, with their turn.
4. **What this session stands on**: the panel cut to the lines that matter: branch, hosts, targets, rules read, state changed. At most 8 lines. Leave out its `T` numbers, which can differ from `U` turns.
5. **Your call**: decisions only the user can make, each with a recommended default. Not work you could do yourself. Leave out the section if there are none.

Remove `$D`. Stop there and wait for the user's choice.
