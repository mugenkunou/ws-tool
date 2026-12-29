// Package skills holds the built-in skills: one folder per skill, each with a
// SKILL.md (or a plugin manifest) and its sibling files. They ship inside the ws binary; `ws skill`
// extracts them to $XDG_DATA_HOME/ws/skills and links tools to that copy.
package skills

import "embed"

// FS is this directory. The pattern takes every entry, so the build works
// before any skill folder exists; entries that are not a folder with a
// SKILL.md (this file, README.md) are skipped by internal/skill.
//
// "*" leaves out dotfiles inside the folders. A skill that is also a Claude
// Code plugin needs its manifest, so the second pattern adds that one file.
// "all:*" would also ship .gitignore and the types Claude Code generates in
// .claude-plugin/ of a checkout.
//
//go:embed * */.claude-plugin/plugin.json
var FS embed.FS
