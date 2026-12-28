#!/usr/bin/env python3
"""Turn one Claude Code transcript into compact, numbered, redacted text.

    session-dump.py [--session ID | --transcript PATH] [--cwd DIR]
                    [--since-last-prompt] [--out FILE]

Without a session, the most recently modified transcript of the folder is used.
Line format and turn numbers match build-dumps.py. Differences: more of each
tool call and result is kept (start and end), failures are marked, messages the
user sent while the AI was working are shown, and a trailing /ws-audit
turn is left out. Subagent (sidechain) lines are skipped.
The transcript used is printed on stderr as "transcript: PATH".
"""
import argparse, glob, json, os, re, sys

ROOT = os.path.expanduser("~/.claude/projects")
CAP_USER, CAP_ASSISTANT, CAP_TOOL, CAP_RESULT, CAP_EARLIER = 4000, 6000, 700, 700, 600
R = "<REDACTED>"

# ---------------------------------------------------------------- redaction
KEYWORD = re.compile(
    r"""(?ix)
    ( [\w-]*(?: pass(?:word|wd|phrase|code) | [_-]pass(?=\W) | \bpass(?==) | secret | token | credential
              | (?:api|private|access|auth|signing|encryption)[_-]?key | cookie | \b[th]?otp\b )[\w-]*
      (?: \\?["'] )? (?: \s* (?: => | [=:] ) \s* | \( ) (?: \\?["'] )? )
    ( [^\s"'\\,;&|)}\]]{4,} )""")
NOT_SECRET = re.compile(r"(?i)^(true|false|null|none|string|str|bytes|optional|required|undefined|\$.*|<.*|\{\{.*|\*+)$")
RULES = [
    (re.compile(r"-----BEGIN [A-Z0-9 ]+-----.*?(?:-----END [A-Z0-9 ]+-----|\Z)", re.S), "<REDACTED PEM BLOCK>"),
    (re.compile(r"(?i)((?:authorization|cookie|x-[a-z-]*(?:token|key))\\?[\"']?\s*[:=]\s*\\?[\"']?)[^\"'\\\n]{4,}"), r"\1" + R),
    (re.compile(r"(?i)\b(bearer|basic)\s+[\w.~+/-]{12,}=*"), r"\1 " + R),
    (re.compile(r"(?i)(--(?:password|passwd|pass|token|secret|api-key)[ =]+|\bsshpass\s+-p\s*)(?!\$)\S+"), r"\1" + R),
    (re.compile(r"(\bcurl\b[^\n|;]*?\s(?:-u|--user)[ =]*[\"']?[^\s:\"']+:)(?!\$)[^\s\"']+"), r"\1" + R),
    (re.compile(r"(\b[a-z][a-z0-9+.-]*://)[^/\s:@'\"]*:[^/\s@'\"]+@"), r"\1" + R + "@"),
    (re.compile(r"\b(?:gh[pousr]_|github_pat_|glpat-|sk-|hvs\.|xox[baprs]-|AKIA|AIza)[A-Za-z0-9_-]{8,}"), R),
    (re.compile(r"\beyJ[\w-]{10,}(?:\.[\w-]*)*"), R),
]
LONG = re.compile(r"[A-Za-z0-9+/_-]{32,}={0,2}")
# commands whose whole output is a secret, unless captured by $(...)
SECRET_CMD = re.compile(
    r"(?:^|[;&|\n]\s*|\bsudo\s+)(?:pass\s+(?:show\s+)?(?!ls\b|find\b|grep\b|git\b|insert\b|--?h)[\w@.-]*/[\w@./-]+"
    r"|pass\s+show\s+\S+|vault\s+(?:kv\s+get|read)\b|gopass\s+show\b|(?:cat|head|tail)\s+\S*(?:id_(?:rsa|ed25519|ecdsa)|\.pem|\.key)(?=\s|$))", re.M)


WORD_IN_PATH = re.compile(r"(?:^|[/_-])[a-z]{3,}(?=$|[/_-])")


def random_looking(m):
    s = m.group(0)
    if "/" in s and WORD_IN_PATH.search(s):   # a file path: judge each part alone
        return "/".join(LONG.sub(random_looking, part) for part in s.split("/"))
    if re.fullmatch(r"(?:[A-Za-z]+[-_])*[0-9a-f-]+", s):   # commit ids, digests, UUIDs, name-<commit id>
        return s
    kinds = ["u" if c.isupper() else "l" if c.islower() else "d" if c.isdigit() else "s" for c in s]
    changes = sum(a != b for a, b in zip(kinds, kinds[1:]))
    return R if {"u", "l", "d"} <= set(kinds) and changes >= 0.35 * len(s) else s


