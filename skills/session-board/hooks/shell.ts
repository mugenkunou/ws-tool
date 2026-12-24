import type { RuleHow, TargetKind } from '../types'
import { clip, mask, maskArgs } from './mask'
import { NO_RULES } from './rules'
import type { Rules } from './rules'

/** What one shell command says about where the agent works and what it did. */
export type Fact =
  | { is: 'target'; kind: TargetKind; name: string }
  /** A local folder that commands ran in. */
  | { is: 'folder'; dir: string }
  | { is: 'context'; host: string; name: string }
  | { is: 'repo'; dir: string; isLocal: boolean }
  | { is: 'branch'; dir: string; name: string }
  | { is: 'rule'; path: string; how: RuleHow }
  | { is: 'wrote'; path: string }
  | {
      is: 'check'
      label: string
      isExitHidden: boolean
      isAlone: boolean
      isHttp: boolean
      /** Where it ran, for a local one. */
      dir?: string
      /** The files a one-file checker (`bash -n x.sh`) looked at: it vouches for no other. */
      only?: string[]
    }
  | {
      is: 'change'
      label: string
      isShared: boolean
      isExitHidden: boolean
      isAlone: boolean
      /** Sent to a shared terminal: this call's output says nothing of it. */
      isUnseen: boolean
      dir?: string
    }
  /** An HTTP request. `times` is null in a loop whose length is not readable. */
  | { is: 'request'; host: string; times: number | null; isLoop: boolean }
  /** A wait: `sleep`, or `timeout` (then no longer than `ms`). */
  | { is: 'wait'; ms: number | null; isAtMost: boolean }

/** One `for`, `while` or `until` around a command. */
type Loop = { times: number | null }

type Command = {
  argv: string[]
  writes: string[]
  /** The separators between this command and the next: `&&`, `|`, `;`. */
  after: string
  heredoc?: string
  loops: Loop[]
}

type Place = {
  cwd: string
  host: string
  depth: number
  isExitHidden: boolean
  isAlone: boolean
  isUnseen: boolean
  loops: Loop[]
}

const base = (path: string) => path.replace(/\/+$/, '').split('/').pop() ?? path
const isOpaque = (word: string) => /[$`]/.test(word)

let knownHome = ''
export const setHome = (path: string) => {
  knownHome = path
}
let rules = NO_RULES
export const setRules = (found: Rules) => {
  rules = found
}
export const homeOf = (cwd: string) =>
  knownHome || (/^\/(?:home|Users)\/[^/]+|^\/root/.exec(cwd)?.[0] ?? '')

export const join = (from: string, path: string): string => {
  const home = homeOf(from)
  let whole = path
  if (home !== '') {
    whole = whole.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?/, home)
  }
  if (!/^[/~$`]/.test(whole)) {
    whole = `${from}/${whole}`
  }
  const parts: string[] = []
  for (const part of whole.split('/')) {
    if (part === '..') {
      parts.pop()
    } else if (part !== '' && part !== '.') {
      parts.push(part)
    }
  }

  return (whole.startsWith('/') ? '/' : '') + parts.join('/')
}

/** Throwaway places; but a session that works in one means its own folder. */
export const isScratch = (path: string, cwd = '') =>
  !(cwd !== '' && (path === cwd || path.startsWith(`${cwd}/`) || cwd.startsWith(`${path}/`))) &&
  /^\/(?:var\/)?tmp(?:\/|$)|^\/dev\/|^\/proc\/|\/scratchpad\/|^(?:~|\/(?:home|Users)\/[^/]+)\/tmp(?:\/|$)/.test(path)

const RULE_FILE =
  /(?:^|\/)(?:readme|contributing|claude|agents|wisdom|handbook|runbooks?|style(?:guide)?|conventions|principles|guidelines|skill|memory|backlog)[\w.-]*\.(?:md|txt|rst|adoc)$|(?:^|\/)README$|(?:^|\/)(?:runbooks?|skills|memory)\/(?:[^/]+\/)?[^/]+\.(?:md|txt)$/i

export const isRule = (path: string) => RULE_FILE.test(path) && !/[*?$`]/.test(path)

const URL = /\b(?:https?|git|ssh|oci|docker|wss?):\/\/(?:[^/\s'"@]*@)?([A-Za-z0-9.-]+(?::\d+)?)/g

export const hostsIn = (text: string): string[] =>
  [...text.matchAll(URL)]
    .map(found => (found[1] ?? '').replace(/\.$/, ''))
    .filter(name => /\.|localhost/.test(name))

const DOMAIN =
  /^(?:[\w.-]+@)?((?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}(?::\d+)?|(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?|localhost:\d+)(?=[/:]|$)/i

// ---- text to commands ----

const cutHeredocs = (text: string): { text: string; bodies: string[] } => {
  const bodies: string[] = []
  const lines: string[] = []
  const open: { end: string; at: number }[] = []
  for (const line of text.split('\n')) {
    const current = open[0]
    if (current !== undefined) {
      if (line.trim() === current.end) {
        open.shift()
      } else {
        bodies[current.at] += `${line}\n`
      }
      continue
    }
    lines.push(
      line.replace(/(?<!<)<<-?\s*(['"]?)([A-Za-z_]\w*)\1/g, (_, _quote, end: string) => {
        open.push({ end, at: bodies.length })
        bodies.push('')

        return ` \u0001${bodies.length - 1} `
      }),
    )
  }

  return { text: lines.join('\n'), bodies }
}

const BEFORE_LOOP = new Set(['do', 'then', 'else', '{', '!', 'time'])
const seqTimes = (words: string[]): number | null => {
  const ends = words.map(Number)
  if (ends.length === 0 || ends.length > 3 || ends.some(one => !Number.isFinite(one))) {
    return null
  }
  const [from, step, to] = ends.length === 1 ? [1, 1, ends[0]] : ends.length === 2 ? [ends[0], 1, ends[1]] : ends

  return Math.max(0, Math.floor(((to ?? 0) - (from ?? 0)) / (step || 1)) + 1)
}
/** How often a `for` runs, as far as its words tell. */
const forTimes = (argv: string[]): number | null => {
  const words = argv.slice(argv.indexOf('in') + 1)
  if (!argv.includes('in')) {
    return null
  }
  const seq = /`seq ([\d ]+)`/.exec(words.join(' '))?.[1]
  if (seq !== undefined) {
    return seqTimes(seq.trim().split(/ +/))
  }
  if (words.some(word => /[$`*]/.test(word))) {
    return null
  }

  return words.reduce((sum, word) => {
    const range = /^\{(\d+)\.\.(\d+)\}$/.exec(word)

    return sum + (range === null ? 1 : Math.abs(Number(range[2]) - Number(range[1])) + 1)
  }, 0)
}
/** All loops together; null where one of them cannot be told. */
const timesOf = (loops: Loop[]): number | null =>
  loops.reduce<number | null>((all, one) => (all === null || one.times === null ? null : all * one.times), 1)

