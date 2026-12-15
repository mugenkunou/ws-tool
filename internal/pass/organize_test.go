package pass

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeStore struct {
	entries map[string]string
	dirty   bool
	calls   []string
	failMv  string
}

func (f *fakeStore) Path() string { return "/store" }
func (f *fakeStore) List() ([]string, error) {
	var n []string
	for k := range f.entries {
		n = append(n, k)
	}
	sort.Strings(n)
	return n, nil
}
func (f *fakeStore) Show(n string) ([]byte, error) {
	v, ok := f.entries[n]
	if !ok {
		return nil, fmt.Errorf("no %s", n)
	}
	return []byte(v), nil
}
func (f *fakeStore) Mv(a, b string) error {
	f.calls = append(f.calls, "mv "+a+" "+b)
	if a == f.failMv {
		return fmt.Errorf("boom")
	}
	f.entries[b] = f.entries[a]
	delete(f.entries, a)
	return nil
}
func (f *fakeStore) Insert(n string, c []byte) error {
	f.calls = append(f.calls, "insert "+n)
	f.entries[n] = string(c)
	return nil
}
func (f *fakeStore) Remove(n string) error {
	f.calls = append(f.calls, "rm "+n)
	delete(f.entries, n)
	return nil
}
func (f *fakeStore) GitClean() (bool, error) { return !f.dirty, nil }
func (f *fakeStore) Head() (string, error)   { return "abc123", nil }

func rowMap(rows []Row) map[string]Row {
	m := map[string]Row{}
	for _, r := range rows {
		m[r.From] = r
	}
	return m
}

func messyStore() *fakeStore {
	return &fakeStore{entries: map[string]string{
		"joplin/token":             "TOKEN=x\n",
		"svc/github-main/token":    "ghp_a\n\nuser: me\n",
		"svc/Jira-Main/Password-2": "pw\n",
		"svc/jira-main/api-key":    "SECRET=s\nUSER=u\n",
		"svc/foo-bar/legacy":       "USER=u\nNOTE=n\n",
		"ai-keys/openai":           "KEY=k1\nUSER=bob\n",
		"server/10.1.2.3":          "srvpw\n",
		"zoho/mail":                "mailpw\n",
		"disk-encryption/laptop":   "diskpw\n",
		"mystery/thing":            "zzz\n",
		"apps/crm":                 "same\n",
		"apps/crm-copy":            "same\n",
		"pitstop/db":               "one\n",
		"pitstop/db-1":             "two\n",
		"me/private":               "p\n",
	}}
}

func TestBuildPlanActions(t *testing.T) {
	s := messyStore()
	rows, err := BuildPlan(s, "bob")
	if err != nil {
		t.Fatal(err)
	}
	m := rowMap(rows)
	want := map[string][2]string{
		"joplin/token":             {ActKeep, "joplin/token"},
		"svc/github-main/token":    {ActKeep, "svc/github-main/token"},
		"svc/Jira-Main/Password-2": {ActMv, "svc/jira-main/password"},
		"svc/jira-main/api-key":    {ActKeep, "svc/jira-main/api-key"},
		"svc/foo-bar/legacy":       {ActKeep, "svc/foo-bar/legacy"},
		"ai-keys/openai":           {ActMv, "svc/ai-keys-default/openai"},
		"server/10.1.2.3":          {ActReview, "server/10.1.2.3"},
		"zoho/mail":                {ActReview, "me/zoho/mail"},
		"mystery/thing":            {ActReview, "mystery/thing"},
		"me/private":               {ActKeep, "me/private"},
		"apps/crm-copy":            {ActDedupe, "svc/apps-default/crm"},
		"pitstop/db-1":             {ActReview, "svc/pitstop-default/db"},
	}
	for from, w := range want {
		r, ok := m[from]
		if !ok {
			t.Errorf("no row for %s", from)
			continue
		}
		if r.Action != w[0] || !strings.HasPrefix(r.To, w[1]) {
			t.Errorf("%s: got %s -> %s, want %s -> %s", from, r.Action, r.To, w[0], w[1])
		}
	}
	if m["apps/crm"].Action != ActMv || m["pitstop/db"].Action != ActMv {
		t.Errorf("service folders should propose mv: %+v %+v", m["apps/crm"], m["pitstop/db"])
	}
	for _, r := range rows {
		if r.Action == ActConvert {
			t.Errorf("plan must never propose convert: %+v", r)
		}
	}
	// planning changes nothing
	if len(s.calls) != 0 {
		t.Errorf("plan wrote: %v", s.calls)
	}
}

