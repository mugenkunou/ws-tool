package cmd

import (
	"flag"
	"fmt"
	"io"
	"os"
	"os/user"

	"github.com/mugenkunou/ws-tool/internal/pass"
)

const passOrganizeUsage = "usage: ws pass organize [--plan <file>] [--apply [--fix-readers]]"

// passOrganize implements `ws pass organize`: without --apply it writes a plan
// (read-only); with --plan <file> --apply it runs the rows of that file. The
// logic lives in internal/pass/organize*.go.
func passOrganize(args []string, globals globalFlags, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("pass organize", flag.ContinueOnError)
	fs.SetOutput(stderr)
	planFile := fs.String("plan", "", "plan file (TSV: action, from, to, why)")
	apply := fs.Bool("apply", false, "run the rows of the plan file")
	fixReaders := fs.Bool("fix-readers", false, "with --apply: rewrite old paths in the workspace scripts")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintln(stderr, passOrganizeUsage)
		return 1
	}
	if fs.NArg() > 0 || (*fixReaders && !*apply) {
		fmt.Fprintln(stderr, passOrganizeUsage)
		return 1
	}
	if *apply && *planFile == "" {
		fmt.Fprintln(stderr, "ws pass organize --apply needs --plan <file>")
		return 1
	}

	h := pass.CheckPass()
	if !h.Installed || !h.Initialized {
		fmt.Fprintln(stderr, "pass is not installed or its store is not initialized (ws pass init)")
		return 1
	}
	store := pass.PassBinary{StorePath: h.StorePath}
	ws, _, _ := optionalWorkspace(globals)

	if !*apply {
		progress := stderr
		if globals.quiet {
			progress = io.Discard
		}
		return organizePlan(store, ws, *planFile, stdout, stderr, progress)
	}
	return organizeApply(store, ws, *planFile, *fixReaders, globals.dryRun, stdout, stderr)
}

func organizePlan(store pass.Store, ws, planFile string, stdout, stderr, progress io.Writer) int {
	name := ""
	if u, err := user.Current(); err == nil {
		name = u.Username
	}
	rows, err := pass.BuildPlanProgress(store, name, progress)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if ws != "" {
		pass.FindReaders(rows, ws)
	} else {
		fmt.Fprintln(stderr, "no workspace found: readers are not listed")
	}
	out := stdout
	if planFile != "" {
		f, err := os.OpenFile(planFile, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			fmt.Fprintf(stderr, "cannot create %s (it must not exist yet): %v\n", planFile, err)
			return 1
		}
		defer f.Close()
		out = f
	}
	if err := pass.WritePlan(out, rows); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if planFile != "" {
		fmt.Fprintf(stdout, "plan written to %s (%d rows). Edit it, then: ws pass organize --plan %s --apply\n", planFile, len(rows), planFile)
	}
	return 0
}

func organizeApply(store pass.Store, ws, planFile string, fix, dryRun bool, stdout, stderr io.Writer) int {
	f, err := os.Open(planFile)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	rows, err := pass.ParsePlan(f)
	f.Close()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if dryRun {
		names, err := store.List()
		if err == nil {
			var todo []pass.Row
			if todo, err = pass.CheckRows(rows, names); err == nil {
				for _, r := range todo {
					fmt.Fprintf(stdout, "would %s %s -> %s\n", r.Action, r.From, r.To)
				}
				return 0
			}
		}
		fmt.Fprintln(stderr, err)
		return 1
	}
	done, err := pass.Apply(store, rows, stdout)
	code := 0
	if err != nil {
		fmt.Fprintln(stderr, err)
		code = 1
	}
	if ws == "" {
		if len(done) > 0 {
			fmt.Fprintln(stderr, "no workspace found: scripts not checked for the old paths")
		}
		return code
	}
	edits, ferr := pass.FixReaders(done, ws, fix)
	if ferr != nil {
		fmt.Fprintln(stderr, ferr)
		return 1
	}
	if len(edits) > 0 {
		if fix {
			fmt.Fprintln(stdout, "scripts changed:")
		} else {
			fmt.Fprintln(stdout, "scripts still use the old paths; the same change (apply with --fix-readers):")
		}
		for _, e := range edits {
			fmt.Fprintln(stdout, "  "+e.Sed)
		}
	}
	return code
}
