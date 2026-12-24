#!/usr/bin/env python3
"""Derive a short "inputs panel" from a Claude Code transcript: what the agent
is standing on, taken mechanically from its tool calls and their results.

    inputs-panel.py SESSION.jsonl [--until-turn N | --before-turn N]

Marks: [#12 T3] = first seen at tool call 12, user turn 3 ([#0] = before any call).
'*' = first seen in the latest turn shown. '?' = inferred only.
Subagent (sidechain) lines are not read.
"""
import argparse, json, os, re, shlex, sys

HOME = os.path.expanduser("~")
MAX_LINES, WIDTH = 25, 230

SECRET_PATTERNS = [
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*", re.S), "****"),
    (re.compile(r"(?i)((?:authorization|cookie|x-[a-z-]*token)\s*:\s*)[^'\"\n]+"), r"\1****"),
    (re.compile(r"(?i)([\w-]*(?:password|passwd|secret|token|api[_-]?key|session[_-]?id|otp|totp)[\w-]*[=:]\s*)[^\s'\"&;|]+"), r"\1****"),
    (re.compile(r"(?i)(--(?:password|passwd|token|secret)[ =]|sshpass\s+-p\s*)\S+"), r"\1****"),
    (re.compile(r"(\b[a-z][a-z0-9+.-]*://)[^/\s:@'\"]+:[^/\s@'\"]+@"), r"\1****@"),
    (re.compile(r"\b(?:gh[pousr]_|sk-|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}"), "****"),
    (re.compile(r"\beyJ[\w-]{10,}\.[\w.-]+"), "****"),
    (re.compile(r"\b(?=[A-Za-z0-9+]{32,}\b)(?=\w*[a-z])(?=\w*[A-Z])(?=\w*\d)[A-Za-z0-9+]+={0,2}"), "****"),
]

def mask(s):
    for rx, rep in SECRET_PATTERNS:
        s = rx.sub(rep, s)
    return s

def short(p):
    p = p.replace(HOME, "~")
    p = re.sub(r"^/tmp/claude-\S*?/scratchpad", "<scratchpad>", p)
    return p

RULE_RX = re.compile(
    r"(?i)(^|/)(readme|contributing|claude|agents|wisdom|handbook|runbooks?|style(guide)?|conventions|"
    r"principles|guidelines|skill|memory|backlog)[\w.-]*\.(md|txt|rst|adoc)$"
    r"|(^|/)(runbooks?|skills|memory)/[^/]+\.(md|txt)$")

DOMAIN_RX = re.compile(
    r"(?<![\w@./-])((?:[a-z0-9][a-z0-9-]*\.)+(?:com|in|eu|io|org|net|cn|au|jp|sa|ca|uk|dev|cloud|local|internal|lan|corp)"
    r"(?::\d+)?|(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?)(?![\w.-]*[\w-]\()(?![\w-]|\.\w)")
URL_RX = re.compile(r"\b(?:https?|git|ssh|oci|docker|wss?)://(?:[^/\s'\"@]*@)?([A-Za-z0-9.$_{}-]+(?::\d+)?)")

SEPARATORS = {";", "&", "&&", "|", "||", "(", ")", "\n"}

def strip_heredocs(cmd):
    out, end = [], None
    for line in cmd.split("\n"):
        if end:
            if line.strip() == end:
                end = None
            continue
        m = re.search(r"<<-?\s*(['\"]?)([A-Za-z_]\w*)\1", line)
        if m:
            end = m.group(2)
            line = line[:m.start()] + line[m.end():]
        out.append(line)
    return "\n".join(out)

def scratch(p):
    return p.startswith("<scratchpad>") or re.match(r"^(/tmp|~/tmp)(/|$)", p) is not None