/** A small shell reader: words, quotes, redirections and separators. */
export const split = (source: string): Command[] => {
  const { text, bodies } = cutHeredocs(source.replace(/\\\n/g, ' '))
  const commands: Command[] = []
  let argv: string[] = []
  let writes: string[] = []
  let heredoc: string | undefined
  let word: string | null = null
  let redirect: 'write' | 'skip' | null = null
  let loops: Loop[] = []

  const endWord = () => {
    if (word === null) {
      return
    }
    if (word.startsWith('\u0001')) {
      heredoc = bodies[Number(word.slice(1))]
    } else if (redirect === 'write') {
      writes.push(word)
      redirect = null
    } else if (redirect === 'skip') {
      redirect = null
    } else {
      argv.push(word)
    }
    word = null
  }
  const endCommand = (separator: string) => {
    endWord()
    redirect = null
    const last = commands.at(-1)
    while (['done', 'fi', '}', 'esac', ';;'].includes(argv[0] ?? '')) {
      if (argv.shift() === 'done') {
        loops = loops.slice(0, -1)
      }
    }
    if (argv.length > 0 || writes.length > 0) {
      const start = argv.findIndex(one => !BEFORE_LOOP.has(one))
      const inner = loops.at(-1)
      if (/^(?:for|while|until|select)$/.test(argv[start] ?? '')) {
        loops = [...loops, { times: argv[start] === 'for' ? forTimes(argv) : null }]
      } else if (argv[0] === 'seq' && inner !== undefined && last?.argv[0] === 'for' && last.argv.at(-1) === '$') {
        // for i in $(seq 30)
        inner.times = seqTimes(argv.slice(1))
      }
      commands.push({ argv, writes, after: separator, heredoc, loops })
    } else if (last !== undefined) {
      last.after += separator
    }
    argv = []
    writes = []
    heredoc = undefined
  }

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? ''
    const next = text[i + 1] ?? ''
    if (char === "'") {
      const end = text.indexOf("'", i + 1)
      const stop = end === -1 ? text.length : end
      word = (word ?? '') + text.slice(i + 1, stop)
      i = stop
    } else if (char === '"') {
      word ??= ''
      for (i += 1; i < text.length && text[i] !== '"'; i += 1) {
        if (text[i] === '\\' && /["\\$`]/.test(text[i + 1] ?? '')) {
          i += 1
        }
        word += text[i] ?? ''
      }
    } else if (char === '\\') {
      word = (word ?? '') + next
      i += 1
    } else if (char === '#' && word === null) {
      const end = text.indexOf('\n', i)
      i = (end === -1 ? text.length : end) - 1
    } else if (char === ' ' || char === '\t' || char === '\r') {
      endWord()
    } else if ((char === '>' || char === '<') && next === '(') {
      endWord()
    } else if (char === '>' || char === '<' || (char === '&' && next === '>')) {
      // A bare file-descriptor number belongs to the redirection.
      if (word !== null && /^\d$/.test(word)) {
        word = null
      }
      endWord()
      const rest = /^(?:&>>?|>>?&|>>|>\||>|<<<|<&|<)/.exec(text.slice(i))?.[0] ?? char
      i += rest.length - 1
      redirect = rest.startsWith('<') || rest.endsWith('>&') ? 'skip' : 'write'
      if (rest.endsWith('>&') && !/^\s*[\d-]/.test(text.slice(i + 1))) {
        redirect = 'write'
      }
    } else if (/[;&|()\n]/.test(char)) {
      const run = /^(?:&&|\|\||\|&|;;|[;&|()\n])/.exec(text.slice(i))?.[0] ?? char
      endCommand(run)
      i += run.length - 1
    } else {
      word = (word ?? '') + char
    }
  }
  endCommand('')

  return commands
}

// ---- commands to facts ----

const LEADERS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time', 'nohup', 'exec', 'command', 'nice'])
const QUIET = new Set(['cd', 'export', 'set', 'echo', 'printf', 'true', 'source', '.', 'pwd', 'date', 'sleep', 'unset'])
const NO_COMMAND = new Set(['for', 'case', 'select', 'function', '[[', '[', 'test', 'declare', 'local'])

/** Whether later commands or a pipe replace this command's exit code. */
const isExitLost = (commands: Command[], at: number): boolean => {
  const isStrict = commands
    .slice(0, at)
    .some(one => one.argv[0] === 'set' && /^-\w*e/.test(one.argv[1] ?? ''))
  const isPipefail = commands.slice(0, at).some(one => one.argv.includes('pipefail'))
  for (let i = at; i < commands.length; i += 1) {
    const after = (commands[i]?.after ?? '').replace(/[()]/g, '')
    if (i === commands.length - 1) {
      return /&$/.test(after.trim())
    }
    const isPipe = /^\|&?$/.test(after.trim())
    const isKept =
      after.trim() === '&&' ||
      (isStrict && /^[;\n]+$/.test(after)) ||
      (isPipe && isPipefail && /^(?:tee|tail|cat|head|grep)$/.test(commands[i + 1]?.argv[0] ?? ''))
    if (!isKept) {
      return true
    }
  }

  return false
}

/** Arguments that are no flag and no value of a flag that takes one. */
const plainArgs = (args: string[], valued: string): string[] => {
  const takes = new Set(valued.split(' '))
  const out: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    if (arg === '--') {
      return [...out, ...args.slice(i + 1)]
    }
    if (!arg.startsWith('-') || arg === '-') {
      out.push(arg)
    } else if (takes.has(arg)) {
      i += 1
    }
  }

  return out
}

