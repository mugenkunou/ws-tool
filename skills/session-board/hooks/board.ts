import type { Board, Change, CheckStatus, Repo, Rule, RuleHow, Said, SectionKey, Target, Where } from '../types'
import { command, container, cluster, file, folder, git, host, skill, target } from './cues'
import type { Part } from './cues'
import { clip, mask } from './mask'
import { branchIn, homeOf, isRule, isScratch, placesIn, readShell, verdictIn } from './shell'
import type { Fact } from './shell'

export const EMPTY: Board = {
  epoch: 0,
  turn: 0,
  seq: 0,
  isObserverOn: true,
  isPaneClosed: false,
  cwd: '',
  home: '',
  places: [],
  folders: [],
  said: [],
  repos: [],
  targets: [],
  contexts: {},
  rules: [],
  decisions: [],
  checks: [],
  unchecked: {},
  written: [],
  changes: [],
}

export const cleared = (board: Board): Board => ({
  ...EMPTY,
  epoch: board.epoch + 1,
  isObserverOn: board.isObserverOn,
  isPaneClosed: board.isPaneClosed,
  cwd: board.cwd,
  home: board.home,
})

// ---- the user's prompts ----

export const HEAD = 100

export const heard = (board: Board, text: string, isNewTurn: boolean): Board => {
  const turn = board.turn + (isNewTurn ? 1 : 0)
  const said: Said = {
    id: (board.said.at(-1)?.id ?? 0) + 1,
    head: clip(mask(text.slice(0, 4000)), HEAD),
    items: null,
    turn,
  }

  return { ...board, turn, said: [...board.said, said].slice(-40) }
}

// ---- where the session began ----

export const startedIn = (board: Board, cwd: string, found: { root: string; branch: string } | null | undefined): Board => {
  const home = found?.root ?? cwd
  const isKnown = found == null || board.repos.some(one => one.path === found.root)
  const repo: Repo[] = isKnown ? [] : [{ path: home, branch: found.branch, isChanged: false, turn: 0 }]

  return {
    ...board,
    cwd,
    home,
    places: board.places.length > 0 ? board.places : [{ kind: 'dir', name: home, detail: '' }],
    folders: found == null && !board.folders.some(one => one.path === home) ? [{ path: home, turn: 0 }, ...board.folders] : board.folders,
    repos: [...repo, ...board.repos],
  }
}

// ---- a finished tool call ----

export type Call = {
  facts: Fact[]
  /** The shell command, '' for another tool. */
  command: string
  text: string
  isError: boolean
  isBackground: boolean
  isAgent: boolean
  /** `board.seq` when the call began: an edit made later stays unchecked. */
  startSeq: number
  cwd: string
  /** What git itself says of a local directory, where it could be asked. */
  probes: Record<string, { root: string; branch: string } | null>
}

/** A check says nothing of prose. */
const PROSE = /\.(?:md|txt|rst|adoc)$/i

/** The places a call worked in: a local folder, then what lies beyond it. */
const placesOf = (facts: Fact[], folderOf: (dir: string) => string, contexts: Board['contexts']): Where[] => {
  const last = (kind: Target['kind']) =>
    facts.flatMap(fact => (fact.is === 'target' && fact.kind === kind ? [fact.name] : [])).at(-1)
  const dir = facts
    .flatMap(fact =>
      fact.is === 'repo'
        ? fact.isLocal
          ? [fact.dir]
          : []
        : fact.is === 'folder' || (fact.is === 'check' && fact.dir !== undefined)
          ? [fact.dir ?? '']
          : fact.is === 'wrote'
            ? [fact.path.slice(0, fact.path.lastIndexOf('/')) || '/']
            : [],
    )
    .at(-1)
  const near: Where[] = dir === undefined ? [] : [{ kind: 'dir', name: folderOf(dir), detail: '' }]
  const cluster = last('cluster')
  if (cluster !== undefined) {
    const [, context = '', space = '', via = ''] = /^context (.*?)(?:, namespace (.*?))?(?:, via (.*))?$/.exec(cluster) ?? []
    const name = context === '(default)' ? (contexts[via] ?? 'default context') : context

    return [...near, { kind: 'cluster', name, detail: space === '' ? (via === '' ? '' : `via ${via}`) : space }]
  }
  const host = last('host')
  if (host !== undefined) {
    return [...near, { kind: 'host', name: host.replace(/^shared terminal /, ''), detail: '' }]
  }
  const container = last('container')

  return container === undefined ? near : [...near, { kind: 'container', name: container, detail: '' }]
}

