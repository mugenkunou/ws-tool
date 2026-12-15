package pass

import (
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const maxReaderFile = 1 << 20

// ReaderDirs are the workspace folders whose files may read pass entries.
var ReaderDirs = []string{"scripts", "configs"}

func isPathChar(c byte, trailing bool) bool {
	if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-' {
		return true
	}
	return !trailing && (c == '/' || c == '.')
}

// occurrences returns the byte offsets of old in line that stand alone as a path.
func occurrences(line, old string) []int {
	var at []int
	for i := 0; ; {
		k := strings.Index(line[i:], old)
		if k < 0 {
			return at
		}
		k += i
		end := k + len(old)
		okL := k == 0 || !isPathChar(line[k-1], false)
		okR := end == len(line) || !isPathChar(line[end], true)
		if okL && okR {
			at = append(at, k)
		}
		i = k + 1
	}
}

func readerFiles(workspace string) []string {
	var files []string
	for _, d := range ReaderDirs {
		root := filepath.Join(workspace, d)
		_ = filepath.WalkDir(root, func(p string, e fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if e.IsDir() {
				if e.Name() == ".git" {
					return filepath.SkipDir
				}
				return nil
			}
			if e.Type().IsRegular() {
				if info, err := e.Info(); err == nil && info.Size() <= maxReaderFile {
					files = append(files, p)
				}
			}
			return nil
		})
	}
	sort.Strings(files)
	return files
}

// FindReaders adds to every mv, to-me and convert row the workspace lines
// (`file:line`, relative to the workspace, no line text) that name its From path.
func FindReaders(rows []Row, workspace string) {
	for _, f := range readerFiles(workspace) {
		data, err := os.ReadFile(f)
		if err != nil || bytes.IndexByte(data, 0) >= 0 {
			continue
		}
		rel, _ := filepath.Rel(workspace, f)
		for ln, line := range strings.Split(string(data), "\n") {
			for i := range rows {
				if !hasReaders(rows[i].Action) || len(occurrences(line, rows[i].From)) == 0 {
					continue
				}
				rows[i].Readers = append(rows[i].Readers, fmt.Sprintf("%s:%d", rel, ln+1))
			}
		}
	}
}

func hasReaders(action string) bool {
	return action == ActMv || action == ActToMe || action == ActConvert
}

// ReaderEdit is one file that needs the same path change as the store.
type ReaderEdit struct {
	File string // absolute
	Sed  string // the sed command that makes the change
}

// FixReaders lists, and when write is true makes, the path replacements the
// done rows need in the workspace scripts. Paths are replaced as whole words
// in a single pass, so a new path is never rewritten again.
func FixReaders(done []Row, workspace string, write bool) ([]ReaderEdit, error) {
	repl := map[string]string{}
	for _, r := range done {
		if hasReaders(r.Action) && r.From != r.To {
			repl[r.From] = r.To
		}
	}
	if len(repl) == 0 {
		return nil, nil
	}
	olds := make([]string, 0, len(repl))
	for o := range repl {
		olds = append(olds, o)
	}
	sort.Slice(olds, func(i, j int) bool { return len(olds[i]) > len(olds[j]) })

	var edits []ReaderEdit
	for _, f := range readerFiles(workspace) {
		data, err := os.ReadFile(f)
		if err != nil || bytes.IndexByte(data, 0) >= 0 {
			continue
		}
		text := string(data)
		out, used := replacePaths(text, olds, repl)
		if len(used) == 0 {
			continue
		}
		var parts []string
		for _, o := range used {
			parts = append(parts, fmt.Sprintf("s|%s|%s|g", sedRegex(o), sedRepl(repl[o])))
		}
		edits = append(edits, ReaderEdit{File: f, Sed: fmt.Sprintf("sed -i '%s' %s", strings.Join(parts, ";"), shellQuote(f))})
		if write {
			info, err := os.Stat(f)
			if err != nil {
				return edits, err
			}
			if err := os.WriteFile(f, []byte(out), info.Mode().Perm()); err != nil {
				return edits, err
			}
		}
	}
	return edits, nil
}

func replacePaths(text string, olds []string, repl map[string]string) (string, []string) {
	usedSet := map[string]bool{}
	lines := strings.Split(text, "\n")
	for li, line := range lines {
		type hit struct {
			at  int
			old string
		}
		var hits []hit
		for _, o := range olds {
			for _, k := range occurrences(line, o) {
				hits = append(hits, hit{k, o})
			}
		}
		if len(hits) == 0 {
			continue
		}
		sort.Slice(hits, func(i, j int) bool {
			if hits[i].at != hits[j].at {
				return hits[i].at < hits[j].at
			}
			return len(hits[i].old) > len(hits[j].old)
		})
		var b strings.Builder
		pos := 0
		for _, h := range hits {
			if h.at < pos {
				continue
			}
			b.WriteString(line[pos:h.at])
			b.WriteString(repl[h.old])
			pos = h.at + len(h.old)
			usedSet[h.old] = true
		}
		b.WriteString(line[pos:])
		lines[li] = b.String()
	}
	var used []string
	for _, o := range olds {
		if usedSet[o] {
			used = append(used, o)
		}
	}
	return strings.Join(lines, "\n"), used
}

func sedRegex(s string) string {
	return strings.NewReplacer(`\`, `\\`, `|`, `\|`, `.`, `\.`, `[`, `\[`, `]`, `\]`, `*`, `\*`, `^`, `\^`, `$`, `\$`, `'`, `'\''`).Replace(s)
}

func sedRepl(s string) string {
	return strings.NewReplacer(`\`, `\\`, `|`, `\|`, `&`, `\&`, `'`, `'\''`).Replace(s)
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }
