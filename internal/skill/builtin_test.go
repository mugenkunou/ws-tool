package skill

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/mugenkunou/ws-tool/skills"
)

// builtins replaces the embedded skills with a fake shelf and points the
// managed folder into a temp dir.
func builtins(t *testing.T, version string, files map[string]string) string {
	t.Helper()
	fsys := fstest.MapFS{
		"README.md":         {Data: []byte("not a skill")},
		"embed.go":          {Data: []byte("package skills")},
		"no-skill/notes.md": {Data: []byte("a folder without a SKILL.md")},
	}
	for p, body := range files {
		fsys[p] = &fstest.MapFile{Data: []byte(body)}
	}
	oldFS, oldVersion := BuiltinFS, Version
	BuiltinFS, Version = fsys, version
	t.Cleanup(func() { BuiltinFS, Version = oldFS, oldVersion })
	data := t.TempDir()
	t.Setenv("XDG_DATA_HOME", data)
	return filepath.Join(data, "ws", "skills")
}

func writeShelf(t *testing.T) map[string]string {
	t.Helper()
	return map[string]string{
		"ws-write/SKILL.md":       "---\nname: ws-write\n---\n",
		"ws-write/write-rules.md": "rules",
		"ws-run/SKILL.md":         "---\nname: ws-run\n---\n",
	}
}

func TestBuiltinNamesSkipNonSkills(t *testing.T) {
	builtins(t, "v1", writeShelf(t))
	got := BuiltinNames()
	if len(got) != 2 || got[0] != "ws-run" || got[1] != "ws-write" {
		t.Fatalf("names = %v", got)
	}
}

func TestAPluginWithoutASkillFileIsABuiltin(t *testing.T) {
	shelf := writeShelf(t)
	shelf["ws-pane/.claude-plugin/plugin.json"] = "{}"
	builtins(t, "v1", shelf)
	home, ws := env(t)
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	all, err := All(home, ws)
	if err != nil {
		t.Fatal(err)
	}
	s, ok := Find(all, "ws-pane")
	if !ok || s.Broken || s.Path != filepath.Join(ManagedRoot(home), "ws-pane") {
		t.Fatalf("plugin = %+v, %v", s, ok)
	}
	if err := Install(home, ws, claude(t), s); err != nil {
		t.Fatal(err)
	}
	if err := Eject(home, ws, "ws-pane"); err != nil {
		t.Fatal(err)
	}
	all, _ = All(home, ws)
	if s, ok := Find(all, "ws-pane"); !ok || s.Shelf != Yours {
		t.Fatalf("after eject = %+v, %v", s, ok)
	}
}

func TestEmbeddedShelfExtracts(t *testing.T) {
	// The real embedded folder, which may hold no skill yet.
	home := t.TempDir()
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	for _, s := range Builtins(home) {
		if s.Broken {
			t.Errorf("built-in %s was not extracted", s.Name)
		}
	}
}

// Claude Code loads a plugin skill only when its manifest is extracted too.
func TestEmbeddedPluginManifestIsTheOnlyDotfile(t *testing.T) {
	err := fs.WalkDir(skills.FS, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		if strings.Contains("/"+p, "/.") && !strings.HasSuffix(p, "/.claude-plugin/plugin.json") {
			t.Errorf("dotfile embedded: %s", p)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"ws-map", "ws-playground"} {
		if _, err := os.Stat(filepath.Join(ManagedRoot(home), name, ".claude-plugin", "plugin.json")); err != nil {
			t.Error(err)
		}
	}
}

func TestRefreshExtractsReadOnlyAndUpdates(t *testing.T) {
	managed := builtins(t, "v1", writeShelf(t))
	home := t.TempDir()
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	rules := filepath.Join(managed, "ws-write", "write-rules.md")
	info, err := os.Stat(rules)
	if err != nil || info.Mode().Perm() != 0o444 {
		t.Fatalf("rules = %v, %v", info, err)
	}
	if info, _ := os.Stat(filepath.Join(managed, "ws-write")); info.Mode().Perm() != 0o755 {
		t.Fatalf("folder mode = %v", info.Mode())
	}

	// New content in the binary: the copy follows.
	BuiltinFS.(fstest.MapFS)["ws-write/write-rules.md"] = &fstest.MapFile{Data: []byte("new rules")}
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(rules); string(b) != "new rules" {
		t.Fatalf("rules = %q", b)
	}

	// A new version alone rewrites the stamp.
	Version = "v2"
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(managed, ".ws-write.stamp")); string(b[:3]) != "v2 " {
		t.Fatalf("stamp = %q", b)
	}
}