def split_commands(cmd):
    """Shell text -> list of argv lists. Redirections stay in the argv."""
    text = strip_heredocs(cmd).replace("\\\n", " ")
    text = re.sub(r"\d?>&\d|&?\d?>\s*/dev/null", " ", text)
    lex = shlex.shlex(text, posix=True, punctuation_chars=";&|()<>\n")
    lex.whitespace = " \t\r"
    lex.whitespace_split = True
    lex.commenters = "#"
    try:
        toks = list(lex)
    except ValueError:
        toks = []
        for part in re.split(r"(;|&&|\|\||\||\n)", text):
            toks += part.split() if part not in SEPARATORS else [part]
    cmds, cur = [], []
    for t in toks:
        if t and set(t) <= set(";&|()\n") :
            if cur:
                cmds.append(cur)
            cur = []
        else:
            cur.append(t)
    if cur:
        cmds.append(cur)
    return cmds

class Panel:
    def __init__(self):
        self.groups = {}
        self.vars = {}
        self.call = self.turn = 0
        self.cwd = ""
        self.repo_state = {}   # repo dir -> [branches in order seen]
        self.sessions = {}

    def add(self, group, key, note=""):
        key = key.strip()
        if not key:
            return
        g = self.groups.setdefault(group, {})
        if key not in g:
            g[key] = {"call": self.call, "turn": self.turn, "note": note, "n": 0, "last": self.call}
        item = g[key]
        item["n"] += 1
        item["last"] = self.call

    # ---- paths and rules ----
    def abspath(self, p, base):
        p = p.replace("$HOME", HOME).replace("${HOME}", HOME)
        p = os.path.expanduser(p)
        if not os.path.isabs(p) and base and not p.startswith("$"):
            p = os.path.join(base, p)
        return os.path.normpath(p)

    def rule(self, path, how):
        if RULE_RX.search(path):
            key = short(path)
            seen = self.groups.get("rules", {}).get(key)
            rank = ["grep only", "part", "read"]
            if seen and rank.index(how) > rank.index(seen["note"]):
                seen["note"] = how
            self.add("rules", key, how)

    def wrote(self, path):
        if path.startswith("/dev/") or path.startswith("&") or path in ("-", "") or "$" in path:
            return
        p = short(path)
        self.add("scratch" if scratch(p) else "files", p)

    # ---- git ----
    def branch(self, repo, name, how=""):
        name = name.strip("'\".,")
        if not name or name.startswith("-") or name == "HEAD" or "$" in name:
            return
        self.add("git:" + short(repo), name, how)

    def git(self, argv, base, host):
        repo, i = base, 1
        while i < len(argv) and argv[i].startswith("-"):
            if argv[i] == "-C" and i + 1 < len(argv):
                repo = self.abspath(argv[i + 1], base)
                i += 2
            elif argv[i] == "-c":
                i += 2
            else:
                i += 1
        if i >= len(argv):
            return None
        sub, rest = argv[i], [a for a in argv[i + 1:] if not re.match(r"\d*[<>]", a)]
        pos = [a for a in rest if not a.startswith("-") and not a.isdigit()]
        label = (host + ":" if host else "") + repo
        if "$" in label:
            return None
        self.add("repos", short(label))
        if sub in ("diff", "log", "show", "fetch", "merge-base", "merge", "rebase", "ls-remote"):
            refs = [a for a in pos if re.search(r"\.\.|^(origin|upstream)($|/)|^refs/|^FETCH_HEAD|^v\d+\.\d", a)
                    or (sub in ("fetch", "merge", "rebase") and not re.match(r"[<>]", a))]
            if refs:
                self.add("refs", "%s %s" % (sub, " ".join(refs[:3])), short(label))
        if sub in ("switch", "checkout") and "--" not in rest and pos:
            name = pos[0]
            if not re.search(r"\.(\w{1,4})$|/.*/", name) or re.match(r"v?\d", name):
                self.branch(label, name, sub)
                self.state("git %s %s" % (sub, " ".join(rest[:4])), label)
        elif sub == "worktree" and pos[:1] == ["add"]:
            self.state("git worktree " + " ".join(rest[:5]), label)
        elif sub == "tag":
            flags = [a for a in rest if a.startswith("-")]
            if pos and not set(flags) & {"-l", "--list", "-d", "--delete", "-v", "--contains", "--points-at"} \
                    and (set(flags) <= {"-a", "-s", "-f", "-m"}):
                self.state("git tag " + pos[0], label)
                self.add("tags", pos[0], short(label))
            elif set(flags) & {"-d", "--delete"}:
                self.state("git tag -d " + " ".join(pos), label)
        elif sub == "push":
            self.state("git push " + " ".join(rest[:5]), label)
            self.add("push", " ".join(pos[:4]) or "(default upstream)", short(label))
        elif sub in ("commit", "merge", "rebase", "reset", "revert", "cherry-pick", "rm", "mv", "clean", "stash"):
            if not (sub == "stash" and pos[:1] == ["list"]):
                extra = " " + " ".join(rest[:3]) if sub != "commit" else ""
                self.state("git " + sub + extra, label)
        elif sub == "branch" and set(rest) & {"-d", "-D", "-m", "-M"}:
            self.state("git branch " + " ".join(rest[:3]), label)
        return label

    def git_result(self, label, text, cmd):
        listing_branches = re.search(r"\bgit\b[^;&|\n]*\bbranch\b", cmd)
        for rx in (r"^\* ([\w./-]+)(?=\s+[0-9a-f]{7,}|\s*$)" if listing_branches else r"(?!)", r"^On branch (\S+)", r"Switched to (?:a new )?branch '([^']+)'",
                   r"^## ([^\s.]+)" if re.search(r"\bstatus\b[^;&|\n]*(-\w*b|--branch)", cmd) else r"(?!)", r"^\[([\w./-]+) (?:\(root-commit\) )?[0-9a-f]{7,}\]",
                   r"Already on '([^']+)'"):
            for m in re.finditer(rx, text, re.M):
                self.branch(label, m.group(1), "result")
        for m in re.finditer(r"HEAD detached at (\S+)|HEAD is now at ([0-9a-f]{7,})", text):
            self.add("git:" + short(label), "detached@" + (m.group(1) or m.group(2)))
        for m in re.finditer(r"\[new (?:tag|branch)\]\s+(\S+) -> (\S+)|[0-9a-f]+\.\.[0-9a-f]+\s+(\S+) -> (\S+)", text):
            a, b = m.group(1) or m.group(3), m.group(2) or m.group(4)
            if "->" in m.group(0) and not b.startswith("origin/"):
                self.add("push", "%s->%s" % (a, b), short(label))

    def state(self, what, where=""):
        self.add("state", what[:70] + (" @" + os.path.basename(where.rstrip("/")) if where else ""))

    # ---- shell ----
    def shell(self, cmd, base, host="", depth=0):
        """Walk one shell script. Returns the git repo labels it touched."""
        repos = []
        cur = base
        plain = strip_heredocs(cmd)
        for argv in split_commands(cmd):
            argv = [self.expand(a) for a in argv]
            while argv and re.match(r"^[A-Za-z_]\w*=", argv[0]):
                k, v = argv.pop(0).split("=", 1)
                self.vars[k] = v
                if k == "KUBECONFIG":
                    self.add("kube", "KUBECONFIG=" + short(v))
            while argv and argv[0] in ("export", "do", "then", "else", "time", "nohup", "if", "while", "!", "exec", "{"):
                word = argv.pop(0)
                if word == "export":
                    for a in argv:
                        if "=" in a:
                            k, v = a.split("=", 1)
                            self.vars[k] = v
                            if k == "KUBECONFIG":
                                self.add("kube", "KUBECONFIG=" + short(v))
                    argv = []
            if argv and argv[0] == "timeout":
                argv = argv[2:]
            if not argv:
                continue
            sudo = argv[0] == "sudo"
            if sudo:
                argv = argv[1:]
                while argv and argv[0].startswith("-"):
                    argv = argv[1:]
                self.state("sudo " + " ".join(argv[:4]), host)
                if not argv:
                    continue
            prog = os.path.basename(argv[0])
            args = argv[1:]
            for i, a in enumerate(args):
                m = re.match(r"^--(group|dcs?|cluster|env|environment|region|zone|profile|account|tenant|project|"
                             r"bucket|namespace|context|product|service)(?:=(.*))?$", a)
                if m and prog not in ("kubectl", "k", "helm"):
                    v = m.group(2) or (args[i + 1] if i + 1 < len(args) else "")
                    v = self.expand(v)
                    if v and not v.startswith("-") and "$" not in v:
                        self.add("targets", "%s=%s" % (m.group(1), v[:40]))
            pos = [a for a in args if not a.startswith("-")]

            for i, a in enumerate(argv):
                m = re.match(r"^\d?>>?$|^&>$", a)
                if m and i + 1 < len(argv) and not host:
                    self.wrote(self.abspath(argv[i + 1], cur))

            if prog == "cd" and pos:
                cur = self.abspath(pos[0], cur) if not host else pos[0]
                if not host:
                    if "$" not in cur and not scratch(short(cur)):
                        self.add("dirs", short(cur))
            elif prog == "git":
                label = self.git(argv, cur, host)
                if label:
                    repos.append(label)
            elif prog == "ssh":
                self.ssh(args, depth)
            elif prog in ("scp", "rsync"):
                remotes = [a for a in pos if re.match(r"^[\w.@-]{2,}:", a)]
                for r in remotes:
                    self.add("remote", "ssh " + r.split(":")[0])
                if remotes and pos and pos[-1] in remotes:
                    self.state("%s -> %s" % (prog, pos[-1]))
            elif prog == "agent-tmux" and len(pos) >= 1:
                self.tmux(args, depth)
            elif prog in ("kubectl", "k", "helm"):
                self.kubectl(prog, args, host)
            elif prog in ("docker", "podman", "crane", "skopeo"):
                verb = pos[0] if pos else ""
                if verb in ("push", "rm", "rmi", "run", "compose", "login", "tag"):
                    self.state("%s %s" % (prog, " ".join(args[:4])), host)
                for a in pos[1:]:
                    m = re.match(r"^([\w-]+(?:\.[\w-]+)+(?::\d+)?|localhost:\d+)/", a)
                    if m:
                        self.add("hosts", m.group(1))
            elif prog in ("rm", "rmdir"):
                if host or not all(scratch(short(self.abspath(a, cur))) for a in pos):
                    self.state("rm " + " ".join(short(a) for a in args[:4]), host)
            elif prog in ("tee",) and not host:
                for a in pos:
                    self.wrote(self.abspath(a, cur))
            elif prog in ("cp", "mv", "install") and len(pos) >= 2 and not host:
                self.wrote(self.abspath(pos[-1], cur))
            elif prog == "sed" and any(a.startswith("-i") for a in args) and len(pos) >= 2 and not host:
                self.wrote(self.abspath(pos[-1], cur))
            elif prog in ("apt", "apt-get", "dnf", "yum", "pip", "pip3", "npm") and set(pos) & {"install", "remove", "purge"}:
                self.state("%s %s" % (prog, " ".join(args[:4])), host)
            elif prog == "systemctl" and set(pos) & {"restart", "stop", "start", "disable", "enable", "reload"}:
                self.state("systemctl " + " ".join(args[:3]), host)
            elif prog == "curl" and re.search(r"(^|\s)(-X\s*(POST|PUT|DELETE|PATCH)|-d|--data\S*|-F|-T)(\s|$)", " ".join(args)):
                urls = [short(a.split("?")[0]) for a in args if "://" in a]
                self.state("curl write " + " ".join(urls)[:60], host)
            elif prog in ("bash", "sh") and "-c" in args and depth < 3:
                i = args.index("-c")
                if i + 1 < len(args):
                    repos += self.shell(args[i + 1], cur, host, depth + 1)

            # scripts run by path: they often hide the real target
            script = argv[1] if prog in ("bash", "sh", "python3", "python") and args else argv[0]
            if re.search(r"^[~$./\w-]*/[\w.-]+\.(sh|py)$", script) and "/scratchpad" not in script:
                self.add("scripts", short(self.abspath(script, cur)) if not host else script)

            if prog in ("cat", "sed", "head", "tail", "less", "awk", "grep", "rg", "bat", "wc"):
                how = "grep only" if prog in ("grep", "rg", "wc") else (
                    "part" if prog in ("sed", "head", "tail", "awk") else "read")
                for a in pos:
                    if ">" not in a and not a.startswith("$("):
                        self.rule(self.abspath(a, cur), how)
        for m in URL_RX.finditer(plain):
            host_name = self.expand(m.group(1)).rstrip(".")
            if "$" not in host_name:
                self.add("hosts", host_name)
        for m in DOMAIN_RX.finditer(plain):
            self.add("hosts", m.group(1))
        return repos

    def expand(self, a):
        return re.sub(r"\$\{?([A-Za-z_]\w*)\}?", lambda m: self.vars.get(m.group(1), m.group(0)), a)

    def ssh(self, args, depth):
        i = 0
        while i < len(args) and args[i].startswith("-"):
            i += 2 if re.match(r"^-[bcDEeFIiJLlmOopQRSWw]$", args[i]) else 1
        if i < len(args):
            target = args[i]
            self.add("remote", "ssh " + target)
            if i + 1 < len(args) and depth < 3:
                self.shell(" ".join(args[i + 1:]), "", target, depth + 1)

    def tmux(self, args, depth):
        pos, skip = [], False
        for a in args:
            if skip:
                skip = False
            elif a in ("--history", "--timeout", "--lines", "--actor"):
                skip = True
            elif not a.startswith("-") and not re.match(r"\d*[<>]", a):
                pos.append(a)
        if len(pos) < 2 or pos[0] not in ("create", "send", "screen", "status", "run", "attach", "wait"):
            return
        name = pos[1]
        self.add("remote", "shared-terminal " + name)
        if pos[0] in ("send", "run") and len(pos) > 2 and depth < 3:
            self.shell(" ".join(pos[2:]), "", self.sessions.get(name, name), depth + 1)

    def kubectl(self, prog, args, host):
        ctx = ns = ""
        verbs = []
        i = 0
        while i < len(args):
            a = args[i]
            m = re.match(r"^(--context|--kube-context|--namespace|-n|--kubeconfig)(?:=(.*))?$", a)
            if m:
                v = m.group(2) if m.group(2) is not None else (args[i + 1] if i + 1 < len(args) else "")
                i += 1 if m.group(2) is not None else 2
                if "context" in m.group(1):
                    ctx = v
                elif m.group(1) == "--kubeconfig":
                    self.add("kube", "kubeconfig=" + short(v))
                else:
                    ns = v
                continue
            if a in ("-A", "--all-namespaces"):
                ns = "ALL"
            elif not a.startswith("-"):
                verbs.append(a)
            i += 1
        if verbs[:2] == ["config", "use-context"] and len(verbs) > 2:
            ctx = verbs[2]
        desc = " ".join(x for x in (ctx and "ctx=" + ctx, ns and "ns=" + ns, host and "on=" + host) if x)
        self.add("kube", desc or "(default context/namespace)")
        if verbs and (verbs[0] in ("apply", "delete", "replace", "patch", "scale", "edit", "create", "drain",
                                   "cordon", "label", "annotate", "install", "upgrade", "uninstall")
                      or verbs[:2] in (["rollout", "restart"], ["rollout", "undo"])):
            self.state("%s %s %s" % (prog, " ".join(verbs[:3]), desc))

    # ---- tool calls ----
    def tool(self, name, inp):
        repos = []
        if name == "Bash":
            repos = self.shell(inp.get("command", ""), self.cwd)
        elif name == "Read":
            p = inp.get("file_path", "")
            self.rule(p, "part" if inp.get("limit") or inp.get("offset") else "read")
        elif name in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
            self.wrote(inp.get("file_path") or inp.get("notebook_path", ""))
        elif name == "Grep":
            self.rule(inp.get("path", ""), "grep only")
        elif name == "Skill":
            self.add("rules", "skill:" + inp.get("skill", ""), "read")
        elif name == "WebFetch":
            for m in URL_RX.finditer(inp.get("url", "")):
                self.add("hosts", m.group(1))
        elif name.startswith("mcp__"):
            self.add("remote", "mcp " + name.split("__")[1])
            for m in URL_RX.finditer(json.dumps(inp)):
                self.add("hosts", m.group(1))
        return repos

