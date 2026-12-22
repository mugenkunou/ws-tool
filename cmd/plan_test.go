package cmd

import (
	"bytes"
	"io"
	"os"
	"strings"
	"testing"
	"time"
)

// openPipe is the stdin an agent's shell gives ws: never written to, never closed.
func openPipe(t *testing.T) *os.File {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close(); w.Close() })
	return r
}

func runPlanOn(t *testing.T, stdin io.Reader, command string, globals globalFlags) (res PlanResult, ran bool, stderr string) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stderr
	os.Stderr = w
	defer func() { os.Stderr = old }()
	p := Plan{Command: command, Actions: []Action{{ID: "a", Description: "Do a", Execute: func() error { ran = true; return nil }}}}
	done := make(chan PlanResult, 1)
	go func() { done <- RunPlan(p, stdin, &bytes.Buffer{}, globals) }()
	select {
	case res = <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("RunPlan blocked on stdin")
	}
	w.Close()
	b, _ := io.ReadAll(r)
	return res, ran, string(b)
}

func TestRunPlanAbortsWithoutATerminal(t *testing.T) {
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	for name, stdin := range map[string]*os.File{"open pipe": openPipe(t), "/dev/null": null} {
		res, ran, msg := runPlanOn(t, stdin, "trash.empty", globalFlags{})
		if ran || !res.Aborted || res.ExitCode() != 1 || !strings.Contains(msg, "--quiet") {
			t.Errorf("%s: ran=%v result=%+v exit=%d stderr=%q", name, ran, res, res.ExitCode(), msg)
		}
	}
	if _, _, msg := runPlanOn(t, openPipe(t), "repo.git", globalFlags{}); !strings.Contains(msg, "--yes") {
		t.Errorf("repo git does not name --yes: %q", msg)
	}
}

func TestRunPlanNeedsNoTerminalWhenItDoesNotAsk(t *testing.T) {
	for name, g := range map[string]globalFlags{"quiet": {quiet: true}, "json": {json: true}, "yes": {autoAccept: true}} {
		if res, ran, msg := runPlanOn(t, openPipe(t), "x", g); !ran || res.ExitCode() != 0 || msg != "" {
			t.Errorf("%s: ran=%v exit=%d stderr=%q", name, ran, res.ExitCode(), msg)
		}
	}
	if res, ran, msg := runPlanOn(t, openPipe(t), "x", globalFlags{dryRun: true}); ran || res.ExitCode() != 0 || msg != "" {
		t.Errorf("dry-run: ran=%v exit=%d stderr=%q", ran, res.ExitCode(), msg)
	}
}

func TestReadLineRefusesAnOpenPipe(t *testing.T) {
	if _, err := readLine(openPipe(t)); err != errNoTerminal {
		t.Fatalf("err = %v", err)
	}
}