func TestPlanNeverContainsContent(t *testing.T) {
	s := messyStore()
	s.entries["apps/crm"] = "SUPERSECRETVALUE"
	s.entries["apps/crm-copy"] = "SUPERSECRETVALUE"
	s.entries["ai-keys/openai"] = "KEY=SUPERSECRETVALUE2\nUSER=bob\n"
	rows, _ := BuildPlan(s, "x")
	var b bytes.Buffer
	_ = WritePlan(&b, rows)
	if strings.Contains(b.String(), "SUPERSECRET") {
		t.Fatalf("plan leaked content:\n%s", b.String())
	}
}

func TestPlanRoundTrip(t *testing.T) {
	rows := []Row{
		{ActMv, "a/b", "svc/a-main/b", "why", []string{"scripts/x.sh:3"}},
		{ActReview, "c", "c", "", nil},
		{ActDedupe, "d", "e", "same", nil},
	}
	var b bytes.Buffer
	if err := WritePlan(&b, rows); err != nil {
		t.Fatal(err)
	}
	got, err := ParsePlan(&b)
	if err != nil {
		t.Fatal(err)
	}
	for i := range rows {
		rows[i].Readers = nil
	}
	if !reflect.DeepEqual(got, rows) {
		t.Fatalf("got %+v want %+v", got, rows)
	}
	if _, err := ParsePlan(strings.NewReader("bogus\ta\tb\tc\n")); err == nil {
		t.Fatal("unknown action accepted")
	}
}

func TestConvertLegacy(t *testing.T) {
	out, ok := ConvertLegacy([]byte("USER=bob\nTOKEN=t1\nPASSWORD=p1\nHOST=h\n"))
	if !ok || string(out) != "p1\n\nuser: bob\ntoken: t1\nhost: h\n" {
		t.Fatalf("%v %q", ok, out)
	}
	if _, ok := ConvertLegacy([]byte("USER=a\nHOST=b\n")); ok {
		t.Fatal("no secret key must not convert")
	}
	if _, legacy := LegacyKeys([]byte("hunter2\n\nuser: a\n")); legacy {
		t.Fatal("new format flagged legacy")
	}
	if _, legacy := LegacyKeys([]byte("dGVzdA==\n")); legacy {
		t.Fatal("base64 flagged legacy")
	}
}

func TestCleanSegment(t *testing.T) {
	cases := map[string]string{"Foo Bar": "foo-bar", "db-2": "db", "x.gpg": "x", "bobs-key": "s-key", "a_b": "a-b"}
	for in, want := range cases {
		if got, _ := CleanSegment(in, "bob"); got != want {
			t.Errorf("%q: got %q want %q", in, got, want)
		}
	}
	if _, is := CleanSegment("srv-10.0.0.1", ""); is != "ip" {
		t.Error("ip not flagged")
	}
}

