# Session board

A Claude Code plugin: a panel beside the chat. `SKILL.md` says how to turn it on and use it.

## Your own rules for places

The board knows common tools: `kubectl`, `ssh`, `docker`, `git`, `s3://` and `gs://`
addresses. For your own scripts and storage hosts, add `~/.config/ws/session-board.json`.
The file is optional. The board only reads it, once per session.

```json
{
  "commands": [
    { "command": "bucket-[a-z]+\\.sh", "kind": "bucket", "arg": 2 }
  ],
  "bucketHosts": ["[a-z0-9-]+\\.objects\\.example\\.com"]
}
```

- `commands`: `command` is a pattern for the name of a script or program, without its folder.
  `arg` says which argument is the place; options that start with `-` are not counted.
  `kind` is `host`, `cluster`, `object`, `container`, `service`, `bucket` or `flag`.
  With the rule above, `bash scripts/bucket-list.sh shop photos` shows `bucket://photos`.
- `bucketHosts`: patterns for hosts whose first part is a bucket name.

A pattern is a JavaScript regular expression and must match the whole name. If the
file is wrong, the board says so once and works without it.

## Development

`claude plugin validate .` and `claude plugin test .` check it. Claude Code writes
`.claude-plugin/types/` for the type checker; git ignores it.
