package cmd

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// entryPassShim extends the pass shim with ls (a tree like pass's), show and
// insert -m -f, over plain files in the temp store.
const entryPassShim = `#!/bin/sh
store="${PASSWORD_STORE_DIR:?}"
echo "$*" >> "${PASS_SHIM_LOG:?}"
tree() {
	local dir="$1" prefix="$2" n i f br next
	set -- $(ls "$dir" | grep -v '^\.' )
	n=$#; i=0
	for f in "$@"; do
		i=$((i+1))
		if [ $i -eq $n ]; then br="└── "; next="    "; else br="├── "; next="│   "; fi
		if [ -d "$dir/$f" ]; then
			echo "${prefix}${br}${f}"
			tree "$dir/$f" "${prefix}${next}"
		else
			echo "${prefix}${br}${f%.gpg}"
		fi
	done
}
case "$1" in
ls)
	echo "Password Store"
	tree "$store" ""
	;;
show)
	f="$store/$2.gpg"
	[ -f "$f" ] || { echo "Error: $2 is not in the password store." >&2; exit 1; }
	cat "$f"
	;;
insert)
	shift
	while [ "${1#-}" != "$1" ]; do shift; done
	f="$store/$1.gpg"
	mkdir -p "$(dirname "$f")"
	cat > "$f"
	;;
*)
	echo "pass shim: unsupported: $*" >&2
	exit 1
	;;
esac
`