// `session-check.sh` may check anything, so a name must start as a test's does.
const TEST_SCRIPT = /^(?:run[-_])?(?:(?:unit|e2e|smoke|integration|all)[-_])?(?:tests?|checks?|verify|lint|smoke|validate)(?:[-_.][\w.-]*)?$|[-_](?:tests?|e2e)$/i
const ONE_FILE = /^(?:shellcheck|yamllint|hadolint|markdownlint|visudo)$/
const TASKS = /^(?:test|tests|check|lint|build|verify|validate|typecheck|type-check|ci|e2e|unit)(?:[:_-].*)?$/i

const isCheck = (prog: string, args: string[]): boolean => {
  if (args.some(arg => /^(?:--version|--help|-h|-V|--collect-only|--list|--listTests)$/.test(arg))) {
    return false
  }
  const plain = plainArgs(args, '-C -f -j --prefix --filter -w --workspace -k -m -p')
  const [first = '', second = ''] = plain
  switch (prog) {
    case 'npx':
    case 'bunx':
    case 'uvx':
      return plain.length > 0 && isCheck(base(first), args.slice(args.indexOf(first) + 1))
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun':
    case 'deno':
      if (first === 'exec') {
        return isCheck(base(second), args.slice(args.indexOf(second) + 1))
      }

      return first === 'run' ? TASKS.test(second) : TASKS.test(first) || first === 't'
    case 'uv':
    case 'poetry':
    case 'pipenv':
    case 'bundle':
      return /^(?:run|exec)$/.test(first) && isCheck(base(second), args.slice(args.indexOf(second) + 1))
    case 'make':
    case 'gmake':
    case 'just':
    case 'task':
      if (args.includes('-n') || args.includes('--dry-run')) {
        return false
      }

      return plain.filter(arg => !arg.includes('=')).length === 0
        ? prog !== 'just' && prog !== 'task'
        : plain.some(arg => TASKS.test(arg))
    case 'go':
      return /^(?:test|build|vet)$/.test(first)
    case 'cargo':
      return /^(?:test|build|check|clippy|nextest)$/.test(first)
    case 'mvn':
    case 'mvnw':
    case 'gradle':
    case 'gradlew':
      return plain.some(arg => /(?:^|:)(?:test|build|verify|check|compile|package|assemble)$/.test(arg))
    case 'dotnet':
      return /^(?:test|build)$/.test(first)
    case 'python':
    case 'python3': {
      const module = args[args.indexOf('-m') + 1]
      if (args.includes('-m')) {
        return /^(?:pytest|unittest|py_compile|compileall|mypy|ruff|flake8|tox|nox)$/.test(module ?? '')
      }

      return /\.py$/.test(first) && TEST_SCRIPT.test(base(first).replace(/\.py$/, ''))
    }
    case 'node':
      return args.includes('--check') || args.includes('--test')
    case 'bash':
    case 'sh':
      return args[0] === '-n' || (/\.sh$/.test(first) && TEST_SCRIPT.test(base(first).replace(/\.sh$/, '')))
    case 'ruff':
      return first === 'check'
    case 'terraform':
    case 'tofu':
    case 'packer':
      return first === 'validate'
    case 'puppet':
      return first === 'parser'
    case 'helm':
      return first === 'lint'
    case 'docker':
    case 'podman':
      return first === 'build' || (first === 'buildx' && second === 'build') || (first === 'compose' && second === 'build')
    case 'cmake':
      return args.includes('--build')
    case 'nginx':
      return args.includes('-t')
    case 'claude':
      return first === 'plugin' && /^(?:validate|test)$/.test(second)
    case 'pytest':
    case 'py.test':
    case 'tox':
    case 'nox':
    case 'jest':
    case 'vitest':
    case 'mocha':
    case 'playwright':
    case 'tsc':
    case 'eslint':
    case 'flake8':
    case 'pylint':
    case 'mypy':
    case 'pyright':
    case 'shellcheck':
    case 'golangci-lint':
    case 'ansible-lint':
    case 'yamllint':
    case 'hadolint':
    case 'markdownlint':
    case 'kubeconform':
    case 'promtool':
    case 'visudo':
    case 'ctest':
    case 'phpunit':
    case 'rspec':
    case 'bats':
    case 'prove':
    case 'ninja':
      return true
    default:
      return TEST_SCRIPT.test(prog.replace(/\.(?:sh|py|js|ts)$/, '')) && !/^(?:test|check|lint|validate)$/.test(prog)
  }
}

const CURL_WRITE = /^(?:-d|--data.*|--json|-F|--form.*|-T|--upload-file)$|^-X?(?:POST|PUT|DELETE|PATCH)$/
const isCurlWrite = (args: string[]) =>
  args.some(
    (arg, i) =>
      CURL_WRITE.test(arg) ||
      /^--request=(?:POST|PUT|DELETE|PATCH)$/i.test(arg) ||
      ((arg === '-X' || arg === '--request') && /^(?:POST|PUT|DELETE|PATCH)$/i.test(args[i + 1] ?? '')),
  )
// Only a request to the thing itself: a local or private address, or a
// health-like path. Fetching a document is no check.
const PROBED =
  /\/\/(?:localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|[\w.-]+\.(?:local|internal|svc|test|lan)\b)|\/(?:health\w*|livez?|readyz?|ready|status|ping|version|metrics)(?:[/?]|$)/i

const BUCKET_HOST = /^[\w-]+\.(?:s3[\w.-]*\.amazonaws\.com|storage\.googleapis\.com)$/
const isBucketHost = (name: string) => BUCKET_HOST.test(name) || rules.bucketHosts.some(one => one.test(name))
const OBJECT = /^(?:pods?|po|deploy(?:ments?)?|sts|statefulsets?|ds|daemonsets?|svc|services?|jobs?|cj|cronjobs?|cm|configmaps?|ing(?:ress)?)\/[\w.-]+$/

