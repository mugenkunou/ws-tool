package pass

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestParseTree(t *testing.T) {
	tree := "Password Store\n" +
		"├── \x1b[01;34mme\x1b[0m\n" +
		"│   └── bank\n" +
		"├── \x1b[01;34msvc\x1b[0m\n" +
		"│   └── \x1b[01;34mdb-prod\x1b[0m\n" +
		"│       ├── password\n" +
		"│       └── token\n" +
		"└── web\n"
	want := []string{"me/bank", "svc/db-prod/password", "svc/db-prod/token", "web"}
	if got := ParseTree(tree); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
	if got := Find(want, []string{"DB", "tok"}); !reflect.DeepEqual(got, []string{"svc/db-prod/token"}) {
		t.Fatalf("find: %v", got)
	}
	if got := Find(want, []string{"bank"}); len(got) != 0 {
		t.Fatalf("me/ must never be found: %v", got)
	}
}

func problemCodes(p string) string {
	var c []string
	for _, pr := range NameProblems(p) {
		c = append(c, pr.Code)
	}
	return strings.Join(c, ",")
}

func TestNameProblems(t *testing.T) {
	t.Setenv("USER", "zzuser")
	cases := map[string]string{
		"svc/grafana-prod/api-key":    "",
		"svc/grafana-prod/totp-seed":  "",
		"svc/Grafana-prod/token":      "bad-name",
		"svc/grafana prod/token":      "bad-name",
		"svc/grafana-prod/token.gpg":  "bad-name",
		"svc/grafana-prod/-token":     "bad-name",
		"svc/grafana-prod":            "bad-name",
		"svc/a/b/c":                   "bad-name",
		"svc/host-10-0-0-5/password":  "ip-in-name",
		"svc/host-prod/10.0.0.5":      "bad-name,ip-in-name",
		"svc/grafana-prod/password-2": "counter-suffix",
		"svc/grafana-prod/token-1":    "counter-suffix",
		"svc/db-1/password":           "",
		"svc/zzuser-laptop/password":  "bad-name",
		"svc/host-300-0-0-5/password": "",
		"other/grafana-prod/token":    "bad-name",
	}
	for p, want := range cases {
		if got := problemCodes(p); got != want {
			t.Errorf("%s: got %q want %q", p, got, want)
		}
	}
}

func TestNormalize(t *testing.T) {
	for in, want := range map[string]string{"Password-2": "password", "token-1-2": "token", "api-key": "api-key"} {
		if got := Normalize(in); got != want {
			t.Errorf("%s: %s", in, got)
		}
	}
}

func TestParseEntry(t *testing.T) {
	e := ParseEntry("s3cret\n\nurl: https://x.example\nuser: ada\n")
	if e.Legacy || e.Secret != "s3cret" || len(e.Meta) != 2 {
		t.Fatalf("%+v", e)
	}
	if v, ok := e.Field("url"); !ok || v != "https://x.example" {
		t.Fatalf("field %q", v)
	}
	if p, _ := e.Primary(); p != "s3cret" {
		t.Fatal("primary")
	}
	// A password with '=' is not legacy.
	if e := ParseEntry("abc123==\n"); e.Legacy {
		t.Fatal("base64-looking secret misread as legacy")
	}
	l := ParseEntry("USER=ada\nTOKEN=tk\nPASSWORD=pw\n")
	if !l.Legacy {
		t.Fatal("legacy not detected")
	}
	if _, err := l.Primary(); err != ErrLegacy {
		t.Fatalf("multi-value must not guess a secret: %v", err)
	}
	if l.Mixed {
		t.Fatal("pure KEY=value entry is not mixed")
	}
	if p, err := ParseEntry("USER=ada\n").Primary(); err != nil || p != "ada" {
		t.Fatalf("single KEY=value compat: %q %v", p, err)
	}
	if !ParseEntry("secret\n\nURL: x\nTOKEN=t\n").Mixed || !ParseEntry("USER=a\nnote: b\n").Mixed || !ParseEntry("pw\nUSER=a\n").Mixed {
		t.Fatal("mixed forms not detected")
	}
	if e := ParseEntry("pw\n\nUser: ada\n"); e.Mixed {
		t.Fatal("form (a) flagged mixed")
	}
	if v, ok := ParseEntry("pw\n\nuser: ada\n").Field("User"); !ok || v != "ada" {
		t.Fatal("key: value field is case-insensitive")
	}
	if _, ok := l.Field("user"); ok {
		t.Fatal("KEY= fields match exactly")
	}
	if v, _ := l.Field("USER"); v != "ada" {
		t.Fatal("legacy field")
	}
	if _, err := ParseEntry("A=1\nB=2\n").Primary(); err != ErrLegacy {
		t.Fatalf("err %v", err)
	}
}