func newEntryShims(t *testing.T) *passShims {
	t.Helper()
	s := newPassShims(t)
	s.initStore(t)
	if err := os.WriteFile(filepath.Join(s.bin, "pass"), []byte(entryPassShim), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("USER", "zzuser")
	return s
}

func (s *passShims) read(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(s.store, name+".gpg"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

const secretValue = "hunter2-SECRET"

func TestPassGet(t *testing.T) {
	s := newEntryShims(t)
	s.entry(t, "svc/grafana-prod/token", secretValue+"\n\nurl: https://g.example\nuser: ada\n")
	s.entry(t, "svc/old-prod/password", "USER=ada\nPASSWORD="+secretValue+"\n")
	s.entry(t, "svc/old-prod/other", "USER=ada\nHOST=h\n")
	s.entry(t, "me/bank", "humansecret\n")
	s.entry(t, "docker-credential-helpers/x/y", "t\n")
	s.entry(t, "web/site", "unmanagedsecret\n")

	code, out, _ := passRun(t, "", "pass", "get", "svc/grafana-prod/token")
	if code != 0 || out != secretValue+"\n" {
		t.Fatalf("default prints line 1 only: %d %q", code, out)
	}
	if _, out, _ = passRun(t, "", "pass", "get", "svc/grafana-prod/token", "--field", "url"); out != "https://g.example\n" {
		t.Fatalf("field: %q", out)
	}
	_, out, _ = passRun(t, "", "pass", "get", "svc/grafana-prod/token", "--meta")
	if out != "url: https://g.example\nuser: ada\n" || strings.Contains(out, secretValue) {
		t.Fatalf("meta: %q", out)
	}
	if code, _, errOut := passRun(t, "", "pass", "get", "svc/grafana-prod/token", "--field", "nope"); code == 0 || strings.Contains(errOut, secretValue) {
		t.Fatalf("missing field: %d %q", code, errOut)
	}
	// Legacy entries.
	code, _, errOut := passRun(t, "", "pass", "get", "svc/old-prod/password")
	if code == 0 || !strings.Contains(errOut, "multi-value entry: use --field KEY") || strings.Contains(errOut, secretValue) {
		t.Fatalf("multi-value default: %d %q", code, errOut)
	}
	if _, out, _ = passRun(t, "", "pass", "get", "svc/old-prod/password", "--field", "PASSWORD"); out != secretValue+"\n" {
		t.Fatalf("multi-value field: %q", out)
	}
	if _, out, _ = passRun(t, "", "pass", "get", "svc/old-prod/password", "--meta"); out != "USER\nPASSWORD\n" {
		t.Fatalf("multi-value meta lists keys only: %q", out)
	}
	if _, out, _ = passRun(t, "", "pass", "get", "svc/old-prod/password", "--field", "USER"); out != "ada\n" {
		t.Fatalf("legacy field: %q", out)
	}
	code, _, errOut = passRun(t, "", "pass", "get", "svc/old-prod/other")
	if code == 0 || !strings.Contains(errOut, "multi-value entry: use --field KEY") {
		t.Fatalf("multi-value with no field: %d %q", code, errOut)
	}
	// Folders.
	for _, p := range []string{"me/bank", "docker-credential-helpers/x/y", "../x", "-r"} {
		code, out, errOut := passRun(t, "", "pass", "get", p)
		if code == 0 || out != "" || strings.Contains(errOut, "humansecret") {
			t.Errorf("get %s must refuse: %d %q %q", p, code, out, errOut)
		}
	}
	if strings.Contains(s.calls(t), "show me/") || strings.Contains(s.calls(t), "show docker") {
		t.Fatalf("refused paths must never reach pass: %s", s.calls(t))
	}
	if _, out, _ = passRun(t, "", "pass", "get", "web/site"); out != "unmanagedsecret\n" {
		t.Fatalf("unmanaged is readable: %q", out)
	}
}

func TestPassPut(t *testing.T) {
	s := newEntryShims(t)
	code, out, errOut := passRun(t, secretValue+"\nsecond line\n", "pass", "put", "svc/grafana-prod/token",
		"--meta", "url=https://g.example", "--meta", "user=ada")
	if code != 0 || errOut != "" || strings.Contains(out, secretValue) {
		t.Fatalf("put: %d %q %q", code, out, errOut)
	}
	if got := s.read(t, "svc/grafana-prod/token"); got != secretValue+"\n\nurl: https://g.example\nuser: ada\n" {
		t.Fatalf("stored %q", got)
	}
	if !strings.Contains(s.calls(t), "insert -m -f svc/grafana-prod/token") {
		t.Fatalf("calls: %s", s.calls(t))
	}

	refuse := func(name string, stdin string, want string, args ...string) {
		t.Helper()
		code, out, errOut := passRun(t, stdin, append([]string{"pass", "put"}, args...)...)
		if code == 0 || !strings.Contains(errOut, want) || strings.Contains(out+errOut, "newsecret") {
			t.Errorf("%s: want refusal containing %q: %d %q %q", name, want, code, out, errOut)
		}
	}
	refuse("exists", "newsecret", "already exists", "svc/grafana-prod/token")
	refuse("outside svc", "newsecret", "only under svc/", "web/site")
	refuse("me", "newsecret", "human-only", "me/bank")
	refuse("bad name", "newsecret", "bad-name", "svc/Grafana-prod/token")
	refuse("counter", "newsecret", "counter-suffix", "svc/grafana-prod/api-key-2")
	refuse("empty", "", "empty", "svc/grafana-prod/cookie")
	refuse("blank first line", "\nnewsecret", "empty", "svc/grafana-prod/cookie")
	refuse("missing update", "newsecret", "does not exist", "svc/grafana-prod/cookie", "--update")
	refuse("bad meta", "newsecret", "--meta", "svc/grafana-prod/cookie", "--meta", "Bad=1")
	s.entry(t, "svc/grafana-prod/api-key-2", "x\n") // a leftover counter entry
	refuse("near duplicate", "newsecret", "svc/grafana-prod/api-key-2", "svc/grafana-prod/api-key")
	if _, err := os.Stat(filepath.Join(s.store, "svc/grafana-prod/cookie.gpg")); err == nil {
		t.Fatal("a refused put wrote an entry")
	}

	// A legacy flat path with the same <system>-<instance>/<name>.
	s.entry(t, "loki-prod/api-key", "x\n")
	refuse("legacy duplicate", "newsecret", "loki-prod/api-key", "svc/loki-prod/api-key")

	code, _, _ = passRun(t, "replaced\n", "pass", "put", "svc/grafana-prod/token", "--update")
	if code != 0 || s.read(t, "svc/grafana-prod/token") != "replaced\n" {
		t.Fatalf("update: %d %q", code, s.read(t, "svc/grafana-prod/token"))
	}
	// No trailing newline on stdin is fine.
	if code, _, _ = passRun(t, "nonl", "pass", "put", "svc/grafana-prod/cookie"); code != 0 || s.read(t, "svc/grafana-prod/cookie") != "nonl\n" {
		t.Fatalf("no newline: %d", code)
	}
}

func TestPassFind(t *testing.T) {
	s := newEntryShims(t)
	for _, e := range []string{"svc/grafana-prod/token", "svc/grafana-prod/password", "svc/db-prod/password",
		"me/Grafana-bank", "docker-credential-helpers/grafana/x", "web/Grafana"} {
		s.entry(t, e, "x\n")
	}
	code, out, _ := passRun(t, "", "pass", "find", "GRAFANA", "prod")
	if code != 0 || out != "svc/grafana-prod/password\nsvc/grafana-prod/token\n" {
		t.Fatalf("find: %d %q", code, out)
	}
	if _, out, _ = passRun(t, "", "pass", "find", "grafana"); !strings.Contains(out, "web/Grafana") || strings.Contains(out, "me/") || strings.Contains(out, "docker") {
		t.Fatalf("hidden folders leaked: %q", out)
	}
	if code, _, _ = passRun(t, "", "pass", "find", "nothing-here"); code == 0 {
		t.Fatal("no match must exit nonzero")
	}
	if code, _, errOut := passRun(t, "", "pass", "find", "me/"); code == 0 || !strings.Contains(errOut, "human-only") {
		t.Fatalf("me/: %d %q", code, errOut)
	}
	if strings.Contains(s.calls(t), "show") {
		t.Fatalf("find must never decrypt: %s", s.calls(t))
	}
}

func TestPassAuditConventionFindings(t *testing.T) {
	s := newEntryShims(t)
	s.entry(t, "svc/ok-prod/token", "s\n\nurl: u\n")
	s.entry(t, "svc/ok-prod/token-2", "s\n")
	s.entry(t, "svc/Bad/token", "s\n")
	s.entry(t, "old/site", secretValue+"\nUSER=a\n")
	s.entry(t, "me/bank", "humansecret\n")
	_, out, _ := passRun(t, "", "pass", "audit", "--no-color")
	for _, want := range []string{"svc/ok-prod/token-2", "svc/Bad/token", "old/site  mixes the two forms", "[warn] old  outside svc/", "same name as"} {
		if !strings.Contains(out, want) {
			t.Errorf("audit lacks %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, secretValue) || strings.Contains(out, "me/") || strings.Contains(out, "bank") {
		t.Fatalf("audit leaked:\n%s", out)
	}
	if strings.Contains(s.calls(t), "show me/") {
		t.Fatal("audit decrypted me/")
	}
}

func TestPassEntryNeedsPass(t *testing.T) {
	s := newEntryShims(t)
	os.Remove(filepath.Join(s.bin, "pass"))
	t.Setenv("PATH", s.bin)
	code, _, errOut := passRun(t, "x\n", "pass", "put", "svc/a-b/c")
	if code == 0 || !strings.Contains(errOut, "pass not found") {
		t.Fatalf("%d %q", code, errOut)
	}
}
