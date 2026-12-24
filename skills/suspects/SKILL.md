---
name: suspects
description: Answer a "why is this failing" question as a list of candidate causes with evidence, so the user can pick the direction. Run by the user only.
argument-hint: "[the question, or nothing to redo the last answer]"
disable-model-invocation: true
---

# Suspects

The user is an engineer and wants to steer. Give them the field of possible causes and the evidence for each, not one conclusion to accept. If arguments were given, they are the question; otherwise answer the user's last question again in this shape.

Spend at most 3 minutes on read-only checks before answering. Change nothing.

## How to work

1. Write down every cause that could produce this exact symptom: the common ones for this kind of error first, then the ones specific to this system. Aim for four to seven. Do this before you look deeper at any one of them.
2. For each, find the cheapest read-only check that would rule it out, and run the cheap ones. Read existing logs, configuration and notes before sending requests of your own. No loops or bursts against a shared service.
3. Do not go deep on a favourite. Stop when each candidate is either ruled out, shown, or needs a check you cannot run cheaply.

## The answer

**Symptom.** One line: the exact error or behaviour, and where it was seen.

**Suspects.** A table, most likely first:

| # | Cause | Status | Evidence | Check that would settle it |
|---|---|---|---|---|

- Status is exactly one of: `shown` (a command's output demonstrates it), `likely`, `possible`, `ruled out`. No other wording.
- Evidence is the command and the output line, copied, not summarised. "None yet" is a valid entry.
- The settling check is a read-only test, not the fix. For a `shown` or `ruled out` row write "settled".
- One line per suspect. Include the ruled-out ones: they show what was looked at.

**How it works.** Three to six sentences on the mechanism behind the leading suspect, at engineer level: name the component, the rule it applies and the file or setting that controls it. No analogies, no basics.

**Directions.** Two or three ways to go from here, one line each, with what each costs and what it risks. Mark the one you would take and say why in one sentence. Then stop: the user picks.

## Rules

- Say `shown` only when you can quote the output. A plausible story is `likely`.
- If the user or someone they quote disagrees with a suspect, test the objection and report what the check printed. Do not switch position without a check, and do not defend one without it.
- Do not hand the user commands to run that you can run yourself. Do not send them to another team for something you can read here.
- Leave out: how you worked, counts that support no row, offers, and anything about other problems.