/** Registries and buckets that a remote command's output names, each once. */
export const placesIn = (output: string): { kind: 'service' | 'bucket'; name: string }[] => {
  const text = output.slice(0, 200_000)
  const names = (pattern: RegExp) => [...new Set([...text.matchAll(pattern)].map(found => found[1] ?? ''))]
  const HOST = '((?:[a-z0-9][a-z0-9-]*\\.)+[a-z]{2,}(?::\\d+)?)'

  return [
    ...[...new Set([...names(new RegExp(`https?://${HOST}/v2/`, 'g')), ...names(new RegExp(`(?<![\\w./-])${HOST}/[\\w./-]+:[\\w][\\w.-]*`, 'g'))])]
      .slice(0, 2)
      .map(name => ({ kind: 'service' as const, name })),
    ...names(/(?<![\w.-])([\w-]+\.[a-z][\w.-]*[a-z])(?![\w-])/g)
      .filter(name => isBucketHost(name))
      .slice(0, 4)
      .map(name => ({ kind: 'bucket' as const, name })),
  ]
}

const HTTP = new Set(['curl', 'wget', 'http', 'https', 'xh', 'hey', 'ab', 'wrk'])
/** Made to send many requests: one call of it is a burst. */
const LOAD = new Set(['hey', 'ab', 'wrk'])
const LOOPBACK = /^(?:localhost|127\.|0\.0\.0\.0|\[::1\])/
const HTTP_VALUED = '-x --proxy -e -o -H --header -c -b -A -w -m -D -d --data --data-raw --data-binary -X --request -u -F -T --max-time --connect-timeout --retry --retry-delay --noproxy --resolve --cacert --cert --key --output'

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }
const spanOf = (words: string[]): number | null => {
  const spans = words.map(word => /^(\d*\.?\d+)([smhd]?)$/.exec(word))

  return spans.length === 0 || spans.includes(null)
    ? null
    : spans.reduce((sum, one) => sum + Number(one?.[1]) * (UNITS[one?.[2] || 's'] ?? 0), 0)
}

/** A look as root changes nothing. */
const isLook = (words: string[]): boolean => {
  const [prog = '', ...rest] = words
  const verb = rest.find(word => !word.startsWith('-')) ?? ''
  switch (base(prog)) {
    case 'cat': case 'ls': case 'head': case 'tail': case 'less': case 'grep': case 'journalctl': case 'dmesg': case 'ss':
    case 'netstat': case 'lsof': case 'ps': case 'df': case 'du': case 'stat': case 'wc': case 'test': case 'curl': case 'wget':
      return true
    case 'find':
      return !rest.some(word => /^-(?:delete|exec|execdir|ok)$/.test(word))
    case 'systemctl': case 'service':
      return /^(?:status|show|cat|is-active|is-enabled|is-failed|list-\S+)$/.test(verb) || rest.at(-1) === 'status'
    case 'docker': case 'podman':
      return /^(?:ps|logs|inspect|images|stats|top|version|info|exec)$/.test(verb)
    case 'kubectl': case 'k':
      return /^(?:get|describe|logs|top|version|exec)$/.test(verb)
    default:
      return false
  }
}

const NETWORK = new Set(['curl', 'wget', 'docker', 'podman', 'crane', 'skopeo', 'oras', 'ping', 'dig', 'nslookup', 'host', 'nc', 'telnet', 'openssl', 'ssh-keyscan', 'glab', 'gh'])
const TEXTUAL = new Set(['echo', 'printf', 'grep', 'rg', 'sed', 'awk', 'cat', 'jq', 'git'])
const READERS: Record<string, RuleHow> = { cat: 'read', less: 'read', bat: 'read', more: 'read', sed: 'part', head: 'part', tail: 'part', awk: 'part', grep: 'searched', rg: 'searched' }