func TestParseMetaAndFormat(t *testing.T) {
	m, err := ParseMeta([]string{"url=https://a?b=c", "user=ada"})
	if err != nil {
		t.Fatal(err)
	}
	if got := FormatEntry("sec", m); got != "sec\n\nurl: https://a?b=c\nuser: ada\n" {
		t.Fatalf("%q", got)
	}
	if got := FormatEntry("sec", nil); got != "sec\n" {
		t.Fatalf("%q", got)
	}
	for _, bad := range []string{"novalue", "Key=v", "k=", "a=b\nc"} {
		if _, err := ParseMeta([]string{bad}); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	if _, err := ParseMeta([]string{"a=1", "a=2"}); err == nil {
		t.Error("duplicate key accepted")
	}
}

func TestNearDuplicate(t *testing.T) {
	entries := []string{"svc/db-prod/password", "svc/db-prod/token", "db-staging/token", "legacy/db-qa/api-key"}
	cases := map[string]string{
		"svc/db-prod/password-2": "svc/db-prod/password",
		"svc/db-prod/Password":   "svc/db-prod/password",
		"svc/db-prod/cookie":     "",
		"svc/db-staging/token":   "db-staging/token",
		"svc/db-qa/api-key":      "legacy/db-qa/api-key",
		"svc/db-prod/password":   "",
	}
	for p, want := range cases {
		if got := NearDuplicate(p, entries); got != want {
			t.Errorf("%s: got %q want %q", p, got, want)
		}
	}
}

func TestAuditConvention(t *testing.T) {
	t.Setenv("USER", "zzuser")
	root := t.TempDir()
	for _, f := range []string{
		"svc/db-prod/password", "svc/db-prod/password-2", "svc/Bad_One/token", "svc/ok-prod/token",
		"me/bank", "docker-credential-helpers/x/y", "git/github.com", "joplin/sync", "web/site", "web/multi", "web/other", "top",
	} {
		p := filepath.Join(root, f+".gpg")
		os.MkdirAll(filepath.Dir(p), 0o755)
		os.WriteFile(p, []byte("x"), 0o644)
	}
	shown := map[string]int{}
	show := func(e string) (Entry, error) {
		shown[e]++
		if e == "web/site" {
			return ParseEntry("TOPSECRETVALUE\nUSER=a\n"), nil
		}
		if e == "web/multi" {
			return ParseEntry("PASSWORD=TOPSECRETVALUE\nUSER=a\n"), nil
		}
		return ParseEntry("plain\n"), nil
	}
	got := auditConvention(root, show)
	have := map[string]bool{}
	for _, f := range got {
		have[f.Code+" "+f.Entry] = true
		if strings.Contains(f.Message, "TOPSECRETVALUE") || strings.HasPrefix(f.Entry, "me") || strings.HasPrefix(f.Entry, "docker") {
			t.Errorf("leak or hidden folder in finding %+v", f)
		}
	}
	for _, w := range []string{
		"counter-suffix svc/db-prod/password-2", "bad-name svc/Bad_One/token", "mixed-format web/site",
		"duplicate svc/db-prod/password", "duplicate svc/db-prod/password-2", "unmanaged-folder web", "unmanaged-folder top",
	} {
		if !have[w] {
			t.Errorf("missing %q in %+v", w, got)
		}
	}
	if have["unmanaged-folder joplin"] || shown["joplin/sync"] != 0 {
		t.Error("joplin is tool-owned: not reported, not decrypted")
	}
	if have["mixed-format web/multi"] || have["legacy-format web/multi"] {
		t.Error("form (b) entry is not a finding")
	}
	if have["unmanaged-folder git"] || have["unmanaged-folder me"] {
		t.Error("git/ and me/ are not unmanaged findings")
	}
	for e := range shown {
		if strings.HasPrefix(e, "me/") || strings.HasPrefix(e, "git/") || strings.HasPrefix(e, "docker") {
			t.Errorf("decrypted %s", e)
		}
	}
	n := 0
	for _, f := range got {
		if f.Code == "unmanaged-folder" && f.Entry == "web" {
			n++
		}
	}
	if n != 1 {
		t.Errorf("web listed %d times", n)
	}
}