func TestDevLinksTheCheckoutAndInstallSwitchesBack(t *testing.T) {
	managed := builtins(t, "v1", writeShelf(t))
	home := t.TempDir()
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	src := t.TempDir()
	checkout := filepath.Join(src, "skills", "ws-write")
	if err := os.MkdirAll(checkout, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(checkout, "SKILL.md"), []byte("live"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := Dev(home, src, "ws-write"); err != nil {
		t.Fatal(err)
	}
	if err := Dev(home, src, "ws-run"); err == nil {
		t.Fatal("dev mode for a skill missing from the checkout")
	}
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(managed, "ws-write", "SKILL.md")); string(b) != "live" {
		t.Fatalf("refresh replaced the dev link: %q", b)
	}
	var s Skill
	for _, b := range Builtins(home) {
		if b.Name == "ws-write" {
			s = b
		}
	}
	if s.Dev != checkout || s.VersionOf() != "dev" {
		t.Fatalf("built-in = %+v", s)
	}

	// The tool link points at the managed folder, so it is ours in dev mode too.
	tool := claude(t)
	if err := Install(home, t.TempDir(), tool, s); err != nil {
		t.Fatal(err)
	}
	if !Ours(home, t.TempDir(), tool, "ws-write") {
		t.Fatal("a link to the managed folder is not ours")
	}

	if err := Undev(home, "ws-write"); err != nil {
		t.Fatal(err)
	}
	if _, dev := DevTarget(home, "ws-write"); dev {
		t.Fatal("still in dev mode")
	}
	if b, _ := os.ReadFile(filepath.Join(managed, "ws-write", "SKILL.md")); string(b) == "live" {
		t.Fatal("undev kept the checkout")
	}
}

func TestOursKnowsADirectDevLink(t *testing.T) {
	builtins(t, "v1", writeShelf(t))
	home, ws := env(t)
	src := t.TempDir()
	checkout := filepath.Join(src, "skills", "ws-run")
	if err := os.MkdirAll(checkout, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(checkout, "SKILL.md"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := Dev(home, src, "ws-run"); err != nil {
		t.Fatal(err)
	}
	tool := claude(t)
	if err := os.MkdirAll(tool.DirPath(home), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(checkout, filepath.Join(tool.DirPath(home), "ws-run")); err != nil {
		t.Fatal(err)
	}
	if !Ours(home, ws, tool, "ws-run") {
		t.Fatal("a link straight at the dev checkout is not ours")
	}
}

func TestEjectMakesItYoursAndRepointsLinks(t *testing.T) {
	builtins(t, "v1", writeShelf(t))
	home, ws := env(t)
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	tool := claude(t)
	all, _ := All(home, ws)
	s, _ := Find(all, "ws-write")
	if err := Install(home, ws, tool, s); err != nil {
		t.Fatal(err)
	}
	if err := Eject(home, ws, "ws-write"); err != nil {
		t.Fatal(err)
	}
	copyDir := filepath.Join(Root(ws), "ws-write")
	if b, _ := os.ReadFile(filepath.Join(copyDir, EjectedFile)); string(b) != "v1\n" {
		t.Fatalf("%s = %q", EjectedFile, b)
	}
	if info, err := os.Stat(filepath.Join(copyDir, "write-rules.md")); err != nil || info.Mode().Perm()&0o200 == 0 {
		t.Fatalf("the copy is not writable: %v %v", info, err)
	}
	if target, _ := os.Readlink(filepath.Join(tool.DirPath(home), "ws-write")); target != copyDir {
		t.Fatalf("link = %q, want the workspace copy", target)
	}
	all, _ = All(home, ws)
	got, _ := Find(all, "ws-write")
	if got.Shelf != Yours || got.Ejected != "v1" || got.Shadowed {
		t.Fatalf("after eject = %+v", got)
	}
	for _, s := range all {
		if s.Name == "ws-write" && s.Shelf == Builtin {
			t.Fatal("the built-in is still listed beside its ejected copy")
		}
	}
	if err := Eject(home, ws, "ws-write"); err == nil {
		t.Fatal("ejected over an existing copy")
	}
}

func TestNameClashTheBuiltinWins(t *testing.T) {
	builtins(t, "v1", writeShelf(t))
	home, ws := env(t)
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	addSkill(t, ws, "ws-run")
	all, err := All(home, ws)
	if err != nil {
		t.Fatal(err)
	}
	var shadowed Skill
	for _, s := range all {
		if s.Name == "ws-run" && s.Shelf == Yours {
			shadowed = s
		}
	}
	if !shadowed.Shadowed {
		t.Fatalf("the clash is not marked: %+v", all)
	}
	if s, _ := Find(all, "ws-run"); s.Shelf != Builtin {
		t.Fatalf("Find = %+v, want the built-in", s)
	}
	if err := Install(home, ws, claude(t), shadowed); err == nil {
		t.Fatal("installed a shadowed skill")
	}
}

// leftBy writes what an earlier ws left of a built-in: its managed copy, its
// stamp, and a link to the copy in the tool's skills folder.
func leftBy(t *testing.T, home string, tool Tool, name string) {
	t.Helper()
	old := filepath.Join(ManagedRoot(home), name)
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("old"), 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stampPath(home, name), []byte("v1 x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(tool.DirPath(home), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(old, filepath.Join(tool.DirPath(home), name)); err != nil {
		t.Fatal(err)
	}
}

func TestRetireMovesLinksToTheNewName(t *testing.T) {
	builtins(t, "v2", writeShelf(t))
	home, ws := env(t)
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	tool := claude(t)
	managed := ManagedRoot(home)
	for _, name := range []string{"workspace-run", "workspace-write", "session-board"} {
		leftBy(t, home, tool, name)
	}
	// workspace-write was ejected: its link points at the copy of the user.
	addSkill(t, ws, "workspace-write")
	ejected := filepath.Join(Root(ws), "workspace-write")
	link := filepath.Join(tool.DirPath(home), "workspace-write")
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(ejected, link); err != nil {
		t.Fatal(err)
	}

	notes, err := Retire(home)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"session-board is no longer a built-in skill; unlinked from claude",
		"workspace-run is now ws-run; relinked in claude",
		"workspace-write is now ws-write",
	}
	if len(notes) != len(want) {
		t.Fatalf("notes = %q", notes)
	}
	for i := range want {
		if notes[i] != want[i] {
			t.Errorf("note %d = %q, want %q", i, notes[i], want[i])
		}
	}
	if target, _ := os.Readlink(filepath.Join(tool.DirPath(home), "ws-run")); target != filepath.Join(managed, "ws-run") {
		t.Errorf("ws-run link = %q, want the managed copy", target)
	}
	for _, gone := range []string{"workspace-run", "session-board"} {
		if _, err := os.Lstat(filepath.Join(tool.DirPath(home), gone)); err == nil {
			t.Errorf("the link %s is still there", gone)
		}
	}
	if target, _ := os.Readlink(link); target != ejected {
		t.Errorf("the link to the ejected copy changed: %q", target)
	}
	if _, err := os.Lstat(filepath.Join(tool.DirPath(home), "ws-write")); err == nil {
		t.Error("ws-write was linked though the tool had no link to the old managed copy")
	}
	for _, name := range []string{"workspace-run", "workspace-write", "session-board"} {
		if _, err := os.Lstat(filepath.Join(managed, name)); err == nil {
			t.Errorf("the managed copy of %s is still there", name)
		}
		if _, err := os.Stat(stampPath(home, name)); err == nil {
			t.Errorf("the stamp of %s is still there", name)
		}
	}
	if notes, err := Retire(home); err != nil || len(notes) != 0 {
		t.Errorf("a second run: %q %v", notes, err)
	}
}

func TestRetireLeavesANameThisWsShips(t *testing.T) {
	shelf := writeShelf(t)
	shelf["pinpoint/SKILL.md"] = "---\nname: pinpoint\n---\n"
	builtins(t, "v2", shelf)
	home, _ := env(t)
	if err := Refresh(home); err != nil {
		t.Fatal(err)
	}
	if notes, err := Retire(home); err != nil || len(notes) != 0 {
		t.Fatalf("retired a built-in of this ws: %q %v", notes, err)
	}
	if _, err := os.Stat(filepath.Join(ManagedRoot(home), "pinpoint", "SKILL.md")); err != nil {
		t.Error(err)
	}
	if RetiredHint("pinpoint") != "" || RetiredHint("workspace-run") != "it is now ws-run" || RetiredHint("suspects") != "it is no longer a built-in skill" || RetiredHint("review-pr") != "" {
		t.Errorf("hints: %q %q %q %q", RetiredHint("pinpoint"), RetiredHint("workspace-run"), RetiredHint("suspects"), RetiredHint("review-pr"))
	}
}