export const readShell = (source: string, cwd: string): Fact[] => {
  const facts: Fact[] = []
  const vars = new Map<string, string>()

  const target = (kind: TargetKind, name: string) => {
    if (name !== '' && !isOpaque(name) && !/[{}*<>]/.test(name)) {
      facts.push({ is: 'target', kind, name: clip(mask(name), 60) })
    }
  }
  const request = (host: string, place: Place, loops: Loop[], isMany = false) => {
    const isOwn = LOOPBACK.test(host)
    if (isOwn && place.host === '') {
      return
    }
    facts.push({
      is: 'request',
      host: isOwn ? place.host : isOpaque(host) || host === '' ? 'an address in a variable' : clip(mask(host), 50),
      times: isMany ? null : timesOf(loops),
      isLoop: isMany || loops.length > 0,
    })
  }
  const requests = (prog: string, args: string[], place: Place, loops: Loop[]) => {
    const plain = plainArgs(args, HTTP_VALUED + (prog === 'wget' ? ' -O' : ''))
    const urls = plain.filter(arg => arg.includes('://'))
    // Without a scheme, the first word that can be an address is the address.
    const hosts = (urls.length > 0 ? urls : plain.filter(arg => isOpaque(arg) || DOMAIN.test(arg)).slice(0, 1)).map(
      arg => hostsIn(arg)[0] ?? (isOpaque(arg) ? '$' : (DOMAIN.exec(arg)?.[1] ?? '$')),
    )
    hosts.forEach(host => request(host, place, loops, LOAD.has(prog)))
  }
  const expand = (word: string) =>
    word.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (whole, name: string) => vars.get(name) ?? whole)

  const walk = (script: string, place: Place): void => {
    const commands = split(script)
    const working = commands.filter(one => !QUIET.has(one.argv[0] ?? ''))
    let dir = place.cwd

    commands.forEach((command, at) => {
      const isExitHidden = place.isExitHidden || isExitLost(commands, at)
      const isAlone = place.isAlone && working.length <= 1
      const { host } = place
      const loops = [...place.loops, ...command.loops]
      const on = host === '' ? '' : `${host}: `
      const change = (label: string, isShared = false, where?: string) =>
        facts.push({
          is: 'change',
          label: clip(mask(on + label), 90),
          isShared: isShared || host !== '',
          isExitHidden,
          isAlone,
          isUnseen: place.isUnseen,
          ...(where === undefined ? {} : { dir: where }),
        })
      const wrote = (path: string) => {
        if (host === '' && !isOpaque(path) && !/[*?{]|^&|^-/.test(path) && path !== '') {
          const whole = join(dir, path)
          if (!isScratch(whole, cwd) && !isOpaque(whole)) {
            facts.push({ is: 'wrote', path: whole })
          }
        }
      }

      // `k="kubectl -n web"; $k get pods`: a command kept in a variable.
      const start = command.argv.findIndex(word => !LEADERS.has(word))
      let argv = maskArgs(
        command.argv.flatMap((word, i) => {
          const whole = expand(word)

          return i === start && /^\$\{?\w+\}?$/.test(word) && !isOpaque(whole) ? whole.trim().split(/\s+/) : [whole]
        }),
      )
      for (;;) {
        const word = argv[0]
        const assigned = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(word ?? '')
        if (assigned !== null) {
          if (isOpaque(assigned[2] ?? '')) {
            vars.delete(assigned[1] ?? '')
          } else {
            vars.set(assigned[1] ?? '', assigned[2] ?? '')
          }
          argv = argv.slice(1)
        } else if (word === 'export' || word === 'env' || (word !== undefined && LEADERS.has(word))) {
          argv = argv.slice(1)
        } else if (word === 'timeout') {
          const rest = argv.slice(1)
          while (rest[0]?.startsWith('-')) {
            rest.splice(0, /^-[ks]$/.test(rest[0]) ? 2 : 1)
          }
          if (!place.isUnseen) {
            facts.push({ is: 'wait', ms: spanOf(rest.slice(0, 1)), isAtMost: true })
          }
          argv = rest.slice(1)
        } else if (word === 'sshpass') {
          const rest = argv.slice(1)
          while (rest[0]?.startsWith('-')) {
            rest.splice(0, /^-[pfdP]$/.test(rest[0]) ? 2 : 1)
          }
          argv = rest
        } else {
          break
        }
      }
      const isTool = isCheck(base(argv[0] ?? ''), argv.slice(1))
      for (const path of command.writes) {
        // What a check prints into a file, and logs, are no edits.
        if (!isTool && !/\.(?:log|out|err|pid|tmp)$/.test(path)) {
          wrote(path)
        }
      }
      if (argv.length === 0 || NO_COMMAND.has(argv[0] ?? '') || isOpaque(argv[0] ?? '')) {
        return
      }

      let isSudo = false
      if (argv[0] === 'sudo') {
        const rest = argv.slice(1)
        while (rest[0]?.startsWith('-')) {
          rest.splice(0, /^-[ugpCh]$/.test(rest[0]) ? 2 : 1)
        }
        if (rest.length === 0 || /^(?:true|echo|id|whoami)$/.test(rest[0] ?? '')) {
          return
        }
        if (!isLook(rest)) {
          change(`sudo ${rest.slice(0, 6).join(' ')}`)
          isSudo = true
        }
        argv = rest
      }
      // Under sudo the one `sudo …` entry already says it.
      const did = (label: string, isShared = false, where?: string) => {
        if (!isSudo) {
          change(label, isShared, where)
        }
      }

      const prog = base(argv[0] ?? '')
      const args = argv.slice(1)
      const plain = args.filter(arg => !arg.startsWith('-'))
      const deeper = (inner: string, change: Partial<Place>) => {
        if (place.depth < 3) {
          walk(inner, { cwd: dir, host, depth: place.depth + 1, isExitHidden, isAlone, isUnseen: place.isUnseen, loops, ...change })
        }
      }
      const check = (isHttp = false) =>
        facts.push({
          is: 'check',
          label: clip(mask(`${on}${prog} ${args.join(' ')}`), 60),
          isExitHidden,
          isAlone,
          isHttp,
          ...(host === '' && !isOpaque(dir) ? { dir } : {}),
          ...(host === '' &&
          (ONE_FILE.test(prog) ||
            (/^(?:bash|sh)$/.test(prog) && args[0] === '-n') ||
            (prog === 'node' && args.includes('--check')) ||
            args.includes('py_compile'))
            ? { only: plain.map(arg => join(dir, arg)) }
            : {}),
        })

      if (isCheck(prog, args)) {
        check()
      }

      if (!/^(?:kubectl|k|helm|git|grep|rg|echo|printf)$/.test(prog)) {
        args.forEach((arg, i) => {
          const flag =
            /^--(group|dcs?|cluster|env|environment|region|zone|profile|account|tenant|project|bucket|namespace|context|service)(?:=(.*))?$/.exec(
              arg,
            )
          const value = flag?.[2] ?? args[i + 1] ?? ''
          if (flag !== null && value !== '' && !value.startsWith('-')) {
            target(flag[1] === 'bucket' ? 'bucket' : 'flag', flag[1] === 'bucket' ? value : `${flag[1]}=${value}`)
          }
        })
      }
      if (!TEXTUAL.has(prog)) {
        args.flatMap(arg => hostsIn(arg)).forEach(name => target(isBucketHost(name) ? 'bucket' : 'service', name))
        args.forEach(arg => target('bucket', /^(?:s3|gs):\/\/([\w.-]+)/.exec(arg)?.[1] ?? ''))
        // The person's own scripts: `list.sh …` and `bash scripts/list.sh …` alike.
        const words = [argv[0] ?? '', ...plain]
        for (const rule of rules.commands) {
          const at = words.findIndex(word => rule.command.test(base(word)))
          if (at !== -1) {
            target(rule.kind, words[at + rule.arg] ?? '')
          }
        }
      }
      if (HTTP.has(prog)) {
        requests(prog, args, place, loops)
      } else if (/^(?:xargs|watch|parallel)$/.test(prog)) {
        const many = [...loops, { times: null }]
        const at = args.findIndex(arg => HTTP.has(base(arg)))
        const c = args.findIndex(arg => /^-\w*c$/.test(arg))
        if (at !== -1) {
          requests(base(args[at] ?? ''), args.slice(at + 1), place, many)
        } else if (prog === 'watch' && plain.length > 0) {
          deeper(plain.at(-1) ?? '', { loops: many })
        } else if (c !== -1) {
          deeper(args[c + 1] ?? '', { loops: many })
        }
      } else if (/^(?:python[\d.]*|node|ruby)$/.test(prog)) {
        const c = args.findIndex(arg => arg === '-c' || arg === '-e')
        const code = command.heredoc ?? (c === -1 ? '' : (args[c + 1] ?? ''))
        if (/\b(?:requests|httpx|urllib|urlopen|http\.client|aiohttp|fetch|axios)\b/.test(code)) {
          const isLoop = /\b(?:for|while)\b/.test(code)
          const range = /\brange\((\d+)\)/.exec(code)?.[1]
          const many = isLoop ? [...loops, { times: range === undefined ? null : Number(range) }] : loops
          new Set(hostsIn(code)).forEach(name => request(name, place, many))
        }
      }
      if (NETWORK.has(prog)) {
        for (const arg of plain) {
          const name = DOMAIN.exec(arg)?.[1]
          // `docker run -v a.b:/c` and file names are no hosts.
          const isImage = arg.includes('/') || /^(?:ping|dig|nslookup|host|nc|telnet|ssh-keyscan)$/.test(prog)
          if (name !== undefined && isImage && !/\.(?:json|ya?ml|sh|txt|md|html?|tar|t?gz|zip|crt|pem|key|out|log)$/i.test(name)) {
            target('service', name)
          }
        }
      }
      const how = READERS[prog]
      if (how !== undefined && host === '') {
        for (const arg of plain) {
          const path = join(dir, arg)
          if (isRule(path)) {
            facts.push({ is: 'rule', path, how })
          }
        }
      }

      switch (prog) {
        case 'sleep': {
          const ms = spanOf(args)
          const times = timesOf(loops)
          if (!place.isUnseen) {
            facts.push({ is: 'wait', ms: ms === null || times === null ? null : ms * times, isAtMost: false })
          }
          break
        }
        case 'cd':
          if (plain[0] !== undefined) {
            dir = isOpaque(plain[0]) ? '$' : host === '' ? join(dir, plain[0]) : plain[0]
            if (host === '' && !isOpaque(dir) && !isScratch(dir, cwd)) {
              facts.push({ is: 'folder', dir })
            }
          }
          break
        case 'git':
          readGit(args, dir, host, did)
          break
        case 'ssh': {
          let i = 0
          while (args[i]?.startsWith('-')) {
            i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[i] ?? '') ? 2 : 1
          }
          const name = args[i]
          if (name === undefined || isOpaque(name)) {
            break
          }
          target('host', name)
          const remote = { host: name.split('@').pop() ?? name, cwd: '' }
          if (args.length > i + 1) {
            deeper(args.slice(i + 1).join(' '), remote)
          }
          if (command.heredoc !== undefined) {
            deeper(command.heredoc, { ...remote, isAlone: false })
          }
          break
        }
        case 'scp':
        case 'rsync': {
          const remotes = plain.filter(arg => /^[\w.@-]{2,}:/.test(arg))
          remotes.forEach(arg => target('host', arg.split(':')[0] ?? ''))
          const last = plain.at(-1) ?? ''
          if (remotes.includes(last) && !args.includes('--dry-run')) {
            did(`${prog} to ${last}`, true)
          }
          break
        }
        case 'agent-tmux': {
          const [verb, name, ...sent] = plainArgs(args, '--history --timeout --contains --cols --rows --shell')
          if (name !== undefined && /^(?:create|open|send|screen|show|status|wait|take|key)$/.test(verb ?? '')) {
            target('host', `shared terminal ${name}`)
            if (verb === 'send' && sent.length > 0) {
              // The terminal shows the outcome later, not this call.
              deeper(sent.join(' '), { host: name, cwd: '', isExitHidden: true, isUnseen: true })
            }
          }
          break
        }
        case 'kubectl':
        case 'k':
        case 'helm':
          readKube(prog, args, host, did, deeper)
          break
        case 'docker':
        case 'podman':
        case 'crane':
        case 'skopeo':
          readDocker(prog, args, did, deeper)
          break
        case 'rm':
        case 'rmdir':
        case 'shred':
          if (host !== '' || !plain.every(arg => isScratch(join(dir, arg), cwd))) {
            did(`${prog} ${plain.slice(0, 4).join(' ')}`)
          }
          break
        case 'find':
          if (args.includes('-delete')) {
            did(`find ${plain[0] ?? '.'} -delete`)
          }
          break
        case 'tee':
          plain.forEach(wrote)
          break
        case 'cp':
        case 'mv':
        case 'install':
          if (plain.length >= 2) {
            wrote(plain.at(-1) ?? '')
          }
          break
        case 'sed':
        case 'perl':
          if (args.some(arg => /^-\w*i/.test(arg) && !/^-e/.test(arg)) && plain.length > 0) {
            const files = args.some(arg => /^-\w*e$/.test(arg)) ? plain.slice(-1) : plain.slice(1)
            files.filter(file => /[./]/.test(file)).forEach(wrote)
          }
          break
        case 'apt':
        case 'apt-get':
        case 'dnf':
        case 'yum':
        case 'pip':
        case 'pip3':
        case 'npm':
        case 'brew':
          if (/^(?:install|remove|purge|uninstall)$/.test(plain[0] ?? '')) {
            did(`${prog} ${plain.slice(0, 4).join(' ')}`)
          } else if (prog === 'npm' && plain[0] === 'publish') {
            did('npm publish', true)
          }
          break
        case 'systemctl':
        case 'service':
          if (plain.some(arg => /^(?:restart|stop|start|disable|enable|reload|mask)$/.test(arg))) {
            did(`${prog} ${plain.slice(0, 3).join(' ')}`)
          }
          break
        case 'terraform':
        case 'tofu':
          if (/^(?:apply|destroy|import)$/.test(plain[0] ?? '')) {
            did(`${prog} ${plain[0]}`, true)
          }
          break
        case 'gh':
        case 'glab':
          if (/^(?:create|merge|close|edit|update|delete|comment|note|review|approve|reopen)$/.test(plain[1] ?? '')) {
            did(`${prog} ${plain.slice(0, 3).join(' ')}`, true)
          }
          break
        case 'curl':
          if (isCurlWrite(args)) {
            const url = args.find(arg => arg.includes('://'))?.split('?')[0] ?? ''
            did(`curl (write) ${url}`, true)
          } else if (plainArgs(args, '-x --proxy -e -o -H -c -b -A -w -m -D -u --noproxy --resolve --cacert --cert --key').some(arg => PROBED.test(arg))) {
            check(!args.some(arg => /^(?:--fail.*|-\w*f\w*)$/.test(arg)))
          }
          break
        case 'bash':
        case 'sh': {
          const c = args.findIndex(arg => /^-\w*c$/.test(arg))
          const inner = c === -1 ? undefined : args[c + 1]
          if (inner !== undefined) {
            deeper(inner, {})
          } else if (command.heredoc !== undefined) {
            deeper(command.heredoc, { isAlone: false })
          }
          break
        }
      }
    })
  }

  type Did = (label: string, isShared?: boolean, where?: string) => void
  type Deeper = (inner: string, change: Partial<Place>) => void

  const readGit = (args: string[], cwdNow: string, host: string, did: Did) => {
    let repo = cwdNow
    let i = 0
    while (args[i]?.startsWith('-')) {
      if (args[i] === '-C') {
        repo = host === '' ? join(cwdNow, args[i + 1] ?? '') : (args[i + 1] ?? '')
      }
      i += /^(?:-C|-c|--git-dir|--work-tree)$/.test(args[i] ?? '') ? 2 : 1
    }
    const sub = args[i]
    if (sub === undefined || isOpaque(repo) || /^(?:clone|init|config|--version|help)$/.test(sub)) {
      return
    }
    const dir = host === '' ? repo : `${host}:${repo}`
    const rest = args.slice(i + 1)
    const flags = new Set(rest.filter(arg => arg.startsWith('-')))
    const names = plainArgs(rest, '-m -F -u --message --file -b -B -c -C --author --date')
    const at = ` in ${base(repo) || host}`
    const isDry = flags.has('--dry-run') || (sub !== 'commit' && flags.has('-n'))
    facts.push({ is: 'repo', dir, isLocal: host === '' })

    const made = rest[rest.findIndex(arg => /^-[bBcC]$/.test(arg)) + 1]
    const hasMade = [...flags].some(flag => /^-[bBcC]$/.test(flag))
    const branch = (name: string | undefined) => {
      if (name !== undefined && !name.startsWith('-') && !isOpaque(name)) {
        facts.push({ is: 'branch', dir, name })
      }
    }
    switch (sub) {
      case 'switch':
        branch(flags.has('-') || flags.has('--detach') ? undefined : hasMade ? made : names[0])
        break
      case 'checkout':
        // `git checkout x` may restore a file: its output settles that.
        if (hasMade) {
          branch(made)
        } else if (rest.includes('--') || names[0] === '.') {
          did(`git checkout ${rest.slice(0, 5).join(' ')}${at} (discards edits)`, false, dir)
        }
        break
      case 'push': {
        if (isDry) {
          break
        }
        const isDelete = flags.has('--delete') || flags.has('-d')
        const force = [...flags].some(flag => /^(?:-f|--force.*)$/.test(flag)) ? '--force ' : ''
        const tags = flags.has('--tags') ? '--tags ' : ''
        const where = plainArgs(rest, '-o --push-option --repo').join(' ')
        did(`git push ${force}${tags}${isDelete ? '--delete ' : ''}${where || '(default target)'}${at}`, true, dir)
        break
      }
      case 'tag':
        if (flags.has('-d') || flags.has('--delete')) {
          did(`git tag -d ${names.join(' ')}${at}`, false, dir)
        } else if (names[0] !== undefined && ![...flags].some(flag => /^(?:-l|--list|-v|-n\d*|--contains|--points-at|--sort.*|--merged)$/.test(flag))) {
          did(`git tag ${names[0]}${at}`, false, dir)
        }
        break
      case 'commit': {
        if (isDry) {
          break
        }
        const m = rest.findIndex(arg => /^(?:-\w*m|--message)$/.test(arg))
        const message = m === -1 ? '' : (rest[m + 1] ?? '')
        const words = message === '' || isOpaque(message) ? '' : ` "${clip(message, 40)}"`
        did(`git commit${flags.has('--amend') ? ' --amend' : ''}${words}${at}`, false, dir)
        break
      }
      case 'branch':
        if ([...flags].some(flag => /^(?:-[dDmM]|--delete|--move)$/.test(flag))) {
          did(`git branch ${rest.slice(0, 3).join(' ')}${at}`, false, dir)
        }
        break
      case 'worktree':
        if (/^(?:add|remove)$/.test(names[0] ?? '')) {
          did(`git worktree ${names.slice(0, 3).join(' ')}`, false, dir)
        }
        break
      case 'stash':
        if (!/^(?:list|show)$/.test(names[0] ?? '')) {
          did(`git stash ${names[0] ?? ''}`.trim() + at, false, dir)
        }
        break
      case 'merge':
      case 'rebase':
      case 'reset':
      case 'revert':
      case 'restore':
      case 'cherry-pick':
      case 'pull':
      case 'rm':
      case 'clean':
        if (!isDry) {
          did(`git ${sub} ${rest.slice(0, 3).join(' ')}`.trim() + at, false, dir)
        }
        break
    }
  }

  const readKube = (prog: string, args: string[], host: string, did: Did, deeper: Deeper) => {
    let context = ''
    let space = ''
    let inner: string[] = []
    const verbs: string[] = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? ''
      const flag = /^(--context|--kube-context|--namespace|-n)(?:=(.*))?$/.exec(arg)
      if (arg === '--') {
        inner = args.slice(i + 1)
        break
      }
      if (flag !== null) {
        const value = flag[2] ?? args[i + 1] ?? ''
        i += flag[2] === undefined ? 1 : 0
        if ((flag[1] ?? '').includes('context')) {
          context = value
        } else {
          space = value
        }
      } else if (arg === '-A' || arg === '--all-namespaces') {
        space = 'all'
      } else if (/^-[flocpk]$/.test(arg) && args[i + 1] !== undefined) {
        // The file of `-f` is what an apply is about.
        if (arg === '-f' || arg === '-k') {
          verbs.push(args[i + 1] ?? '')
        }
        i += 1
      } else if (!arg.startsWith('-')) {
        verbs.push(arg)
      }
    }
    const [verb = '', second = '', third = ''] = verbs
    if (verb === 'config') {
      if (second === 'use-context' && third !== '' && !isOpaque(third)) {
        facts.push({ is: 'context', host, name: third })
        target('cluster', `context ${third}`)
      }

      return
    }
    if (/^(?:version|completion|explain|help|)$/.test(verb) || (prog === 'helm' && /^(?:lint|template|repo|search|show|pull|package|dependency)$/.test(verb))) {
      return
    }
    const named = [
      `context ${context || '(default)'}`,
      space === '' ? '' : `namespace ${space}`,
      host === '' ? '' : `via ${host}`,
    ].filter(Boolean)
    target('cluster', named.join(', '))
    const isDry = args.some(arg => /^--dry-run(?:=(?:client|server|true))?$/.test(arg))
    const isWrite =
      /^(?:apply|delete|replace|patch|scale|edit|create|drain|cordon|uncordon|taint|label|annotate|set|cp|install|upgrade|uninstall|rollback)$/.test(verb) ||
      (verb === 'rollout' && /^(?:restart|undo)$/.test(second))
    if (isWrite && !isDry) {
      did(`${prog} ${verbs.slice(0, 3).join(' ')}${space === '' ? '' : ` -n ${space}`}${context === '' ? '' : ` (${context})`}`, true)
    }
    if (verb !== 'exec') {
      verbs.filter(word => OBJECT.test(word)).forEach(word => target('object', word))
    }
    if (verb === 'exec' && second !== '') {
      target('object', second.includes('/') ? second : `pod/${second}`)
      if (inner.length > 0) {
        deeper(inner.length > 2 && /^(?:ba|z|)sh$/.test(base(inner[0] ?? '')) ? inner.slice(2).join(' ') : inner.join(' '), { host: second, cwd: '' })
      }
    }
  }

  const readDocker = (prog: string, args: string[], did: Did, deeper: Deeper) => {
    let at = args.findIndex(arg => !arg.startsWith('-'))
    if (at === -1) {
      return
    }
    let verb = args[at] ?? ''
    if (verb === 'compose' || verb === 'container' || verb === 'image') {
      const after = args.findIndex((arg, i) => i > at && !arg.startsWith('-') && !/^-[fp]$/.test(args[i - 1] ?? ''))
      if (after === -1) {
        return
      }
      verb = args[after] ?? ''
      at = after
    }
    const rest = args.slice(at + 1)
    if (verb === 'exec') {
      let i = 0
      while (rest[i]?.startsWith('-')) {
        i += /^(?:-[uew]|--user|--env|--workdir)$/.test(rest[i] ?? '') ? 2 : 1
      }
      const name = rest[i]
      if (name === undefined || isOpaque(name)) {
        return
      }
      target('container', name)
      const inner = rest.slice(i + 1)
      const isShell = /^(?:ba|z|)sh$/.test(base(inner[0] ?? '')) && /^-\w*c$/.test(inner[1] ?? '')
      deeper(isShell ? (inner[2] ?? '') : inner.join(' '), { host: name, cwd: '' })
    } else if (verb === 'push' || (prog === 'skopeo' && verb === 'copy')) {
      did(`${prog} ${verb} ${rest.filter(arg => !arg.startsWith('-')).join(' ')}`, true)
    } else if (/^(?:rm|rmi|down|stop|kill|restart|up|prune)$/.test(verb)) {
      did(`${prog} ${args.slice(0, 5).join(' ')}`)
    } else if (verb === 'run') {
      // The image is hard to tell from flag values, so only the verb is said.
      const name = rest[rest.indexOf('--name') + 1]
      did(rest.includes('--name') ? `${prog} run --name ${name}` : `${prog} run`)
    }
  }

  walk(source, { cwd, host: '', depth: 0, isExitHidden: false, isAlone: true, isUnseen: false, loops: [] })

  return facts
}

