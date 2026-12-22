# Backlog

Suggestions from skill runs, including fixes to the rules of the built-in skills, and gaps found in ws. One terse bullet each. The user reviews them; accepted ones ship in a later ws release.

- Agent temp (2026-12-22): nothing cleans `$WS_TMP/agent/<task>.<yyyy-mm>/`. Prune folders whose newest file is older than about 30 days (never by atime).