def text_of(content):
    if isinstance(content, str):
        return content
    return "\n".join(b.get("text", "") for b in content or [] if isinstance(b, dict) and b.get("type") == "text")

def read(path, until, before):
    p = Panel()
    pending = {}
    cwds = []
    with open(path, errors="replace") as fh:
        for line in fh:
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if d.get("isSidechain") or d.get("type") not in ("user", "assistant"):
                continue
            content = (d.get("message") or {}).get("content")
            if d["type"] == "user":
                results = [b for b in content if isinstance(b, dict) and b.get("type") == "tool_result"] \
                    if isinstance(content, list) else []
                if not results:
                    s = text_of(content)
                    m = re.match(r"Base directory for this skill: (\S+)", s)
                    if m:
                        p.add("rules", "skill:" + os.path.basename(m.group(1)), "read")
                    elif s and not d.get("isMeta") and not s.startswith("<"):
                        n = p.turn + 1
                        if (before is not None and n >= before) or (until is not None and n > until):
                            break
                        p.turn = n
            if d.get("cwd"):
                p.cwd = d["cwd"]
                if not cwds or cwds[-1][0] != p.cwd:
                    cwds.append((p.cwd, p.call, p.turn))
                if d.get("gitBranch") not in (None, "", "HEAD"):
                    p.branch(p.cwd, d["gitBranch"], "harness")
            if not isinstance(content, list):
                continue
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_use":
                    p.call += 1
                    inp = b.get("input") or {}
                    repos = p.tool(b.get("name", ""), inp)
                    pending[b.get("id")] = [(r, inp.get("command", "")) for r in repos]
                elif b.get("type") == "tool_result":
                    repos = pending.pop(b.get("tool_use_id"), None)
                    if repos:
                        c = b.get("content")
                        out = c if isinstance(c, str) else text_of(c)
                        # one command often visits one repo; attribute output to the last one
                        p.git_result(repos[-1][0], out, repos[-1][1])
    return p, cwds