const placed = <T>(list: T[], isSame: (one: T) => boolean, item: T, cap: number): T[] =>
  [...list.filter(one => !isSame(one)), item].slice(-cap)

const RANK: RuleHow[] = ['searched', 'agent', 'part', 'loaded', 'read']

export const withRule = (board: Board, path: string, how: RuleHow): Board => {
  const seen = board.rules.find(rule => rule.path === path)
  if (seen !== undefined && RANK.indexOf(seen.how) >= RANK.indexOf(how)) {
    return board
  }
  const rule: Rule = { path, how, turn: board.turn }

  return { ...board, rules: placed(board.rules, one => one.path === path, rule, 60) }
}

const statusOf = (fact: Fact & { is: 'check' }, call: Call): CheckStatus => {
  if (call.isBackground) {
    return 'running'
  }
  if (!fact.isHttp && !fact.isExitHidden) {
    if (!call.isError) {
      return 'pass'
    }
    if (fact.isAlone) {
      return 'fail'
    }
  }

  return verdictIn(call.text, fact.isHttp) ?? (fact.isHttp && call.isError ? 'fail' : 'unclear')
}

const outcomeOf = (fact: Fact & { is: 'change' }, call: Call): Change['outcome'] => {
  if (call.isBackground || fact.isUnseen) {
    return 'unclear'
  }
  if (call.isError) {
    return fact.isAlone ? 'failed' : 'unclear'
  }

  return fact.isExitHidden && /^(?:fatal|error|Error)\b.*:|\[rejected\]|\bdenied\b/m.test(call.text)
    ? 'failed'
    : 'done'
}

