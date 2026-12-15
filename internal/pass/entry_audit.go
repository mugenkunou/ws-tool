package pass

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// ConventionFinding is one finding of the entry convention. Code is one of
// bad-name, ip-in-name, counter-suffix, mixed-format, duplicate,
// unmanaged-folder. A finding never holds entry text.
type ConventionFinding struct {
	Entry   string `json:"entry"`
	Message string `json:"message"`
	Code    string `json:"code"`
}

// storeEntryNames lists entry paths by file name only (nothing is read).
func storeEntryNames(root string) []string {
	root = resolveRoot(root)
	var out []string
	filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if n := d.Name(); path != root && strings.HasPrefix(n, ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(d.Name(), ".gpg") {
			rel, _ := filepath.Rel(root, path)
			out = append(out, strings.TrimSuffix(filepath.ToSlash(rel), ".gpg"))
		}
		return nil
	})
	sort.Strings(out)
	return out
}

// toolFolder reports a top-level folder another tool owns: ws credential's git/
// and joplin/. It is neither reported as unmanaged nor decrypted.
func toolFolder(top string) bool { return top == CredentialRoot || top == "joplin" }

// AuditConvention checks the store against the entry convention. me/ and
// docker-credential-helpers/ are never reported. Names come from file names;
// the mixed-format check runs `pass show` on the entries outside git/ and
// looks at structure only. A failing `pass show` is skipped without a message.
func AuditConvention(storePath string) []ConventionFinding {
	return auditConvention(storePath, Show)
}

func auditConvention(storePath string, show func(string) (Entry, error)) []ConventionFinding {
	var out []ConventionFinding
	seenTop := map[string]bool{}
	byNorm := map[string][]string{}
	for _, e := range storeEntryNames(storePath) {
		if Hidden(e) {
			continue
		}
		top := TopFolder(e)
		if top != ManagedRoot {
			if !toolFolder(top) && !seenTop[top] {
				seenTop[top] = true
				out = append(out, ConventionFinding{Entry: top, Code: "unmanaged-folder",
					Message: "outside svc/: agents read it but ws pass put will not write it; `ws pass organize` plans the move"})
			}
		} else {
			for _, p := range NameProblems(e) {
				out = append(out, ConventionFinding{Entry: e, Code: p.Code, Message: p.Message})
			}
			if segs := strings.Split(e, "/"); len(segs) == 3 {
				k := segs[1] + "/" + Normalize(segs[2])
				byNorm[k] = append(byNorm[k], e)
			}
		}
		if toolFolder(top) {
			continue
		}
		if ent, err := show(e); err == nil && ent.Mixed {
			out = append(out, ConventionFinding{Entry: e, Code: "mixed-format",
				Message: "mixes the two forms: use either secret, blank line, `key: value` lines, or only KEY=value lines"})
		}
	}
	var keys []string
	for k, v := range byNorm {
		if len(v) > 1 {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		v := byNorm[k]
		for _, e := range v {
			other := v[0]
			if other == e {
				other = v[1]
			}
			out = append(out, ConventionFinding{Entry: e, Code: "duplicate", Message: "same name as " + other + " once counters and case are ignored"})
		}
	}
	return out
}
