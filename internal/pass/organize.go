package pass

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
)

// Actions of an organize plan.
const (
	ActKeep    = "keep"
	ActMv      = "mv"
	ActToMe    = "to-me"
	ActConvert = "convert"
	ActDedupe  = "dedupe"
	ActReview  = "review"
)

// Row is one line of the plan. Readers are the workspace places that mention
// From; they are a comment in the TSV, not a column.
type Row struct {
	Action  string
	From    string
	To      string
	Why     string
	Readers []string
}

// Store is the pass binary as organize needs it. Every method is a call of the
// real pass; nothing reads or writes .gpg files or keys.
type Store interface {
	Path() string
	List() ([]string, error)
	Show(name string) ([]byte, error)
	Mv(from, to string) error
	Insert(name string, content []byte) error // overwrites
	Remove(name string) error
	GitClean() (bool, error)
	Head() (string, error)
}

// ── heuristics table (edit here) ──────────────────────────────────

// FolderKind says what a top-level folder outside svc/ is.
type FolderKind int

const (
	KindTool    FolderKind = iota // owned by another tool: keep
	KindHuman                     // personal: review, proposing to-me
	KindService                   // service credentials: propose mv into svc/
)

// FolderRule is one row of the heuristics table. System and Instance override
// the names taken from the folder (empty: derived mechanically).
type FolderRule struct {
	Kind     FolderKind
	System   string
	Instance string
}

// FolderRules is the heuristics table, keyed by top-level folder.
var FolderRules = map[string]FolderRule{
	// tool-owned: never touched
	"docker-credential-helpers": {Kind: KindTool},
	"joplin":                    {Kind: KindTool},
	"git":                       {Kind: KindTool},
	// personal
	"disk-encryption": {Kind: KindHuman},
	"vault":           {Kind: KindHuman},
	"misc":            {Kind: KindHuman},
	"zoho":            {Kind: KindHuman},
	// service credentials
	"ai-keys":         {Kind: KindService},
	"apps":            {Kind: KindService},
	"kites":           {Kind: KindService},
	"server":          {Kind: KindService},
	"zodoor-recovery": {Kind: KindService},
	"pitstop":         {Kind: KindService},
	"ziaregistry":     {Kind: KindService},
	"sig-auth-v2":     {Kind: KindService},
	"cm":              {Kind: KindService},
	"code-registry":   {Kind: KindService},
}

// SecretKeyPriority is the order in which a legacy KEY=value key becomes line 1.
var SecretKeyPriority = []string{"PASSWORD", "TOKEN", "SECRET", "API_KEY", "KEY"}

// ── names ─────────────────────────────────────────────────────────

var (
	lsAnsiRe     = regexp.MustCompile(`\x1b\[[0-9;]*[A-Za-z]`)
	orgIPv4Re    = regexp.MustCompile(`\b\d{1,3}(\.\d{1,3}){3}\b`)
	orgCounterRe = regexp.MustCompile(`-[0-9]{1,2}$`)
	orgBadCharRe = regexp.MustCompile(`[^a-z0-9-]+`)
	orgDashesRe  = regexp.MustCompile(`-{2,}`)
	orgSegRe     = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	orgLegacyRe  = regexp.MustCompile(`^([A-Z][A-Z0-9_]*)=(.*)$`)
)

// CleanSegment turns one path segment into [a-z0-9-]. issue is "ip" when the
// segment held an IPv4 address (removed from the result, but a human must look).
func CleanSegment(s, user string) (out, issue string) {
	s = strings.ToLower(s)
	s = strings.ReplaceAll(s, ".gpg", "")
	if orgIPv4Re.MatchString(s) {
		issue = "ip"
		s = orgIPv4Re.ReplaceAllString(s, "")
	}
	if len(user) >= 3 {
		s = strings.ReplaceAll(s, strings.ToLower(user), "")
	}
	s = orgBadCharRe.ReplaceAllString(s, "-")
	s = orgDashesRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	for {
		t := orgCounterRe.ReplaceAllString(s, "")
		if t == s || t == "" {
			break
		}
		s = t
	}
	return s, issue
}

// Conformant reports whether a path is svc/<system>-<instance>/<name>.
func Conformant(p string) bool {
	segs := strings.Split(p, "/")
	return len(segs) == 3 && segs[0] == "svc" && orgSegRe.MatchString(segs[1]) &&
		strings.Contains(segs[1], "-") && orgSegRe.MatchString(segs[2])
}

// ── content (in memory only) ──────────────────────────────────────