// ---- what the output says ----

/** The branch git's own output names, or undefined where it names none. */
export const branchIn = (command: string, output: string): string | undefined => {
  if (/HEAD detached at |You are in 'detached HEAD' state/.test(output)) {
    const at = /HEAD (?:detached|is now) at (\S+)/.exec(output)?.[1]

    return at === undefined ? 'detached' : `detached at ${at}`
  }
  const isListing = /\bgit\b[^;&|\n]*\bbranch\b/.test(command)
  const isShort = /\bstatus\b[^;&|\n]*(?:\s-\w*b|--branch)/.test(command)
  const isBare =
    /^\s*(?:cd [^;&|\n]+&&\s*)?git(?: -C \S+)? (?:branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref --short HEAD)\s*$/.test(command)
  const last = (pattern: RegExp) => [...output.matchAll(pattern)].at(-1)?.[1]

  return (
    last(/^Switched to (?:a new )?branch '([^']+)'/gm) ??
    last(/^Already on '([^']+)'/gm) ??
    last(/^On branch (\S+)/gm) ??
    (isShort ? last(/^## ([^\s]+?)(?:\.\.\.|\s|$)/gm) : undefined) ??
    last(/^\[([\w./-]+) (?:\(root-commit\) )?[0-9a-f]{7,}\]/gm) ??
    (isListing ? last(/^\* ([\w./-]+)(?=\s|$)/gm) : undefined) ??
    (isBare && output.trim() !== 'HEAD' ? /^[\w./-]+$/.exec(output.trim())?.[0] : undefined)
  )
}

