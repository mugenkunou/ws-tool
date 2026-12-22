# Backlog

Suggestions from skill runs, including fixes to the rules of the built-in skills, and gaps found in ws. One terse bullet each. The user reviews them; accepted ones ship in a later ws release.


- Scratch clutter (2026-12-22): every agent run makes its own `$WS_SCRATCH/<task>.<yyyy-mm>/`, and `.ws-meta.json` does not say who made it. Have `ws scratch new` record the creator (agent or user), have workspace-run tag or nest agent folders, and add `ws scratch prune` for closed agent folders (never by atime).
