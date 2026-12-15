package cmd

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// organizeShim is a pass(1) stand-in with ls, show, mv, insert, rm and git, over
// plain files; every change is committed, like pass does in a git store.
const organizeShim = `#!/bin/sh
store="${PASSWORD_STORE_DIR:?}"
walk() { for f in "$1"/*; do [ -e "$f" ] || continue; b=$(basename "$f"); if [ -d "$f" ]; then echo "$2├── $b"; walk "$f" "$2│   "; else echo "$2├── ${b%.gpg}"; fi; done; }
commit() { git -C "$store" add -A >/dev/null && git -C "$store" commit -q -m "$1" >/dev/null; }
case "$1" in
ls) echo "Password Store"; walk "$store" "" ;;
show) cat "$store/$2.gpg" ;;
mv) [ -e "$store/$3.gpg" ] && { echo exists >&2; exit 1; }
    mkdir -p "$(dirname "$store/$3.gpg")"; mv "$store/$2.gpg" "$store/$3.gpg"; commit "mv" ;;
rm) rm -f "$store/$3.gpg"; commit "rm" ;;
insert) shift; shift; shift; cat > "$store/$1.gpg"; commit "insert" ;;
git) shift; git -C "$store" "$@" ;;
*) exit 1 ;;
esac
`

func organizeFixture(t *testing.T) (s *passShims, ws string) {
	t.Helper()
	s = newPassShims(t)
	if err := os.WriteFile(filepath.Join(s.bin, "pass"), []byte(organizeShim), 0o755); err != nil {
		t.Fatal(err)
	}
	put := func(p, c string) {
		f := filepath.Join(s.store, p)
		_ = os.MkdirAll(filepath.Dir(f), 0o755)
		if err := os.WriteFile(f, []byte(c), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	put(".gpg-id", "k\n")
	put("apps/crm.gpg", "USER=u\nPASSWORD=SECRETPW\n")
	put("apps/crm-copy.gpg", "USER=u\nPASSWORD=SECRETPW\n")
	put("zoho/mail.gpg", "mailpw\n")
	for _, a := range [][]string{{"init", "-q", "-b", "main"}, {"add", "-A"}, {"commit", "-q", "-m", "init"}} {
		if out, err := exec.Command("git", append([]string{"-C", s.store}, a...)...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
	}
	ws = filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(filepath.Join(ws, "scripts"), 0o755)
	if err := os.WriteFile(filepath.Join(ws, "scripts", "x.sh"), []byte("pass show apps/crm\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return s, ws
}

func runOrganize(ws string, args ...string) (int, string, string) {
	var out, errb bytes.Buffer
	code := passOrganize(args, globalFlags{workspace: ws}, strings.NewReader(""), &out, &errb)
	return code, out.String(), errb.String()
}

func TestPassOrganizePlanApplyFixReaders(t *testing.T) {
	s, ws := organizeFixture(t)
	plan := filepath.Join(t.TempDir(), "plan.tsv")
	code, out, errs := runOrganize(ws, "--plan", plan)
	if code != 0 {
		t.Fatalf("plan: %d %s %s", code, out, errs)
	}
	b, _ := os.ReadFile(plan)
	text := string(b)
	for _, w := range []string{"mv\tapps/crm\tsvc/apps-default/crm", "dedupe\tapps/crm-copy\tsvc/apps-default/crm", "review\tzoho/mail\tme/zoho/mail", "# readers: scripts/x.sh:1"} {
		if !strings.Contains(text, w) {
			t.Errorf("plan lacks %q:\n%s", w, text)
		}
	}
	if strings.Contains(text+out, "SECRETPW") {
		t.Fatal("plan leaked a secret")
	}
	if code, _, _ := runOrganize(ws, "--plan", plan); code == 0 {
		t.Fatal("plan must not overwrite an existing file")
	}

	// user edit: send zoho/mail to me/
	text = strings.Replace(text, "review\tzoho/mail", "to-me\tzoho/mail", 1)
	text = strings.Replace(text, "mv\tapps/crm\t", "convert\tapps/crm\t", 1) // convert only by hand
	_ = os.WriteFile(plan, []byte(text), 0o600)

	// dirty tree refuses
	_ = os.WriteFile(filepath.Join(s.store, "stray"), []byte("x"), 0o600)
	if code, _, errs := runOrganize(ws, "--plan", plan, "--apply"); code == 0 || !strings.Contains(errs, "uncommitted") {
		t.Fatalf("dirty: %d %s", code, errs)
	}
	_ = os.Remove(filepath.Join(s.store, "stray"))

	code, out, errs = runOrganize(ws, "--plan", plan, "--apply")
	if code != 0 {
		t.Fatalf("apply: %d %s %s", code, out, errs)
	}
	if !strings.Contains(out, "reset --hard") || !strings.Contains(out, "sed -i") || !strings.Contains(out, "warning: convert rewrites the entry") {
		t.Fatalf("out: %s", out)
	}
	if strings.Contains(out+errs, "SECRETPW") {
		t.Fatal("apply leaked a secret")
	}
	got, _ := os.ReadFile(filepath.Join(s.store, "svc/apps-default/crm.gpg"))
	if string(got) != "SECRETPW\n\nuser: u\n" {
		t.Fatalf("converted: %q", got)
	}
	if _, err := os.Stat(filepath.Join(s.store, "apps/crm-copy.gpg")); err == nil {
		t.Fatal("dup remains")
	}
	if _, err := os.Stat(filepath.Join(s.store, "me/zoho/mail.gpg")); err != nil {
		t.Fatal("to-me not done")
	}
	if x, _ := os.ReadFile(filepath.Join(ws, "scripts/x.sh")); string(x) != "pass show apps/crm\n" {
		t.Fatal("scripts changed without --fix-readers")
	}
}

func TestPassOrganizeFixReaders(t *testing.T) {
	s, ws := organizeFixture(t)
	plan := filepath.Join(t.TempDir(), "plan.tsv")
	_ = os.WriteFile(plan, []byte("convert\tapps/crm\tsvc/apps-default/crm\t\n"), 0o600)
	if code, out, errs := runOrganize(ws, "--plan", plan, "--apply", "--fix-readers"); code != 0 {
		t.Fatalf("%d %s %s", code, out, errs)
	}
	if x, _ := os.ReadFile(filepath.Join(ws, "scripts/x.sh")); string(x) != "pass show svc/apps-default/crm\n" {
		t.Fatalf("script: %q", x)
	}
	_ = s
}

func TestPassOrganizeFlagErrors(t *testing.T) {
	_, ws := organizeFixture(t)
	for _, args := range [][]string{{"--apply"}, {"--fix-readers"}, {"extra"}} {
		if code, _, _ := runOrganize(ws, args...); code == 0 {
			t.Errorf("%v accepted", args)
		}
	}
}