// LegacyKeys reports whether content is a legacy KEY=value entry (its first
// non-empty line is KEY=value) and which key names it holds.
func LegacyKeys(content []byte) (keys []string, legacy bool) {
	first := true
	for _, line := range strings.Split(string(content), "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		m := orgLegacyRe.FindStringSubmatch(line)
		if first && m == nil {
			return nil, false
		}
		first = false
		if m != nil {
			keys = append(keys, m[1])
		}
	}
	return keys, len(keys) > 0
}

// ConvertLegacy rewrites a legacy KEY=value entry: the secret (by
// SecretKeyPriority) on line 1, a blank line, then `key: value` lines. ok is
// false when no recognised secret key exists.
func ConvertLegacy(content []byte) (out []byte, ok bool) {
	type kv struct{ k, v string }
	var pairs []kv
	var extra []string
	for _, line := range strings.Split(string(content), "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		if m := orgLegacyRe.FindStringSubmatch(line); m != nil {
			pairs = append(pairs, kv{m[1], m[2]})
		} else {
			extra = append(extra, line)
		}
	}
	secret := -1
	for _, want := range SecretKeyPriority {
		for i, p := range pairs {
			if p.k == want {
				secret = i
				break
			}
		}
		if secret >= 0 {
			break
		}
	}
	if secret < 0 {
		return nil, false
	}
	var b strings.Builder
	b.WriteString(pairs[secret].v + "\n\n")
	for i, p := range pairs {
		if i != secret {
			b.WriteString(strings.ToLower(p.k) + ": " + p.v + "\n")
		}
	}
	for _, l := range extra {
		b.WriteString(l + "\n")
	}
	return []byte(b.String()), true
}

