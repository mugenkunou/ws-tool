package pass

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// The agent-safe entry convention (HANDBOOK.md, `ws pass`). Everything here
// shells out to pass(1); it never reads a .gpg file or touches a GPG key.

const (
	// ManagedRoot is the agent-managed tree.
	ManagedRoot = "svc"
	// HumanRoot is the human-only folder: get, put, find and audit never read,
	// list, write or report it.
	HumanRoot = "me"
	// ToolOwnedRoot is owned by docker-credential-helpers: get refuses it and
	// audit ignores it.
	ToolOwnedRoot = "docker-credential-helpers"
	// CredentialRoot holds the git credentials `ws credential` serves. It is
	// a legacy-looking folder that audit does not call unmanaged.
	CredentialRoot = "git"
)

var (
	segmentRe = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?$`)
	metaKeyRe = regexp.MustCompile(`^[a-z0-9_-]+$`)
	counterRe = regexp.MustCompile(`-[0-9]+$`)
	ipDotRe   = regexp.MustCompile(`(?:^|[^0-9])((?:[0-9]{1,3}\.){3}[0-9]{1,3})(?:$|[^0-9])`)
	ipDashRe  = regexp.MustCompile(`(?:^|[^0-9])((?:[0-9]{1,3}-){3}[0-9]{1,3})(?:$|[^0-9])`)
	ansiRe    = regexp.MustCompile(`\x1b\[[0-9;]*[A-Za-z]`)
	upperKVRe = regexp.MustCompile(`^[A-Z][A-Z0-9_]*=`)
	legacyRe  = regexp.MustCompile(`^([A-Za-z_][A-Za-z0-9_]*)=`)
)

// Problem is one convention violation of an entry name.
type Problem struct {
	Code    string // bad-name, ip-in-name or counter-suffix
	Message string
}

// ErrPassMissing is returned when the pass binary is not installed.
var ErrPassMissing = errors.New("pass not found. Install the package pass (sudo apt install pass).")

// runPass runs `pass args…` with stdin and returns stdout. The error carries
// pass's stderr (an error message, never an entry's text).
func runPass(stdin string, args ...string) ([]byte, error) {
	bin, err := exec.LookPath("pass")
	if err != nil {
		return nil, ErrPassMissing
	}
	cmd := exec.Command(bin, args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("pass %s: %s", args[0], msg)
	}
	return out.Bytes(), nil
}

// ── paths ──────────────────────────────────────────────────────────

// CleanPath normalises a user-typed entry path: slashes trimmed, and refused
// when it is empty, has an empty or dot segment, or would look like a pass option.
func CleanPath(p string) (string, error) {
	p = strings.Trim(strings.TrimSpace(p), "/")
	if p == "" {
		return "", errors.New("an entry path is required")
	}
	if strings.HasPrefix(p, "-") {
		return "", fmt.Errorf("%q is not an entry path", p)
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%q is not a valid entry path", p)
		}
	}
	return p, nil
}

// TopFolder is the first segment of an entry path.
func TopFolder(p string) string {
	top, _, _ := strings.Cut(p, "/")
	return top
}

// IsHuman reports whether p is in the human-only folder.
func IsHuman(p string) bool { return TopFolder(p) == HumanRoot }

// IsToolOwned reports whether p is in the docker-credential-helpers folder.
func IsToolOwned(p string) bool { return TopFolder(p) == ToolOwnedRoot }

// IsManaged reports whether p is in the agent-managed tree.
func IsManaged(p string) bool { return TopFolder(p) == ManagedRoot }

// RefuseReadPath returns the refusal for a path get may not read, or nil.
func RefuseReadPath(p string) error {
	switch {
	case IsHuman(p):
		return errors.New("me/ is the human-only folder: ws pass never reads, lists or writes it")
	case IsToolOwned(p):
		return errors.New("docker-credential-helpers/ is owned by the credential helper: ws pass does not read it")
	}
	return nil
}

// Hidden reports whether p is a path ws pass keeps out of get, find and audit
// reports.
func Hidden(p string) bool { return IsHuman(p) || IsToolOwned(p) }

// NameProblems lints an entry path under svc/ against the naming convention.
func NameProblems(p string) []Problem {
	var out []Problem
	segs := strings.Split(p, "/")
	bad := func(msg string) { out = append(out, Problem{"bad-name", msg}) }
	if len(segs) != 3 || segs[0] != ManagedRoot {
		bad("expected svc/<system>-<instance>/<name>")
	}
	for i, seg := range segs {
		if i == 0 && seg == ManagedRoot {
			continue
		}
		if strings.HasSuffix(seg, ".gpg") {
			bad(fmt.Sprintf("%q ends in .gpg", seg))
		} else if !segmentRe.MatchString(seg) {
			bad(fmt.Sprintf("%q must be lowercase letters, digits and '-', without a leading or trailing '-'", seg))
		}
	}
	rest := segs
	if len(segs) > 0 && segs[0] == ManagedRoot {
		rest = segs[1:]
	}
	for _, seg := range rest {
		if hasIPv4(seg) {
			out = append(out, Problem{"ip-in-name", fmt.Sprintf("%q embeds an IP address: name the system, not its address", seg)})
			break
		}
	}
	if u := osUserName(); u != "" {
		for _, seg := range rest {
			if strings.Contains(strings.ToLower(seg), u) {
				out = append(out, Problem{"bad-name", fmt.Sprintf("%q embeds the OS user name", seg)})
				break
			}
		}
	}
	if len(segs) == 3 && counterRe.MatchString(segs[2]) {
		out = append(out, Problem{"counter-suffix", fmt.Sprintf("%q ends in a counter: use one entry per purpose", segs[2])})
	}
	return out
}

func hasIPv4(s string) bool {
	for _, re := range []*regexp.Regexp{ipDotRe, ipDashRe} {
		for _, m := range re.FindAllStringSubmatch(s, -1) {
			ok := true
			for _, oct := range strings.FieldsFunc(m[1], func(r rune) bool { return r == '.' || r == '-' }) {
				if n, _ := strconv.Atoi(oct); n > 255 {
					ok = false
				}
			}
			if ok {
				return true
			}
		}
	}
	return false
}

// osUserName is the lower-cased login of the OS user, "" when shorter than 3
// characters (too short to match by substring) or unknown.
func osUserName() string {
	name := os.Getenv("USER")
	if name == "" {
		if u, err := user.Current(); err == nil {
			name = u.Username
		}
	}
	name = strings.ToLower(name)
	if len(name) < 3 {
		return ""
	}
	return name
}

// Normalize is the name a duplicate check compares: lower case, trailing
// counters (-1, -2…) stripped.
func Normalize(name string) string {
	name = strings.ToLower(name)
	for counterRe.MatchString(name) {
		name = counterRe.ReplaceAllString(name, "")
	}
	return name
}

// ── listing ────────────────────────────────────────────────────────

// ListEntries is every entry path of the store, from `pass ls` (names only,
// nothing decrypted), sorted.
func ListEntries() ([]string, error) {
	out, err := runPass("", "ls")
	if err != nil {
		return nil, err
	}
	return ParseTree(string(out)), nil
}

// ParseTree turns the tree `pass ls` prints into entry paths. A node with no
// children is an entry.
func ParseTree(tree string) []string {
	type node struct {
		name  string
		depth int
	}
	var nodes []node
	for i, line := range strings.Split(ansiRe.ReplaceAllString(tree, ""), "\n") {
		if i == 0 {
			continue // "Password Store"
		}
		runes := []rune(line)
		idx := -1
		for j, r := range runes {
			if r == '├' || r == '└' {
				idx = j
				break
			}
		}
		if idx < 0 || idx+4 > len(runes) {
			continue
		}
		name := strings.TrimSpace(string(runes[idx+4:]))
		if k := strings.Index(name, " -> "); k >= 0 {
			name = name[:k]
		}
		if name != "" {
			nodes = append(nodes, node{name, idx / 4})
		}
	}
	var entries, stack []string
	for i, n := range nodes {
		stack = append(stack[:n.depth:n.depth], n.name)
		if i+1 == len(nodes) || nodes[i+1].depth <= n.depth {
			entries = append(entries, strings.Join(stack, "/"))
		}
	}
	sort.Strings(entries)
	return entries
}

// Find returns the entries whose path contains every word, case-insensitively,
// leaving out me/ and docker-credential-helpers/.
func Find(entries, words []string) []string {
	var out []string
	for _, e := range entries {
		if Hidden(e) {
			continue
		}
		low := strings.ToLower(e)
		match := true
		for _, w := range words {
			if !strings.Contains(low, strings.ToLower(w)) {
				match = false
				break
			}
		}
		if match {
			out = append(out, e)
		}
	}
	return out
}

// ── content ────────────────────────────────────────────────────────

// MetaLine is one `key: value` metadata line.
type MetaLine struct{ Key, Value string }

// Entry is a decrypted entry, parsed.
type Entry struct {
	Secret string     // line 1 (convention entries)
	Meta   []MetaLine // metadata lines, in order
	Legacy bool       // multi-value form: KEY=value lines, no separate secret
	Mixed  bool       // mixes the two forms (a secret or key: lines beside KEY=value lines)
	Fields []MetaLine // KEY=value pairs of a multi-value entry
}

// ParseEntry splits entry text. A text whose first line is KEY=value (an
// upper-case key, or password/token/secret/key/api_key) is a legacy entry.
func ParseEntry(text string) Entry {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	first := lines[0]
	if m := legacyRe.FindStringSubmatch(first); m != nil && legacyKey(m[1]) {
		e := Entry{Legacy: true}
		for _, l := range lines {
			if k, v, ok := strings.Cut(l, "="); ok && legacyRe.MatchString(l) {
				e.Fields = append(e.Fields, MetaLine{k, v})
			} else if strings.TrimSpace(l) != "" {
				e.Mixed = true
			}
		}
		return e
	}
	e := Entry{Secret: first}
	for _, l := range lines[1:] {
		if l == "" {
			continue
		}
		if upperKVRe.MatchString(l) {
			e.Mixed = true
			continue
		}
		k, v, ok := strings.Cut(l, ":")
		if !ok || !metaKeyRe.MatchString(k) {
			continue
		}
		e.Meta = append(e.Meta, MetaLine{k, strings.TrimSpace(v)})
	}
	return e
}

func legacyKey(k string) bool {
	if k == strings.ToUpper(k) {
		return true
	}
	switch strings.ToLower(k) {
	case "password", "token", "secret", "key", "api_key":
		return true
	}
	return false
}

// ErrLegacy is the error for a multi-value entry read without a field.
var ErrLegacy = errors.New("multi-value entry: use --field KEY")

// Field is the value of a key: the metadata key (case-insensitive) of a
// convention entry, or the exact KEY of a multi-value entry.
func (e Entry) Field(key string) (string, bool) {
	for _, m := range e.Meta {
		if strings.EqualFold(m.Key, key) {
			return m.Value, true
		}
	}
	for _, m := range e.Fields {
		if m.Key == key {
			return m.Value, true
		}
	}
	return "", false
}

// Keys lists the key names of a multi-value entry (never the values).
func (e Entry) Keys() []string {
	var ks []string
	for _, m := range e.Fields {
		ks = append(ks, m.Key)
	}
	return ks
}

// Primary is what a plain `get` prints: line 1. A multi-value entry has no
// separate secret: it is guessed never, except that a single KEY=value line
// is printed (compatibility).
func (e Entry) Primary() (string, error) {
	if !e.Legacy {
		return e.Secret, nil
	}
	if len(e.Fields) == 1 {
		return e.Fields[0].Value, nil
	}
	return "", ErrLegacy
}

// Show decrypts an entry through `pass show` and parses it.
func Show(path string) (Entry, error) {
	out, err := runPass("", "show", path)
	if err != nil {
		return Entry{}, err
	}
	return ParseEntry(string(out)), nil
}

// ── put ────────────────────────────────────────────────────────────

// ParseMeta turns --meta key=value arguments into metadata lines.
func ParseMeta(args []string) ([]MetaLine, error) {
	var out []MetaLine
	seen := map[string]bool{}
	for _, a := range args {
		k, v, ok := strings.Cut(a, "=")
		v = strings.TrimSpace(v)
		switch {
		case !ok || v == "":
			return nil, fmt.Errorf("--meta %q: expected key=value", a)
		case !metaKeyRe.MatchString(k):
			return nil, fmt.Errorf("--meta key %q must be lowercase letters, digits, '_' and '-'", k)
		case strings.ContainsAny(v, "\r\n"):
			return nil, fmt.Errorf("--meta %s: the value must be one line", k)
		case seen[k]:
			return nil, fmt.Errorf("--meta %s given twice", k)
		}
		seen[k] = true
		out = append(out, MetaLine{k, v})
	}
	return out, nil
}

// FormatEntry is the text put stores: secret, blank line, metadata.
func FormatEntry(secret string, meta []MetaLine) string {
	var b strings.Builder
	b.WriteString(secret + "\n")
	if len(meta) > 0 {
		b.WriteString("\n")
		for _, m := range meta {
			b.WriteString(m.Key + ": " + m.Value + "\n")
		}
	}
	return b.String()
}

// NearDuplicate returns an existing entry that path would duplicate: another
// entry in the same svc/<system>-<instance>/ whose name normalises equal, or
// the same <system>-<instance>/<name> under a legacy flat path. "" if none.
func NearDuplicate(path string, entries []string) string {
	segs := strings.Split(path, "/")
	if len(segs) != 3 {
		return ""
	}
	inst, name := segs[1], Normalize(segs[2])
	for _, e := range entries {
		if e == path || Hidden(e) {
			continue
		}
		es := strings.Split(e, "/")
		if IsManaged(e) {
			if len(es) == 3 && es[1] == inst && Normalize(es[2]) == name {
				return e
			}
			continue
		}
		if n := len(es); n >= 2 && strings.ToLower(es[n-2]) == inst && Normalize(es[n-1]) == name {
			return e
		}
	}
	return ""
}

// Insert writes text to path through `pass insert -m -f`. The text goes in on
// stdin only.
func Insert(path, text string) error {
	_, err := runPass(text, "insert", "-m", "-f", path)
	return err
}

// Contains reports whether entries lists path.
func Contains(entries []string, path string) bool {
	for _, e := range entries {
		if e == path {
			return true
		}
	}
	return false
}