export const applied = (before: Board, call: Call): Board => {
  const { turn } = before
  const seq = before.seq + 1
  let board: Board = { ...before, seq, cwd: call.cwd || before.cwd }
  const rootOf = (dir: string) => call.probes[dir]?.root ?? dir
  /** A folder of the session's own counts as that one. */
  const folderOf = (dir: string) =>
    call.probes[dir]?.root ?? (before.home !== '' && isInside(dir, before.home) ? before.home : dir)
  const repo = (dir: string, change: Partial<Repo>) => {
    const path = rootOf(dir)
    const seen = board.repos.find(one => one.path === path)
    const branch = call.probes[dir]?.branch ?? change.branch ?? seen?.branch ?? null
    const isNews = seen === undefined || seen.branch !== branch
    const next: Repo = {
      path,
      branch,
      isChanged: change.isChanged === true || seen?.isChanged === true,
      turn: isNews ? turn : seen.turn,
    }
    board = { ...board, repos: placed(board.repos, one => one.path === path, next, 12) }
  }

  for (const place of placesOf(call.facts, folderOf, board.contexts)) {
    const isSame = (one: Where) => one.kind === place.kind && one.name === place.name && one.detail === place.detail
    board = { ...board, places: placed(board.places, isSame, place, 6) }
  }

  const inCall = new Set<string>()
  const checks = new Map<string, CheckStatus>()
  for (const fact of call.facts) {
    switch (fact.is) {
      case 'context':
        if (!call.isError) {
          board = { ...board, contexts: { ...board.contexts, [fact.host]: fact.name } }
        }
        break
      case 'target': {
        const known = board.contexts[/, via (\S+)$/.exec(fact.name)?.[1] ?? '']
        const name = known === undefined ? fact.name : fact.name.replace('(default)', known)
        const seen = board.targets.find(one => one.kind === fact.kind && one.name === name)
        const item: Target = { kind: fact.kind, name, turn: seen?.turn ?? turn }
        board = { ...board, targets: placed(board.targets, one => one === seen, item, 80) }
        break
      }
      case 'folder': {
        if (call.probes[fact.dir] != null) {
          repo(fact.dir, {})
          break
        }
        const path = folderOf(fact.dir)
        if (!board.repos.some(one => isInside(path, one.path))) {
          const turnOf = board.folders.find(one => one.path === path)?.turn ?? turn
          board = { ...board, folders: placed(board.folders, one => one.path === path, { path, turn: turnOf }, 12) }
        }
        break
      }
      case 'repo':
        repo(fact.dir, {})
        break
      case 'branch':
        if (!call.isError) {
          repo(fact.dir, { branch: fact.name })
        }
        break
      case 'rule':
        if (!call.isError) {
          board = withRule(board, fact.path, call.isAgent && fact.how !== 'searched' ? 'agent' : fact.how)
        }
        break
      case 'wrote': {
        if (call.isError && call.command === '') {
          break
        }
        const { path } = fact
        inCall.add(path)
        const dir = path.slice(0, path.lastIndexOf('/')) || '/'
        const probed = call.probes[dir]
        const owner =
          probed?.root ??
          (probed === null ? undefined : board.repos.map(one => one.path).filter(one => path.startsWith(`${one}/`)).sort((a, b) => b.length - a.length)[0])
        if (probed !== undefined && probed !== null) {
          repo(dir, { isChanged: true })
        } else if (owner !== undefined) {
          repo(owner, { isChanged: true })
        }
        board = {
          ...board,
          unchecked: PROSE.test(path) ? board.unchecked : { ...board.unchecked, [path]: seq },
          written: placed(board.written, one => one.path === path, { path, turn }, 500),
        }
        break
      }
      case 'check': {
        const status = statusOf(fact, call)
        checks.set(fact.label, status)
        if (status === 'pass') {
          // Covered: edits made before this call began, or earlier in it.
          // A check of one repository says nothing of an edit in another.
          const { only } = fact
          const root = fact.dir === undefined ? undefined : call.probes[fact.dir]?.root
          const isCovered = (path: string, at: number) =>
            (at <= call.startSeq || (at === seq && inCall.has(path))) &&
            (only === undefined || only.includes(path)) &&
            (root === undefined || path.startsWith(`${root}/`))
          board = {
            ...board,
            unchecked: Object.fromEntries(Object.entries(board.unchecked).filter(([path, at]) => !isCovered(path, at))),
          }
        }
        break
      }
      case 'change': {
        const outcome = outcomeOf(fact, call)
        if (fact.dir !== undefined && outcome === 'done') {
          repo(fact.dir, { isChanged: true })
        }
        const last = board.changes.at(-1)
        const isAgain = last?.label === fact.label && last.outcome === outcome
        const change: Change = {
          label: fact.label,
          isShared: fact.isShared,
          outcome,
          count: isAgain ? last.count + 1 : 1,
          turn,
        }
        board = { ...board, changes: [...(isAgain ? board.changes.slice(0, -1) : board.changes), change].slice(-60) }
        break
      }
    }
  }

  for (const [label, status] of checks) {
    board = { ...board, checks: [...board.checks, { label, status, turn }].slice(-30) }
  }

  // A file that names a registry is no visit to it; a remote system's words are.
  if (call.facts.some(fact => fact.is === 'target' && /^(?:cluster|host|container)$/.test(fact.kind))) {
    for (const { kind, name } of placesIn(call.text)) {
      if (!board.targets.some(one => one.kind === kind && one.name === name)) {
        board = { ...board, targets: [...board.targets, { kind, name, turn, isSeen: true }].slice(-80) }
      }
    }
  }

  // Output names a branch, and one command may visit several repositories:
  // then nobody knows whose it is.
  const dirs = new Set(call.facts.flatMap(fact => (fact.is === 'repo' ? [fact.dir] : [])))
  const [only] = dirs
  const branch = branchIn(call.command, call.text)
  if (dirs.size === 1 && only !== undefined && branch !== undefined) {
    repo(only, { branch })
  }

  return board
}

/** The facts of one call. `input` is the tool's arguments. */
export const factsOf = (tool: string, input: Record<string, unknown>, cwd: string): Fact[] => {
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '')
  switch (tool) {
    case 'Bash':
      return readShell(text('command'), cwd)
    case 'Read': {
      const path = text('file_path')
      const isPart = input.offset !== undefined || input.limit !== undefined

      return isRule(path) ? [{ is: 'rule', path, how: isPart ? 'part' : 'read' }] : []
    }
    case 'Skill':
      return [{ is: 'rule', path: `skill ${text('skill')}`, how: 'read' }]
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const path = text('file_path') || text('notebook_path')

      return path === '' || isScratch(path, cwd) ? [] : [{ is: 'wrote', path }]
    }
    case 'WebFetch': {
      const host = /^https?:\/\/(?:[^/@]*@)?([^/?#]+)/.exec(text('url'))?.[1]

      return host === undefined
        ? []
        : [
            { is: 'target', kind: 'service', name: host },
            { is: 'request', host, times: 1, isLoop: false },
          ]
    }
    default:
      return []
  }
}