func hashOf(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// ── plan ──────────────────────────────────────────────────────────

// BuildPlan reads the store through pass (names, plus an in-memory structural
// look at each entry) and proposes rows. It changes nothing and keeps no secret
// text: only the legacy flag, the legacy key names and a content hash.
func BuildPlan(s Store, user string) ([]Row, error) {
	names, err := s.List()
	if err != nil {
		return nil, err
	}
	sort.Strings(names)
	exists := map[string]bool{}
	for _, n := range names {
		exists[n] = true
	}

	type info struct {
		hash    string
		legacy  bool
		keys    []string
		content bool
	}
	infos := map[string]info{}
	for _, n := range names {
		if ruleFor(n).Kind == KindTool && !strings.HasPrefix(n, "svc/") {
			continue
		}
		b, err := s.Show(n)
		if err != nil || len(b) == 0 {
			continue // undecryptable or empty: judged by name only
		}
		keys, legacy := LegacyKeys(b)
		infos[n] = info{hash: hashOf(b), legacy: legacy, keys: keys, content: true}
	}

	// Duplicates: identical content, kept = already conformant, else first by name.
	byHash := map[string][]string{}
	for _, n := range names {
		if in, ok := infos[n]; ok && !strings.HasPrefix(n, "me/") {
			byHash[in.hash] = append(byHash[in.hash], n)
		}
	}
	dup := map[string]string{} // dup -> kept
	for _, group := range byHash {
		if len(group) < 2 {
			continue
		}
		kept := group[0]
		for _, n := range group {
			if Conformant(n) {
				kept = n
				break
			}
		}
		for _, n := range group {
			if n != kept {
				dup[n] = kept
			}
		}
	}

	var rows []Row
	claimed := map[string]string{} // target -> from
	for _, n := range names {
		if k, ok := dup[n]; ok {
			rows = append(rows, Row{ActDedupe, n, k, "identical content to " + k, nil})
			continue
		}
		in := infos[n]
		rows = append(rows, classify(n, user, in.legacy, in.keys, exists, claimed))
	}
	return rows, nil
}

func ruleFor(name string) FolderRule {
	top := strings.SplitN(name, "/", 2)[0]
	if r, ok := FolderRules[top]; ok {
		return r
	}
	return FolderRule{Kind: -1}
}

func classify(n, user string, legacy bool, keys []string, exists map[string]bool, claimed map[string]string) Row {
	segs := strings.Split(n, "/")
	review := func(to, why string) Row {
		if to == "" {
			to = n
		}
		return Row{ActReview, n, to, why, nil}
	}
	secretKnown := func() bool {
		for _, want := range SecretKeyPriority {
			for _, k := range keys {
				if k == want {
					return true
				}
			}
		}
		return false
	}
	noSecretWhy := "legacy KEY=value without a recognised secret key (keys: " + strings.Join(keys, ", ") + ")"

	// finish picks mv / convert / keep for an agent-tree target.
	finish := func(target, why string) Row {
		if target != n && exists[target] {
			return review(target, "target exists already")
		}
		if from, taken := claimed[target]; taken && from != n {
			return review(target, "same target as "+from+" with different content")
		}
		if legacy && !secretKnown() {
			return review(target, noSecretWhy)
		}
		claimed[target] = n
		switch {
		case legacy && target != n:
			return Row{ActConvert, n, target, why + "; legacy KEY=value to the new format", nil}
		case legacy:
			return Row{ActConvert, n, n, "legacy KEY=value to the new format", nil}
		case target != n:
			return Row{ActMv, n, target, why, nil}
		}
		return Row{ActKeep, n, n, "conformant", nil}
	}

	if segs[0] == "me" {
		return Row{ActKeep, n, n, "human-only folder", nil}
	}
	if segs[0] == "svc" {
		if Conformant(n) {
			return finish(n, "")
		}
		if len(segs) != 3 {
			return review("", "inside svc/ but not svc/<system>-<instance>/<name>")
		}
		var parts []string
		issue := ""
		for _, s := range segs[1:] {
			c, is := CleanSegment(s, user)
			if is != "" {
				issue = is
			}
			parts = append(parts, c)
		}
		target := "svc/" + parts[0] + "/" + parts[1]
		switch {
		case issue != "":
			return review(target, "IPv4 address in the name; pick the instance by hand")
		case parts[0] == "" || parts[1] == "" || !strings.Contains(parts[0], "-"):
			return review("", "no <system>-<instance> to derive from the name")
		}
		return finish(target, "fix the name (lowercase, no counter, no .gpg, no user name)")
	}
	rule := ruleFor(n)
	switch rule.Kind {
	case KindTool:
		return Row{ActKeep, n, n, "owned by another tool", nil}
	case KindHuman:
		var parts []string
		for _, s := range segs {
			c, _ := CleanSegment(s, user)
			if c == "" {
				c = "x"
			}
			parts = append(parts, c)
		}
		return review("me/"+strings.Join(parts, "/"), "looks personal; change to to-me to move it under me/")
	case KindService:
		sysName, issue := CleanSegment(firstNonEmpty(rule.System, segs[0]), user)
		rest := segs[1:]
		instance := firstNonEmpty(rule.Instance, "default")
		if len(rest) >= 2 {
			var is string
			instance, is = CleanSegment(rest[0], user)
			if is != "" {
				issue = is
			}
			rest = rest[1:]
		}
		name := "password"
		if len(rest) > 0 {
			var is string
			name, is = CleanSegment(strings.Join(rest, "-"), user)
			if is != "" {
				issue = is
			}
		}
		if instance == "" || name == "" || sysName == "" {
			return review("", "cannot derive a svc/ name mechanically")
		}
		target := "svc/" + sysName + "-" + instance + "/" + name
		if issue != "" {
			return review(target, "IPv4 address in the name; pick the instance by hand")
		}
		return finish(target, "service credential; name derived from the folder table")
	}
	return review("", "unknown top-level folder: decide keep, mv or to-me")
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// ── TSV ───────────────────────────────────────────────────────────

const planHeader = "action\tfrom\tto\twhy"

func tsvField(s string) string {
	return strings.NewReplacer("\t", " ", "\n", " ", "\r", " ").Replace(s)
}

// WritePlan writes rows as the editable TSV. Readers follow their row as
// `# readers:` comment lines, which the parser skips.
func WritePlan(w io.Writer, rows []Row) error {
	if _, err := fmt.Fprintln(w, planHeader); err != nil {
		return err
	}
	for _, r := range rows {
		if _, err := fmt.Fprintf(w, "%s\t%s\t%s\t%s\n", r.Action, tsvField(r.From), tsvField(r.To), tsvField(r.Why)); err != nil {
			return err
		}
		if len(r.Readers) > 0 {
			if _, err := fmt.Fprintf(w, "# readers: %s\n", strings.Join(r.Readers, ", ")); err != nil {
				return err
			}
		}
	}
	return nil
}

var validActions = map[string]bool{ActKeep: true, ActMv: true, ActToMe: true, ActConvert: true, ActDedupe: true, ActReview: true}

// ParsePlan reads the TSV back. Blank lines, `#` comments and the header are skipped.
func ParsePlan(r io.Reader) ([]Row, error) {
	var rows []Row
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 1<<20)
	ln := 0
	for sc.Scan() {
		ln++
		line := strings.TrimRight(sc.Text(), "\r")
		if strings.TrimSpace(line) == "" || strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		f := strings.Split(line, "\t")
		if len(f) > 0 && f[0] == "action" && len(f) >= 2 && f[1] == "from" {
			continue
		}
		if len(f) < 3 {
			return nil, fmt.Errorf("plan line %d: want action, from, to, why separated by tabs", ln)
		}
		if !validActions[f[0]] {
			return nil, fmt.Errorf("plan line %d: unknown action %q", ln, f[0])
		}
		row := Row{Action: f[0], From: strings.TrimSpace(f[1]), To: strings.TrimSpace(f[2])}
		if len(f) > 3 {
			row.Why = f[3]
		}
		rows = append(rows, row)
	}
	return rows, sc.Err()
}

// ── apply ─────────────────────────────────────────────────────────

func safePath(p string) bool {
	if p == "" || strings.HasPrefix(p, "/") || strings.HasSuffix(p, ".gpg") {
		return false
	}
	for _, s := range strings.Split(p, "/") {
		if s == "" || s == "." || s == ".." || strings.ContainsAny(s, "\x00\n\t") {
			return false
		}
	}
	return true
}

// CheckRows validates the rows to run against the store before anything
// changes. It returns the rows that will run, in order (dedupe rows first).
func CheckRows(rows []Row, names []string) ([]Row, error) {
	have := map[string]bool{}
	for _, n := range names {
		have[n] = true
	}
	// Duplicates go first, while the kept entry is still in its original place
	// and unconverted, so the two can still be compared.
	var ordered []Row
	for _, r := range rows {
		if r.Action == ActDedupe {
			ordered = append(ordered, r)
		}
	}
	for _, r := range rows {
		if r.Action != ActDedupe {
			ordered = append(ordered, r)
		}
	}
	var todo []Row
	for i, r := range ordered {
		switch r.Action {
		case ActKeep, ActReview:
			continue
		}
		tag := fmt.Sprintf("row %d (%s %s)", i+1, r.Action, r.From)
		if !safePath(r.From) || !safePath(r.To) {
			return nil, fmt.Errorf("%s: from and to must be plain relative entry names", tag)
		}
		if !have[r.From] {
			return nil, fmt.Errorf("%s: %s is not in the store", tag, r.From)
		}
		switch r.Action {
		case ActMv:
			if !Conformant(r.To) {
				return nil, fmt.Errorf("%s: target %s is not svc/<system>-<instance>/<name>", tag, r.To)
			}
		case ActToMe:
			if !strings.HasPrefix(r.To, "me/") {
				return nil, fmt.Errorf("%s: target %s is not under me/", tag, r.To)
			}
		case ActConvert:
			if r.To != r.From && !Conformant(r.To) {
				return nil, fmt.Errorf("%s: target %s is not svc/<system>-<instance>/<name>", tag, r.To)
			}
		case ActDedupe:
			if !have[r.To] || r.To == r.From {
				return nil, fmt.Errorf("%s: kept entry %s must exist and differ", tag, r.To)
			}
		}
		if r.Action != ActDedupe && !(r.Action == ActConvert && r.To == r.From) {
			if have[r.To] {
				return nil, fmt.Errorf("%s: target %s exists; organize never overwrites", tag, r.To)
			}
			have[r.To] = true
			delete(have, r.From)
		} else if r.Action == ActDedupe {
			delete(have, r.From)
		}
		todo = append(todo, r)
	}
	return todo, nil
}

// Apply runs the rows through pass. It refuses a dirty git tree, prints the
// rollback point, checks each step with `pass ls` and stops at the first
// failure. It returns the rows that were done.
func Apply(s Store, rows []Row, out io.Writer) ([]Row, error) {
	clean, err := s.GitClean()
	if err != nil {
		return nil, fmt.Errorf("cannot read the pass git tree (is it git-backed? ws pass backup enable): %w", err)
	}
	if !clean {
		return nil, fmt.Errorf("the pass git tree has uncommitted changes; commit or discard them (pass git status) and run again")
	}
	names, err := s.List()
	if err != nil {
		return nil, err
	}
	todo, err := CheckRows(rows, names)
	if err != nil {
		return nil, err
	}
	head, err := s.Head()
	if err != nil {
		return nil, fmt.Errorf("cannot read the pass git HEAD: %w", err)
	}
	fmt.Fprintf(out, "rollback point: git -C %s reset --hard %s\n", s.Path(), head)

	var done []Row
	for _, r := range todo {
		if err := applyRow(s, r); err != nil {
			return done, fmt.Errorf("%s %s: %w (stopped; %d row(s) done)", r.Action, r.From, err, len(done))
		}
		after, err := s.List()
		if err != nil {
			return done, fmt.Errorf("%s %s: pass ls failed afterwards: %w", r.Action, r.From, err)
		}
		set := map[string]bool{}
		for _, n := range after {
			set[n] = true
		}
		inPlace := r.Action == ActConvert && r.To == r.From
		if (inPlace && !set[r.To]) || (!inPlace && (!set[r.To] || set[r.From])) {
			return done, fmt.Errorf("%s %s: pass ls does not show the expected result (stopped)", r.Action, r.From)
		}
		done = append(done, r)
		if r.To != r.From {
			fmt.Fprintf(out, "%s %s -> %s\n", r.Action, r.From, r.To)
		} else {
			fmt.Fprintf(out, "%s %s\n", r.Action, r.From)
		}
	}
	return done, nil
}

func applyRow(s Store, r Row) error {
	switch r.Action {
	case ActMv, ActToMe:
		return s.Mv(r.From, r.To)
	case ActDedupe:
		a, err := s.Show(r.From)
		if err != nil {
			return err
		}
		b, err := s.Show(r.To)
		if err != nil {
			return err
		}
		if len(a) == 0 || hashOf(a) != hashOf(b) {
			return fmt.Errorf("content of %s and %s is not identical; left alone", r.From, r.To)
		}
		return s.Remove(r.From)
	case ActConvert:
		b, err := s.Show(r.From)
		if err != nil {
			return err
		}
		conv, ok := ConvertLegacy(b)
		if !ok {
			return fmt.Errorf("no recognised secret key; make it a review row")
		}
		if r.To != r.From {
			if err := s.Mv(r.From, r.To); err != nil {
				return err
			}
		}
		return s.Insert(r.To, conv)
	}
	return nil
}

// ── the real pass ─────────────────────────────────────────────────

// PassBinary is the Store backed by the pass executable.
type PassBinary struct{ StorePath string }

func (p PassBinary) Path() string { return p.StorePath }

func (p PassBinary) run(stdin []byte, args ...string) ([]byte, error) {
	c := exec.Command("pass", args...)
	c.Env = append(os.Environ(), "NO_COLOR=1")
	if stdin != nil {
		c.Stdin = strings.NewReader(string(stdin))
	}
	var errb strings.Builder
	c.Stderr = &errb
	out, err := c.Output()
	if err != nil {
		return nil, fmt.Errorf("pass %s failed: %s", args[0], strings.TrimSpace(errb.String()))
	}
	return out, nil
}

func (p PassBinary) List() ([]string, error) {
	out, err := p.run(nil, "ls")
	if err != nil {
		return nil, err
	}
	return ParseLs(string(out)), nil
}

func (p PassBinary) Show(name string) ([]byte, error) { return p.run(nil, "show", name) }
func (p PassBinary) Mv(from, to string) error         { _, err := p.run(nil, "mv", from, to); return err }
func (p PassBinary) Remove(name string) error         { _, err := p.run(nil, "rm", "-f", name); return err }
func (p PassBinary) Insert(name string, content []byte) error {
	_, err := p.run(content, "insert", "-m", "-f", name)
	return err
}

func (p PassBinary) GitClean() (bool, error) {
	out, err := p.run(nil, "git", "status", "--porcelain")
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(string(out)) == "", nil
}

func (p PassBinary) Head() (string, error) {
	out, err := p.run(nil, "git", "rev-parse", "HEAD")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

// ParseLs turns the tree that `pass ls` prints into entry names (leaves).
func ParseLs(out string) []string {
	out = lsAnsiRe.ReplaceAllString(out, "")
	type node struct {
		depth int
		name  string
	}
	var nodes []node
	for i, line := range strings.Split(out, "\n") {
		if i == 0 || strings.TrimSpace(line) == "" {
			continue
		}
		runes := []rune(line)
		j := 0
		for j < len(runes) && strings.ContainsRune("│├└─  ", runes[j]) {
			j++
		}
		name := string(runes[j:])
		if k := strings.Index(name, " -> "); k >= 0 {
			name = name[:k]
		}
		nodes = append(nodes, node{depth: j/4 - 1, name: name})
	}
	var names []string
	var stack []string
	for i, n := range nodes {
		if n.depth > len(stack) {
			n.depth = len(stack)
		}
		stack = append(stack[:n.depth], n.name)
		if i+1 < len(nodes) && nodes[i+1].depth > n.depth {
			continue // a folder
		}
		names = append(names, strings.Join(stack, "/"))
	}
	return names
}
