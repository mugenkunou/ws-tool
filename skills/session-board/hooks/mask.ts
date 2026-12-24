// Every repeat is bounded, so that a long pasted text costs no more than its
// length.
const NAME =
  '[\\w-]{0,60}?(?:passw(?:or)?d|passwd|passphrase|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[\\w-]{0,60}'
const VALUE = `(?:"[^"]*"|'[^']*'|[^\\s"',;&|)}]+)`

const RULES: [RegExp, string][] = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    '[private key]',
  ],
  [/((?:proxy-)?authorization["']?\s*[:=]\s*["']?)[^"'\r\n]+/gi, '$1***'],
  [/\b(bearer\s+)[\w.~+/=-]{8,}/gi, '$1***'],
  // echo SECRET | docker login --password-stdin, echo SECRET | sudo -S
  [
    /\b((?:echo|printf)\s+(?:-n\s+)?)("[^"]*"|'[^']*'|[^\s|]+)(\s*\|[^\n]{0,300}?(?:--password-stdin|sudo\s+-S))/g,
    '$1***$3',
  ],
  [new RegExp(`((?<![\\w-])--?${NAME})(=|\\s+)(?!-)${VALUE}`, 'gi'), '$1$2***'],
  [new RegExp(`(?<![\\w-])(${NAME}["']?\\s*[=:]\\s*)${VALUE}`, 'gi'), '$1***'],
  [new RegExp(`\\b(password|passphrase|token|secret)(\\s+is\\s+)${VALUE}`, 'gi'), '$1$2***'],
  [
    /\b((?:mysql|mysqldump|mysqladmin|mariadb|sshpass|(?:docker|podman|skopeo|crane|helm)\s+(?:registry\s+)?login)\b[^|;&\n]{0,300}?\s-p\s*)("[^"]*"|'[^']*'|\S+)/g,
    '$1***',
  ],
  [/\b(redis-cli\b[^|;&\n]{0,300}?\s-a\s*)("[^"]*"|'[^']*'|\S+)/g, '$1***'],
  [
    /\b((?:curl|wget)\b[^|;&\n]{0,300}?\s(?:-u|--user)[\s=]*["']?[^\s:"']+:)("[^"]*"|[^\s"']+)/g,
    '$1***',
  ],
  [/(:\/\/[^\s/:@"']*:)[^\s/@"']+@/g, '$1***@'],
  [
    /\b(?:glpat-|gh[pousr]_|github_pat_|xox[abprs]-|sk-|npm_|hf_)[\w-]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{12,}|\beyJ[\w-]{8,}\.[\w.-]+/g,
    '***',
  ],
  [/\b[0-9a-f]{32,}\b/gi, '***'],
]

const SECRET_FLAG = new RegExp(`^--?${NAME}$`, 'i')
const SECRET_PAIR = new RegExp(`^((?:--?)?${NAME}=)[\\s\\S]+$`, 'i')
const TAKES_P = /^(?:sshpass|mysql|mysqldump|mysqladmin|mariadb|login)$/

/** Masks by argument, where a value with spaces in it is still one word. */
export const maskArgs = (argv: string[]): string[] => {
  const isP = argv.some(word => TAKES_P.test(word.split('/').pop() ?? ''))

  return argv.map((word, i) => {
    const before = argv[i - 1] ?? ''

    return i > 0 && !word.startsWith('-') && (SECRET_FLAG.test(before) || (isP && before === '-p'))
      ? '***'
      : word.replace(SECRET_PAIR, '$1***')
  })
}

const isRandom = (run: string) =>
  run.length >= 20 && /\d/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run)

/** Removes what looks like a password, token or key. Run it before any cut. */
export const mask = (text: string): string => {
  let out = text
  for (const [pattern, replacement] of RULES) {
    out = out.replace(pattern, replacement)
  }

  // Base64-like: judged by its longest unbroken run, so that paths and
  // hyphenated branch names stay readable.
  return out.replace(/[A-Za-z0-9+/_=-]{32,}/g, word =>
    word.split(/[-_/]/).some(isRandom) ? '***' : word,
  )
}

export const clip = (text: string, size: number): string => {
  const line = text.replace(/\s+/g, ' ').trim()

  return line.length > size ? `${line.slice(0, size - 1).trimEnd()}…` : line
}
