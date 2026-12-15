package cmd

import (
	"bufio"
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/mugenkunou/ws-tool/internal/pass"
	"github.com/mugenkunou/ws-tool/internal/style"
)

// ws pass get | put | find: the agent-safe layer over pass(1). The rules live
// in internal/pass/entry.go; nothing here prints an entry's secret except
// `get`, and `put` never echoes its stdin.

func passFail(stderr io.Writer, globals globalFlags, err error) int {
	fmt.Fprintln(stderr, style.ResultError(globals.noColor, "%s", err.Error()))
	return 1
}

func passFlagSet(name string, globals *globalFlags) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	registerGlobalFlags(fs, globals)
	return fs
}

func passGet(args []string, globals globalFlags, stdout, stderr io.Writer) int {
	fs := passFlagSet("pass-get", &globals)
	field := fs.String("field", "", "")
	meta := fs.Bool("meta", false, "")
	if err := parseInterspersed(fs, args); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	if len(fs.Args()) != 1 {
		fmt.Fprintln(stderr, "usage: ws pass get <path> [--field <key>] [--meta]")
		return 1
	}
	if *meta && *field != "" {
		return passFail(stderr, globals, fmt.Errorf("--field and --meta cannot be combined"))
	}
	path, err := pass.CleanPath(fs.Arg(0))
	if err == nil {
		err = pass.RefuseReadPath(path)
	}
	if err != nil {
		return passFail(stderr, globals, err)
	}
	e, err := pass.Show(path)
	if err != nil {
		return passFail(stderr, globals, err)
	}
	switch {
	case *meta:
		if e.Legacy {
			for _, k := range e.Keys() {
				fmt.Fprintln(stdout, k)
			}
			return 0
		}
		for _, m := range e.Meta {
			fmt.Fprintf(stdout, "%s: %s\n", m.Key, m.Value)
		}
	case *field != "":
		v, ok := e.Field(*field)
		if !ok {
			return passFail(stderr, globals, fmt.Errorf("%s has no field %q", path, *field))
		}
		fmt.Fprintln(stdout, v)
	default:
		v, err := e.Primary()
		if err != nil {
			return passFail(stderr, globals, err)
		}
		fmt.Fprintln(stdout, v)
	}
	return 0
}

type metaFlags []string

func (m *metaFlags) String() string     { return strings.Join(*m, ",") }
func (m *metaFlags) Set(v string) error { *m = append(*m, v); return nil }

func passPut(args []string, globals globalFlags, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := passFlagSet("pass-put", &globals)
	var metaArgs metaFlags
	fs.Var(&metaArgs, "meta", "")
	update := fs.Bool("update", false, "")
	if err := parseInterspersed(fs, args); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	if len(fs.Args()) != 1 {
		fmt.Fprintln(stderr, "usage: ws pass put <path> [--meta key=value]… [--update]   (the secret on stdin)")
		return 1
	}
	path, err := pass.CleanPath(fs.Arg(0))
	if err != nil {
		return passFail(stderr, globals, err)
	}
	switch {
	case pass.IsHuman(path):
		return passFail(stderr, globals, fmt.Errorf("me/ is the human-only folder: ws pass never reads, lists or writes it"))
	case pass.IsToolOwned(path):
		return passFail(stderr, globals, fmt.Errorf("docker-credential-helpers/ is owned by the credential helper: ws pass does not write it"))
	case !pass.IsManaged(path):
		return passFail(stderr, globals, fmt.Errorf("ws pass put writes only under svc/: use svc/<system>-<instance>/<name>"))
	}
	if probs := pass.NameProblems(path); len(probs) > 0 {
		msgs := make([]string, len(probs))
		for i, p := range probs {
			msgs[i] = p.Code + ": " + p.Message
		}
		return passFail(stderr, globals, fmt.Errorf("%s is not a valid name (svc/<system>-<instance>/<name>): %s", path, strings.Join(msgs, "; ")))
	}
	meta, err := pass.ParseMeta(metaArgs)
	if err != nil {
		return passFail(stderr, globals, err)
	}
	secret, err := bufio.NewReader(io.LimitReader(stdin, 1<<20)).ReadString('\n')
	if err != nil && err != io.EOF {
		return passFail(stderr, globals, fmt.Errorf("reading the secret from stdin: %v", err))
	}
	secret = strings.TrimRight(secret, "\r\n")
	if strings.TrimSpace(secret) == "" {
		return passFail(stderr, globals, fmt.Errorf("the secret on stdin is empty: pipe it in, for example: printf %%s \"$TOKEN\" | ws pass put %s", path))
	}

	entries, err := pass.ListEntries()
	if err != nil {
		return passFail(stderr, globals, err)
	}
	exists := pass.Contains(entries, path)
	switch {
	case exists && !*update:
		return passFail(stderr, globals, fmt.Errorf("%s already exists: add --update to replace it", path))
	case !exists && *update:
		return passFail(stderr, globals, fmt.Errorf("%s does not exist: drop --update to create it", path))
	case !exists:
		if dup := pass.NearDuplicate(path, entries); dup != "" {
			return passFail(stderr, globals, fmt.Errorf("%s would duplicate the existing entry %s: use that one (--update to replace it)", path, dup))
		}
	}
	if globals.dryRun {
		fmt.Fprintln(textOut(globals, stdout), "would write "+path)
		return 0
	}
	if err := pass.Insert(path, pass.FormatEntry(secret, meta)); err != nil {
		return passFail(stderr, globals, err)
	}
	fmt.Fprintln(textOut(globals, stdout), style.ResultSuccess(globals.noColor, "Wrote %s", path))
	return 0
}

func passFind(args []string, globals globalFlags, stdout, stderr io.Writer) int {
	fs := passFlagSet("pass-find", &globals)
	if err := parseInterspersed(fs, args); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	words := fs.Args()
	if len(words) == 0 {
		fmt.Fprintln(stderr, "usage: ws pass find <word>…")
		return 1
	}
	for _, w := range words {
		if w == pass.HumanRoot || strings.HasPrefix(w, pass.HumanRoot+"/") {
			return passFail(stderr, globals, fmt.Errorf("me/ is the human-only folder: ws pass never reads, lists or writes it"))
		}
		if strings.HasPrefix(w, pass.ToolOwnedRoot) {
			return passFail(stderr, globals, fmt.Errorf("docker-credential-helpers/ is owned by the credential helper: ws pass does not list it"))
		}
	}
	entries, err := pass.ListEntries()
	if err != nil {
		return passFail(stderr, globals, err)
	}
	found := pass.Find(entries, words)
	if len(found) == 0 {
		fmt.Fprintln(stderr, "no entry matches "+strings.Join(words, " "))
		return 1
	}
	for _, e := range found {
		fmt.Fprintln(stdout, e)
	}
	return 0
}
