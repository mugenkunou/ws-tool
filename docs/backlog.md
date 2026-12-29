# Backlog

Suggestions from skill runs, including fixes to the rules of the built-in skills, and gaps found in ws. One terse bullet each. The user reviews them; accepted ones ship in a later ws release.

- Agent temp (2026-12-22): nothing cleans `$WS_TMP/agent/<task>.<yyyy-mm>/`. Prune folders whose newest file is older than about 30 days (never by atime).
- Skill tests (2026-12-24): nothing runs a skill end to end. Add `evals/`: sandbox cases with a hidden check, and a runner that drives `claude -p` (`/skill`, then `check.sh`). Test against recorded output of a system, not a live one.
- Skills for one tool (2026-12-24): `ws-map` and `ws-playground` are Claude Code plugins and `ws-pinpoint` and `ws-audit` need Claude Code's transcript, but `ws skill install` offers them for every tool. Let a built-in name the tools it works in, and leave it out of the others.
- `TestRefreshExtractsReadOnlyAndUpdates` (2026-12-24): fails under `umask 0007` (extracted file is 0440, the test wants 0444). Chmod after writing, or set the umask in the test.