// ---- what the board says of it ----

export const uncheckedNote = (board: Board): string => {
  const count = Object.keys(board.unchecked).length

  return count === 0
    ? ''
    : `${count} ${count === 1 ? 'file' : 'files'} changed since last ${board.checks.some(one => one.status === 'pass') ? 'passing check' : 'check (none has passed)'}`
}

export const isInside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`)

export const shortPath = (board: Board, path: string) => {
  const home = homeOf(board.cwd)

  return home !== '' && isInside(path, home) ? `~${path.slice(home.length)}` : path
}

/** Within the session's own folder a path needs no prefix. */
export const nearPath = (board: Board, path: string) =>
  board.home !== '' && path.startsWith(`${board.home}/`) ? path.slice(board.home.length + 1) : shortPath(board, path)

/** The latest places, newest first, each with its sign. */
export const placeRows = (board: Board, room: number): Part[][] =>
  board.places.slice(-2).reverse().map(one => {
    const repo = board.repos.find(each => each.path === one.name)
    switch (one.kind) {
      case 'dir':
        return repo === undefined ? folder(shortPath(board, one.name), room) : git(one.name, repo.branch)
      case 'cluster':
        return cluster(one.name, one.detail)
      case 'host':
        return host(one.name)
      case 'container':
        return container(one.name)
    }
  })

/** Repositories changed with none of their rules read. */
export const unruled = (board: Board): Repo[] =>
  board.repos.filter(
    one =>
      one.isChanged &&
      !isScratch(one.path, board.cwd) &&
      !board.rules.some(rule => rule.path.startsWith(`${one.path}/`) && rule.how !== 'searched'),
  )

const latestRepo = (board: Board) =>
  board.repos.filter(one => one.branch !== null && !isScratch(one.path, board.cwd)).at(-1)

export const statusLine = (board: Board): string => {
  const unchecked = Object.keys(board.unchecked).length
  const decisions = board.decisions.length
  const branch = latestRepo(board)?.branch ?? null

  return [
    branch === null ? '' : clip(branch, 40),
    unchecked === 0 ? '' : `${unchecked} unchecked`,
    decisions === 0 ? '' : `${decisions} ${decisions === 1 ? 'decision' : 'decisions'}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

// ---- the details, as plain rows ----

export type Tone = 'plain' | 'dim' | 'good' | 'warn' | 'bad'
/** `tone` colours the mark alone: what an item is has a colour of its own. */
export type Row = { mark?: string; label?: string; parts: Part[]; note?: string; isNew: boolean; tone: Tone }
export type Section = { key: SectionKey; title: string; rows: Row[]; hidden: number; count: number; alert: string }

const MOST = 6
const MOST_PLACES = 10

const HOW: Record<RuleHow, string> = {
  searched: 'searched only',
  agent: 'by a subagent',
  part: 'part',
  loaded: 'auto',
  read: '',
}
const STATUS: Record<CheckStatus, [string, string, Tone]> = {
  pass: ['✓', '', 'good'],
  fail: ['✗', '', 'bad'],
  unclear: ['?', 'result unclear', 'warn'],
  running: ['…', 'result not seen', 'warn'],
}