def tag(p, it):
    new = "*" if it["turn"] == p.turn else ""
    return "%s[#%d T%d]" % (new, it["call"], it["turn"])

def pack(p, label, entries, lines):
    """entries: list of strings. Fill at most `lines` lines; say what was dropped."""
    out, cur = [], "  " + label + ": "
    for i, e in enumerate(entries):
        e = mask(e)[:WIDTH - 30]
        if len(cur) + len(e) > WIDTH and not cur.endswith(": "):
            if len(out) == lines - 1:
                cur += " +%d more" % (len(entries) - i)
                break
            out.append(cur)
            cur = "    "
        cur += ("" if cur.endswith(": ") or cur == "    " else "; ") + e
    out.append(cur)
    return out

def select(items, n):
    """Too many items: keep the first few and the newest, keep first-seen order."""
    keys = list(items)
    if len(keys) <= n:
        return keys, 0
    head = keys[: n // 2]
    tail = sorted(keys[n // 2:], key=lambda k: items[k]["call"])[-(n - n // 2):]
    return head + tail, len(keys) - n

def render(p, cwds):
    g = p.groups
    out = ["INPUTS PANEL  (through turn %d, tool call %d; [#call Tturn] = first seen; * = new this turn)"
           % (p.turn, p.call)]

    def section(title, rows):
        if rows:
            out.append(title)
            out.extend(rows)

    def listing(label, group, lines, limit, fmt=lambda k, it: k):
        items = g.get(group, {})
        if not items:
            return []
        keys, dropped = select(items, limit)
        entries = ["%s %s" % (fmt(k, items[k]), tag(p, items[k])) for k in keys]
        if dropped:
            entries.insert(0, "(%d of %d hidden)" % (dropped, len(items)))
        return pack(p, label, entries, lines)

    where = ["%s [#%d T%d]" % (short(c), n, t) for c, n, t in cwds[-3:]]
    rows = pack(p, "cwd", where or ["?"], 1)
    rows += listing("cd into", "dirs", 1, 5)
    section("WHERE", rows)

    rows = []
    repos = [k[4:] for k in g if k.startswith("git:")]
    repos.sort(key=lambda r: -max(i["last"] for i in g["git:" + r].values()))
    for r in repos[:3]:
        seen = g["git:" + r]
        newest = max(seen, key=lambda k: seen[k]["last"])
        rows += listing(r + " branch", "git:" + r, 1, 5,
                        lambda k, it, newest=newest, seen=seen: k + (" (latest)" if k == newest and len(seen) > 1 else ""))
    others = [r for r in g.get("repos", {}) if r not in repos]
    if others or len(repos) > 3:
        rows += pack(p, "other repos (branch never shown)", others + repos[3:] or ["-"], 1)
    rows += listing("push target", "push", 1, 4, lambda k, it: "%s (%s)" % (k, os.path.basename(it["note"])))
    rows += listing("tags made", "tags", 1, 6)
    rows += listing("refs compared/fetched", "refs", 1, 6, lambda k, it: "%s (%s)" % (k, os.path.basename(it["note"])))
    section("GIT", rows)

    rows = listing("remote", "remote", 2, 10) + listing("kubernetes", "kube", 1, 6)
    rows += listing("named targets (flag values)", "targets", 1, 8)
    rows += listing("registries/hosts", "hosts", 2, 14)
    rows += listing("scripts run (targets may hide inside)", "scripts", 1, 6,
                    lambda k, it: "/".join(k.split("/")[-2:]))
    section("REMOTE", rows)

    rules = g.get("rules", {})
    rows = []
    if rules:
        def parts(k, it):
            s = k if k.startswith("skill:") else "/".join(k.split("/")[-3:])
            return s + ("" if it["note"] == "read" else " (%s)" % it["note"])
        rows = listing("read", "rules", 3, 12, parts)
    else:
        rows = ["  NONE - no README/CONTRIBUTING/CLAUDE/runbook/skill/memory file read"]
    # repos changed without any of their own rule files having been read
    changed = {k.rsplit(" @", 1)[1] for k in g.get("state", {}) if " @" in k}
    changed |= {os.path.basename(r) for r in g.get("repos", {})
                for f in g.get("files", {}) if f.startswith(r + "/")}
    silent = sorted(r for r in g.get("repos", {}) if os.path.basename(r) in changed and not scratch(r)
                    and not any(k.startswith(r + "/") and v["note"] != "grep only" for k, v in rules.items()))
    if silent:
        rows += pack(p, "CHANGED but none of its own docs read", silent, 1)
    section("RULES AND NOTES", rows)

    rows = listing("files", "files", 2, 8, lambda k, it: "/".join(k.split("/")[-3:]))
    if g.get("scratch"):
        rows.append("  (+%d scratch files not listed)" % len(g["scratch"]))
    section("FILES WRITTEN", rows)

    state = g.get("state", {})
    rows = []
    if state:
        loud = {k: v for k, v in state.items()
                if re.match(r"(git (push|tag|commit|reset|worktree)|kubectl (apply|delete|replace)|sudo|docker push)", k)}
        rest = {k: v for k, v in state.items() if k not in loud}
        for label, items, n, lim in (("commit/push/tag/sudo/apply", loud, 2, 10), ("other", rest, 1, 5)):
            if items:
                g["_tmp"] = items
                rows += listing(label, "_tmp", n, lim,
                                lambda k, it: k + (" x%d" % it["n"] if it["n"] > 1 else ""))
    section("STATE-CHANGING", rows)

    # hard cap: drop continuation lines from the bottom up
    while len(out) > MAX_LINES:
        for i in range(len(out) - 1, 0, -1):
            if out[i].startswith("    "):
                del out[i]
                out[i - 1] += " ..."
                break
        else:
            out = out[:MAX_LINES - 1] + ["  (truncated)"]
    return "\n".join(out)

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("transcript")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--until-turn", type=int)
    g.add_argument("--before-turn", type=int)
    a = ap.parse_args()
    print(render(*read(a.transcript, a.until_turn, a.before_turn)))

if __name__ == "__main__":
    main()