def redact(s):
    for rx, rep in RULES:
        s = rx.sub(rep, s)
    def keyword(m):
        name = re.split(r"[\s\"'\\=:(]", m.group(1))[0]
        if NOT_SECRET.match(m.group(2)) or name.lower().endswith("tokens") and m.group(2).isdigit():
            return m.group(0)
        return m.group(1) + R
    return LONG.sub(random_looking, KEYWORD.sub(keyword, s))


def cut(s, cap, tail=0):
    if len(s) <= cap:
        return s
    gone = " ...[cut %d chars]... " % (len(s) - cap)
    return s[:cap - tail] + gone + (s[-tail:] if tail else "")


def clean(s, cap, tail=0):
    """Redact first, cut second, so a cut cannot leave half a secret behind."""
    s = re.sub(r"<pasted_content[^>]*>(.*?)</pasted_content[^>]*>",
               lambda m: "<PASTE %d chars: %s ...>" % (len(m.group(1)), redact(m.group(1)).strip()[:600]), s, flags=re.S)
    s = re.sub(r"<system-reminder[^>]*>.*?</system-reminder>", "", s, flags=re.S)
    return cut(redact(s).strip(), cap, tail)


# ---------------------------------------------------------------- transcript
def text_of(content):
    if isinstance(content, str):
        return content
    return "\n".join(b.get("text", "") for b in content or [] if isinstance(b, dict) and b.get("type") == "text")


def one_line(s):
    return re.sub(r"\s*\n\s*", " ", s)


def command_of(t):
    """'/name args' when the text is a slash command, else ''."""
    m = re.search(r"<command-name>\s*(/?[^<]+?)\s*</command-name>", t)
    if m and t.startswith("<command-"):
        a = re.search(r"<command-args>(.*?)</command-args>", t, re.S)
        return ("/" + m.group(1).lstrip("/") + " " + (a.group(1).strip() if a else "")).strip()
    return ""


def is_audit(turn):
    return bool(re.match(r"/(?:[\w-]+:)?(?:ws-audit|audit-session)\b", turn["prompt"].strip()))


