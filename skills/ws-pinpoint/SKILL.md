---
name: ws-pinpoint
description: Redo the last answer until every problem has a proven cause and an exact fix, then restate it without noise. Run by the user only.
disable-model-invocation: true
---

# Pinpoint

The user ran this because your last answer did not give them what is wrong, why, and what to do. Do not defend or summarise that answer. An independent critic reads it first; you then finish the work and restate it. The whole run has a budget of **8 minutes** unless the user gives another.

Start by telling the user, in one line: "Pinpoint started. You can type at any time and I will read it between checks: `wrap up` gives you the answer with what is proven so far; `skip N` drops a check."

## 1. Record

```bash
D="${WS_TMP:-$HOME/tmp}/agent/ws-pinpoint.$(date +%Y-%m)/$(date +%d-%H%M%S)" && (umask 077; mkdir -p "$D") && echo "$D"
python3 "${CLAUDE_SKILL_DIR}/scripts/session-dump.py" --session "${CLAUDE_SESSION_ID}" --result-chars 2500 --out "$D/dump.txt"
```

This step is always allowed. Remove `$D` when you have sent the final answer.

## 2. Critic

Start **one** subagent and wait for it (Agent tool, `subagent_type: "general-purpose"`, `model: "sonnet"`; not a fork, not in the background). Send only:

> Read `${CLAUDE_SKILL_DIR}/critic-prompt.md` and follow it. The record is `<D>/dump.txt`: the user's request is the last user turn that asked for work, and the reply under review is the last long agent reply. Return only the JSON.

Do not write the critic's findings yourself.

## 3. Show the plan, then close the open causes

If the critic's verdict is `clear` and it lists no open causes, say "Nothing open: restating." and go to step 4 without running checks.

Otherwise always show the plan before the first check, even when there is only one check: at most 5 checks, cheapest first, one line each in this form:

`1. <what you will run or read> - settles <which open cause> (~<seconds>)`

Then run them.

**A limit the user set still holds.** If the user said earlier not to run, change or touch something, keep to it. Plan only the checks the limit allows, and put each blocked check under "Not proven" with its exact command.

**Keep the user informed.**
- One check is one command, and one command per message while you check. Do not send checks as parallel tool calls: text cannot appear between parallel calls, so the user sees nothing.
- Before each check write `Check 2/4: <what>`.
- After every check, the last one included, write the result before anything else: `-> <result>, so <what it means>`.
- A check you add after the plan gets a number and the same two lines.
- No command may run silently for more than 60 seconds. If a check needs a wait, say how long and why first, run it in the background, and keep going with the next check.
- When the budget is used up, stop and restate with what is proven. Put the rest under "Not proven".
- Read anything the user typed between checks and follow it.

**How to check.**
- Test; do not reason toward a cause. One hypothesis at a time, and say which outcome would refute it before you run the check.
- Prefer evidence that already exists: logs, timestamps, configuration, code. Read those before sending any request of your own.
- Two failed attempts on one line of attack: switch to a different kind of check (working versus failing, timing, the code path of the exact error text).
- Stay inside what the user asked. No new side questions. Do not ask the user to choose between read-only steps. Do them.

**Notes this session saved.** If the record shows the session wrote lessons into notes (a runbook, `WISDOM.md`, a script header, a memory file), read those lines again with `grep -n` once the checks are done. A saved line that a check contradicted, or that states an unproven cause as a fact, goes into the answer under "Notes to correct". Do not edit the notes.

**Do no harm while checking.** Change nothing on any system: read-only commands and scratch copies only. A probe can itself cause damage on something shared, so:
- Never send requests in a loop or a burst to a service other things depend on (a registry, an API, a login or token endpoint, a database). At most 5 requests to one service per check, spaced at least 2 seconds apart, and at most 20 in the whole run.
- Never use a running component's own credentials or quota for more than that. Its allowance is shared with the component.
- If a probe is refused or rate-limited, stop probing that service at once, say so, and check from logs whether anything else was affected.
- Do not reproduce a failure by causing it on purpose when the logs already show when and how it happens.

## 4. Restate

Write the answer again in this shape and nothing else.

**Answer.** One line for each thing the user asked.

Then one block for each problem, the one that explains the user's question first:

- **Problem:** one sentence.
- **Cause:** one or two sentences, then the evidence in a code block: the command you ran and the output line that shows it, copied, not described. Copy the command in full, with real paths: no `...` and no placeholders. Prefer a command from this run; if the evidence is from earlier in the session, say "earlier" after it. Show output lines as printed; cut lines, do not reword or join them.
- **Fix:** the exact change: the file, the line as it is now (quoted), and the line as it should be; or the command. Say "needs your yes" if it changes something.

Name a line by quoting it. Give a line number only if `grep -n` printed it in this run. Before you send the answer, run `grep -n` for every line your fixes quote and correct what does not match.

**Notes to correct** (only if any): the file and line, the line as saved, the line as it should read. Needs the user's yes.

**Not proven** (only if something is): what is still unknown, what was ruled out (one line each), the next check and what blocks it.

No other headings or sections than these: what was ruled out goes inside "Not proven". Leave out: counts and dates that support no claim above, findings about other things, how you worked, what you saved, and offers ("I can ..."). End with at most one question, and only when a fix needs the user's yes because it changes something.