func TestParseLs(t *testing.T) {
	out := "Password Store\n├── apps\n│   ├── crm\n│   └── web\n├── svc\n│   └── a-b\n│       └── token\n└── top\n"
	got := ParseLs(out)
	want := []string{"apps/crm", "apps/web", "svc/a-b/token", "top"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
}

func TestApplyRefusesDirtyTree(t *testing.T) {
	s := messyStore()
	s.dirty = true
	_, err := Apply(s, []Row{{ActMv, "apps/crm", "svc/apps-default/crm", "", nil}}, &bytes.Buffer{})
	if err == nil || len(s.calls) != 0 {
		t.Fatalf("err=%v calls=%v", err, s.calls)
	}
}

func TestApplyRefusesExistingTarget(t *testing.T) {
	s := messyStore()
	rows := []Row{
		{ActMv, "apps/crm", "svc/apps-default/crm", "", nil},
		{ActMv, "pitstop/db", "svc/github-main/token", "", nil},
	}
	_, err := Apply(s, rows, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "never overwrites") {
		t.Fatalf("err=%v", err)
	}
	if len(s.calls) != 0 {
		t.Fatalf("nothing may run before validation passes: %v", s.calls)
	}
}

func TestApplyRunsRowsAndSkipsReviewKeep(t *testing.T) {
	s := messyStore()
	var out bytes.Buffer
	rows := []Row{
		{ActKeep, "joplin/token", "joplin/token", "", nil},
		{ActReview, "zoho/mail", "me/zoho/mail", "", nil},
		{ActMv, "apps/crm", "svc/apps-default/crm", "", nil},
		{ActToMe, "zoho/mail", "me/zoho-mail", "", nil},
		{ActConvert, "ai-keys/openai", "svc/openai-default/api-key", "", nil},
		{ActDedupe, "apps/crm-copy", "apps/crm", "", nil},
	}
	// dedupe rows run first whatever their place in the file
	done, err := Apply(s, rows, &out)
	if err != nil || len(done) != 4 {
		t.Fatalf("err=%v done=%d", err, len(done))
	}
	if !strings.Contains(out.String(), "warning: convert rewrites the entry") {
		t.Fatalf("no convert warning: %s", out.String())
	}
	if !strings.Contains(out.String(), "git -C /store reset --hard abc123") {
		t.Fatalf("no rollback point: %s", out.String())
	}
	if s.entries["svc/openai-default/api-key"] != "k1\n\nuser: bob\n" {
		t.Fatalf("convert: %q", s.entries["svc/openai-default/api-key"])
	}
	if _, ok := s.entries["apps/crm-copy"]; ok {
		t.Fatal("dup not removed")
	}
	if strings.Contains(out.String(), "k1") {
		t.Fatal("applied output leaked a value")
	}
}

func TestApplyStopsAtFirstFailure(t *testing.T) {
	s := messyStore()
	s.failMv = "apps/crm"
	rows := []Row{
		{ActMv, "apps/crm", "svc/apps-default/crm", "", nil},
		{ActMv, "pitstop/db", "svc/pitstop-default/db", "", nil},
	}
	done, err := Apply(s, rows, &bytes.Buffer{})
	if err == nil || len(done) != 0 || len(s.calls) != 1 {
		t.Fatalf("err=%v done=%d calls=%v", err, len(done), s.calls)
	}
}

func TestDedupeRefusesDifferentContent(t *testing.T) {
	s := messyStore()
	_, err := Apply(s, []Row{{ActDedupe, "pitstop/db-1", "pitstop/db", "", nil}}, &bytes.Buffer{})
	if err == nil || s.entries["pitstop/db-1"] == "" {
		t.Fatalf("err=%v", err)
	}
	if strings.Contains(err.Error(), "one") && strings.Contains(err.Error(), "two") {
		t.Fatal("error leaked content")
	}
}

func TestReaders(t *testing.T) {
	ws := t.TempDir()
	must := func(p, c string) {
		full := filepath.Join(ws, p)
		_ = os.MkdirAll(filepath.Dir(full), 0o755)
		if err := os.WriteFile(full, []byte(c), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	must("scripts/a.sh", "tok=$(pass show apps/crm)\nother=$(pass show xapps/crm)\nagain=\"apps/crm.gpg\"\n")
	must("configs/b.conf", "pass show apps/crm-copy\n")
	must("notes/c.txt", "apps/crm\n")
	rows := []Row{{Action: ActMv, From: "apps/crm", To: "svc/apps-default/crm"}, {Action: ActKeep, From: "apps/crm"}}
	FindReaders(rows, ws)
	if !reflect.DeepEqual(rows[0].Readers, []string{"scripts/a.sh:1", "scripts/a.sh:3"}) || rows[1].Readers != nil {
		t.Fatalf("readers: %v / %v", rows[0].Readers, rows[1].Readers)
	}
	edits, err := FixReaders(rows[:1], ws, false)
	if err != nil || len(edits) != 1 || !strings.Contains(edits[0].Sed, `s|apps/crm|svc/apps-default/crm|g`) {
		t.Fatalf("%v %+v", err, edits)
	}
	if b, _ := os.ReadFile(filepath.Join(ws, "scripts/a.sh")); !strings.Contains(string(b), "show apps/crm)") {
		t.Fatal("listing must not write")
	}
	if _, err := FixReaders(rows[:1], ws, true); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(filepath.Join(ws, "scripts/a.sh"))
	want := "tok=$(pass show svc/apps-default/crm)\nother=$(pass show xapps/crm)\nagain=\"svc/apps-default/crm.gpg\"\n"
	if string(b) != want {
		t.Fatalf("got %q", b)
	}
	if c, _ := os.ReadFile(filepath.Join(ws, "notes/c.txt")); string(c) != "apps/crm\n" {
		t.Fatal("files outside scripts/ and configs/ must not change")
	}
}

func TestDedupeKeepsConformantFinalPath(t *testing.T) {
	s := &fakeStore{entries: map[string]string{
		"svc/mac-studio-bob-ait/password": "same\n",
		"server/csez/gpu-csez":            "same\n",
		"misc/other":                      "different\n",
	}}
	rows, err := BuildPlan(s, "bob")
	if err != nil {
		t.Fatal(err)
	}
	m := rowMap(rows)
	k := m["svc/mac-studio-bob-ait/password"]
	if k.Action != ActMv || k.To != "svc/mac-studio-ait/password" {
		t.Fatalf("kept entry: %+v", k)
	}
	d := m["server/csez/gpu-csez"]
	if d.Action != ActDedupe || d.To != k.To {
		t.Fatalf("dedupe must name the final path %s: %+v", k.To, d)
	}
	// apply: duplicate is verified against the kept entry before it moves
	var out bytes.Buffer
	if _, err := Apply(s, rows, &out); err != nil {
		t.Fatal(err, out.String())
	}
	if _, ok := s.entries["server/csez/gpu-csez"]; ok {
		t.Fatal("dup not removed")
	}
	if s.entries["svc/mac-studio-ait/password"] != "same\n" {
		t.Fatalf("kept not moved: %v", s.entries)
	}
	if s.calls[0] != "rm server/csez/gpu-csez" {
		t.Fatalf("dedupe must run before the move: %v", s.calls)
	}
}

func TestDedupeNoConformantNameIsReview(t *testing.T) {
	s := &fakeStore{entries: map[string]string{
		"mystery/a": "same\n",
		"mystery/b": "same\n",
	}}
	rows, _ := BuildPlan(s, "bob")
	for _, r := range rows {
		if r.Action != ActReview {
			t.Fatalf("want review rows only: %+v", rows)
		}
	}
}

func TestDedupeApplyRefusesDifferentContentAtCurrentPath(t *testing.T) {
	s := &fakeStore{entries: map[string]string{
		"svc/mac-studio-bob-ait/password": "one\n",
		"server/csez/gpu-csez":            "two\n",
	}}
	rows := []Row{
		{ActMv, "svc/mac-studio-bob-ait/password", "svc/mac-studio-ait/password", "", nil},
		{ActDedupe, "server/csez/gpu-csez", "svc/mac-studio-ait/password", "", nil},
	}
	if _, err := Apply(s, rows, &bytes.Buffer{}); err == nil || s.entries["server/csez/gpu-csez"] == "" {
		t.Fatalf("err=%v", err)
	}
	if len(s.calls) != 0 {
		t.Fatalf("hash check must precede any change: %v", s.calls)
	}
}

type countingStore struct {
	*fakeStore
	mu    sync.Mutex
	shown []string
}

func (c *countingStore) Show(n string) ([]byte, error) {
	c.mu.Lock()
	c.shown = append(c.shown, n)
	c.mu.Unlock()
	time.Sleep(time.Millisecond)
	return c.fakeStore.Show(n)
}

func TestBuildPlanParallelMatchesSerialAndSkipsOwned(t *testing.T) {
	st := messyStore()
	for i := 0; i < 250; i++ {
		st.entries[fmt.Sprintf("apps/item-%d-x", i)] = fmt.Sprintf("pw%d\n", i%200)
	}
	c := &countingStore{fakeStore: st}
	var prog bytes.Buffer
	got, err := BuildPlanProgress(c, "bob", &prog)
	if err != nil {
		t.Fatal(err)
	}
	// serial reference
	want := serialPlan(t, st, "bob")
	if !reflect.DeepEqual(got, want) {
		t.Fatal("parallel plan differs from the serial plan")
	}
	for _, n := range c.shown {
		if strings.HasPrefix(n, "joplin/") || strings.HasPrefix(n, "me/") {
			t.Fatalf("decrypted an entry decided by its name: %s", n)
		}
	}
	if !strings.Contains(prog.String(), "read 100/") || !strings.Contains(prog.String(), "read 200/") {
		t.Fatalf("progress: %q", prog.String())
	}
}

// serialPlan is BuildPlan with a single worker.
func serialPlan(t *testing.T, s Store, user string) []Row {
	t.Helper()
	defer func(n int) { planWorkers = n }(planWorkers)
	planWorkers = 1
	rows, err := BuildPlan(s, user)
	if err != nil {
		t.Fatal(err)
	}
	return rows
}