/** The sections that hold something, each newest first and cut to a few rows. */
export const sectionsOf = (board: Board): Section[] => {
  const isNew = (turn: number) => turn === board.turn && board.turn > 0
  const heads = board.said.filter(one => one.items === null).slice(-3)
  const said = [...board.said].reverse().flatMap((one): Row[] =>
    one.items === null
      ? heads.includes(one)
        ? [{ parts: [{ text: `“${one.head}”` }], isNew: isNew(one.turn), tone: 'plain' }]
        : []
      : one.items.map(item => ({
          ...(item.kind === 'constraint' ? { label: 'limit' } : item.kind === 'target' ? { label: 'on' } : {}),
          parts: [{ text: item.text }],
          isNew: isNew(one.turn),
          tone: 'plain',
        })),
  )

  const newest = (...kinds: Target['kind'][]) => [...board.targets].reverse().filter(one => kinds.includes(one.kind))
  const local: Row[] = [
    ...board.repos.filter(one => !isScratch(one.path, board.cwd)).reverse().map((one): Row => ({
      parts: git(one.path, one.branch),
      note: `${shortPath(board, one.path)}/`,
      isNew: isNew(one.turn),
      tone: 'plain',
    })),
    ...board.folders.filter(one => !board.repos.some(repo => repo.path === one.path)).reverse().map((one): Row => ({ parts: folder(shortPath(board, one.path)), isNew: isNew(one.turn), tone: 'plain' })),
  ]
  // Two of each kind first, so that no kind is pushed out by another.
  const groups: Row[][] = [
    local,
    ...[newest('cluster'), newest('object'), newest('host', 'container'), newest('service'), newest('bucket'), newest('flag')].map(list =>
      list.map((one): Row => ({ parts: target(one), note: one.isSeen === true ? 'in output' : '', isNew: isNew(one.turn), tone: 'plain' })),
    ),
  ]
  const standing = [...groups.flatMap(list => list.slice(0, 2)), ...groups.flatMap(list => list.slice(2))]

  const rules = [...board.rules].reverse().map((rule): Row => ({
    parts: rule.path.startsWith('skill ') ? skill(rule.path.slice(6)) : file(nearPath(board, rule.path)),
    note: HOW[rule.how],
    isNew: isNew(rule.turn),
    tone: 'plain',
  }))

  const decisions = [...board.decisions].reverse().map((one): Row => ({
    mark: one.basis === 'assumed' ? '?' : '✓',
    parts: [{ text: `${one.chosen}${one.alternative === '' ? '' : `, not ${one.alternative}`}` }],
    note: one.basis === 'assumed' ? 'assumed' : '',
    isNew: isNew(one.turn),
    tone: one.basis === 'assumed' ? 'warn' : 'plain',
  }))
  const assumed = board.decisions.filter(one => one.basis === 'assumed').length

  const checks = [...board.checks].reverse().map((one): Row => {
    const [mark, note, tone] = STATUS[one.status]

    return { mark, parts: command(board, one.label), note, isNew: isNew(one.turn), tone }
  })

  const changed = [
    ...[...board.changes].reverse().map((one): Row => ({
      mark: one.outcome === 'failed' ? '✗' : one.isShared ? '▲' : '·',
      parts: [...command(board, one.label), ...(one.count > 1 ? [{ text: ` x${one.count}`, isDim: true }] : [])],
      note: [one.isShared ? 'shared' : '', one.outcome === 'failed' ? 'failed' : one.outcome === 'unclear' ? 'result unclear' : '']
        .filter(Boolean)
        .join(', '),
      isNew: isNew(one.turn),
      tone: one.outcome === 'failed' ? 'bad' : one.isShared ? 'warn' : 'dim',
    })),
    ...[...board.written].reverse().map((one): Row => ({
      mark: isInside(one.path, board.home) ? '·' : '▲',
      parts: file(nearPath(board, one.path)),
      isNew: isNew(one.turn),
      tone: isInside(one.path, board.home) ? 'dim' : 'warn',
    })),
  ]

  const all: [SectionKey, string, Row[], string][] = [
    ['said', 'You said', said, ''],
    ['standing', 'Standing on', standing, ''],
    ['rules', 'Rules read', rules, ''],
    ['decisions', 'Decisions', decisions, assumed === 0 ? '' : `${assumed} assumed`],
    ['checks', 'Checks', checks, ''],
    ['changed', 'Changed', changed, ''],
  ]

  return all
    .filter(([, , rows]) => rows.length > 0)
    .map(([key, title, rows, alert]) => ({
      key,
      title,
      rows: rows.slice(0, key === 'standing' ? MOST_PLACES : MOST),
      hidden: Math.max(0, rows.length - (key === 'standing' ? MOST_PLACES : MOST)),
      count: rows.length,
      alert,
    }))
}