def parse(path):
    """Return (header fields, list of turns). turns[0] holds anything before U1."""
    info = {"title": "", "model": ""}
    turns = [{"n": 0, "head": "", "prompt": "", "body": [], "worked": False}]
    seen, secret_calls = set(), set()

    def new_turn(head, prompt):
        turns.append({"n": len(turns), "head": head % len(turns), "prompt": prompt, "body": [], "worked": False})

    def add(s):
        turns[-1]["body"].append(s)

    for line in open(path, errors="replace"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if not isinstance(d, dict) or d.get("isSidechain"):
            continue
        typ = d.get("type")
        if typ == "ai-title":
            info["title"] = d.get("title") or d.get("aiTitle") or info["title"]
        if typ not in ("user", "assistant", "attachment"):
            continue
        uid = d.get("uuid")
        if uid:
            if uid in seen:
                continue
            seen.add(uid)
        ts = (d.get("timestamp") or "")[:16].replace("T", " ")

        if typ == "attachment":
            a = d.get("attachment") or {}
            if a.get("type") == "queued_command" and a.get("commandMode") == "prompt" \
                    and (a.get("origin") or {}).get("kind", "human") == "human":
                t = clean(text_of(a.get("prompt")), CAP_USER)
                if t:
                    add("  [USER, sent while the AI was working, %s: %s]\n" % (ts, one_line(t)))
            continue

        msg = d.get("message") or {}
        content = msg.get("content")
        if typ == "assistant":
            info["model"] = msg.get("model") or info["model"]
            for b in content if isinstance(content, list) else []:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "text" and b.get("text", "").strip():
                    turns[-1]["worked"] = True
                    add("--- AI %s\n%s\n" % (ts, clean(b["text"], CAP_ASSISTANT)))
                elif b.get("type") == "tool_use":
                    turns[-1]["worked"] = True
                    inp = b.get("input") or {}
                    cmd = str(inp.get("command", "")) if isinstance(inp, dict) else ""
                    if SECRET_CMD.search(re.sub(r"\$\([^()]*\)", "", cmd)):
                        secret_calls.add(b.get("id"))
                    add("  > tool %s: %s\n" % (b.get("name"), clean(json.dumps(inp, ensure_ascii=False), CAP_TOOL, 200)))
            continue

        if isinstance(content, list):
            for b in content:
                if not (isinstance(b, dict) and b.get("type") == "tool_result"):
                    continue
                c = b.get("content")
                s = c if isinstance(c, str) else " ".join(x.get("text", "") for x in c or [] if isinstance(x, dict))
                m = re.match(r"\s*(?:Error: )?Exit code (\d+)", s)
                mark = " ERROR" if b.get("is_error") else ""
                if m and m.group(1) != "0":
                    mark += " exit %s" % m.group(1)
                if b.get("tool_use_id") in secret_calls and not b.get("is_error"):
                    s = "<REDACTED: %d chars printed by a command that reads a secret>" % len(s)
                add("  < result%s: %s\n" % (mark, one_line(clean(s, CAP_RESULT, CAP_RESULT // 2))))
        t = text_of(content).strip()
        if not t:
            continue
        if d.get("isMeta"):
            add("  [harness text: %s]\n" % one_line(clean(t, 160)))
        elif t.startswith(("<task-notification", "<local-command")):
            add("  [harness: %s]\n" % one_line(clean(t, 200)))
        elif t.startswith("This session is being continued"):
            add("  [context was compacted here; summary: %s]\n" % one_line(clean(t, 1200)))
        elif "[Request interrupted" in t:
            new_turn("\n### U%d " + ts + "  USER INTERRUPTED THE AI\n", "(interrupted the AI)")
        else:
            prompt = clean(command_of(t) or t, CAP_USER)
            new_turn("\n### U%d " + ts + "  USER\n", prompt)
    return info, turns


# ---------------------------------------------------------------- selection
def find(a):
    """Return (path, how it was chosen)."""
    if a.transcript:
        return a.transcript, "given"
    if a.session:                       # an empty value counts as "not given"
        hits = glob.glob(os.path.join(ROOT, "*", glob.escape(a.session) + "*.jsonl"))
        if len(hits) != 1:
            sys.exit("session %s: %d transcripts match under %s" % (a.session, len(hits), ROOT))
        return hits[0], "session id"
    start = folder = os.path.abspath(a.cwd or os.getcwd())
    while True:                         # the agent may have moved into a subfolder
        hits = glob.glob(os.path.join(ROOT, re.sub(r"[^A-Za-z0-9]", "-", folder), "*.jsonl"))
        if hits:
            return max(hits, key=os.path.getmtime), "most recent for " + folder
        if folder == os.path.dirname(folder):
            sys.exit("no transcript for %s or its parents under %s" % (start, ROOT))
        folder = os.path.dirname(folder)


def main():
    global CAP_RESULT
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--session", help="session id, or an unambiguous start of one")
    g.add_argument("--transcript", help="path of a .jsonl transcript")
    ap.add_argument("--cwd", help="folder whose newest transcript to use (default: current)")
    ap.add_argument("--since-last-prompt", action="store_true",
                    help="only the last turn in which the AI worked; earlier prompts are listed as context")
    ap.add_argument("--out", help="write here instead of stdout (created readable by you only)")
    ap.add_argument("--result-chars", type=int, default=CAP_RESULT,
                    help="characters kept of each tool result (default %d)" % CAP_RESULT)
    a = ap.parse_args()
    CAP_RESULT = max(200, a.result_chars)

    path, how = find(a)
    info, turns = parse(path)
    if len(turns) > 1 and is_audit(turns[-1]):
        turns.pop()
    if len(turns) < 2:
        sys.exit("no user prompt to audit in %s" % path)

    out = ["SESSION %s\nproject folder: %s\ntitle: %s\nmodel: %s\n" % (
        os.path.basename(path)[:-6], os.path.basename(os.path.dirname(path)), redact(info["title"]), info["model"])]
    shown = turns
    if a.since_last_prompt:
        last = next((t for t in reversed(turns[1:]) if t["worked"]), turns[-1])
        shown = turns[last["n"]:]
        if last["n"] > 1:
            out.append("PART SHOWN: from U%d on. Earlier user prompts, for context only:\n" % last["n"])
            out += ["  (U%d) %s\n" % (t["n"], one_line(cut(t["prompt"], CAP_EARLIER))) for t in turns[1:last["n"]]]
    for t in shown:
        out.append(t["head"] + (t["prompt"] + "\n" if t["n"] and "INTERRUPTED" not in t["head"] else "") + "".join(t["body"]))
    text = "".join(out)

    if a.out:
        with os.fdopen(os.open(a.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
            fh.write(text)
    else:
        sys.stdout.write(text)
    print("transcript: %s\nchosen by: %s\nturns: U%d-U%d, %d chars (~%dk tokens)" % (
        path, how, max(1, shown[0]["n"]), shown[-1]["n"], len(text), len(text) // 4000), file=sys.stderr)


if __name__ == "__main__":
    main()