/** What a check's output says when its exit code cannot be trusted. */
export const verdictIn = (output: string, isHttp: boolean): 'pass' | 'fail' | undefined => {
  if (isHttp) {
    const code = [...output.matchAll(/(?:^|\s)HTTP\/[\d.]+ (\d{3})|(?:^|\s|=|:)([2-5]\d\d)\s*$/gm)].at(-1)
    const status = code?.[1] ?? code?.[2]

    return status === undefined ? undefined : /^[23]/.test(status) ? 'pass' : 'fail'
  }
  if (
    /\b[1-9]\d* (?:tests? )?(?:failed|failures?|failing|errors?)\b|(?:failures?|errors?|failed)[:=]\s*[1-9]|^(?:FAIL|FAILED|ERROR)\b|^not ok\b|^make(?:\[\d+\])?: \*\*\*|\berror TS\d+|^error(?:\[\w+\])?:|\bBUILD FAILURE\b|\bexit(?: ?code| ?status)?\s*[=:]\s*[1-9]/im.test(
      output.replace(/\b0 errors?\b/gi, ''),
    )
  ) {
    return 'fail'
  }
  if (
    /\b[1-9]\d* (?:tests? )?(?:passed|passing)\b|^ok\s|^PASS\b|\b0 (?:failed|failures|errors|problems)\b|\bBUILD SUCCESS\b|\ball checks passed\b|\bno issues found\b|\bexit(?: ?code| ?status)?\s*[=:]\s*0\b/im.test(output)
  ) {
    return 'pass'
  }

  return undefined
}
