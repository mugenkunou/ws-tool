import type { Board, Live, LiveCall, Request, Tally } from '../types'
import { isInside, placeRows, shortPath, uncheckedNote, unruled } from './board'
import type { Tone } from './board'
import type { Part } from './cues'
import { clip, mask } from './mask'
import type { Fact } from './shell'

export const IDLE: Live = {
  isRunning: false,
  waitingFor: null,
  startedAt: 0,
  tookMs: 0,
  end: 'none',
  steps: 0,
  calls: [],
  thinkingSince: 0,
  saying: '',
  requests: {},
  agents: [],
  sent: null,
  doneDespite: null,
  now: 0,
}

/** A command that runs longer than this counts as a wait. */
const LONG_MS = 45_000
const SILENT_MS = 120_000
const MANY_REQUESTS = 10
const MOST_ITEMS = 5

export const span = (ms: number): string => {
  const all = Math.max(0, Math.round(ms / 1000))
  const [h, m, s] = [Math.floor(all / 3600), Math.floor(all / 60) % 60, all % 60]

  return h > 0 ? `${h}h ${m}m` : m > 0 ? (s === 0 ? `${m}m` : `${m}m ${s}s`) : `${s}s`
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
const base = (path: string) => path.split('/').pop() ?? path

// ---- a call under way ----

/** What a call does, in plain words. */
const wordsOf = (tool: string, input: Record<string, unknown>): string => {
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string).trim() : '')
  const said = text('description')
  switch (tool) {
    case 'Bash':
      return said || text('command')
    case 'Agent':
    case 'Task':
      return `subagent: ${said || 'no description'}`
    case 'Read':
      return `Read ${base(text('file_path'))}`
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `${tool === 'Write' ? 'Write' : 'Edit'} ${base(text('file_path') || text('notebook_path'))}`
    case 'Grep':
    case 'Glob':
      return `Search for ${text('pattern')}`
    case 'WebFetch':
      return `Fetch ${text('url').split('?')[0]}`
    case 'WebSearch':
      return `Search the web: ${text('query')}`
    case 'Skill':
      return `Skill ${text('skill')}`
    case 'AskUserQuestion':
      return 'A question for you is on screen'
    case 'ExitPlanMode':
      return 'A plan for you to approve is on screen'
    default:
      return `${tool.replace(/^mcp__(.+?)__/, '$1: ').replace(/_/g, ' ')}${said === '' ? '' : `: ${said}`}`
  }
}

export const callOf = (
  id: number,
  tool: string,
  input: Record<string, unknown>,
  facts: Fact[],
  isInAgent: boolean,
  startedAt: number,
): LiveCall => {
  const isDetached = input.run_in_background === true
  const waits = isDetached ? [] : facts.flatMap(fact => (fact.is === 'wait' ? [fact] : []))
  const sleeps = waits.filter(one => !one.isAtMost)
  const limits = waits.filter(one => one.isAtMost)
  const total = (list: typeof waits) =>
    list.reduce<number | null>((sum, one) => (sum === null || one.ms === null ? null : sum + one.ms), 0)
  const slept = sleeps.length === 0 ? null : total(sleeps)
  const limit = limits.length === 0 ? null : total(limits)

  return {
    id,
    text: clip(mask(wordsOf(tool, input)), 120),
    startedAt,
    kind:
      tool === 'Bash'
        ? 'command'
        : tool === 'Agent' || tool === 'Task'
          ? 'agent'
          : tool === 'AskUserQuestion' || tool === 'ExitPlanMode'
            ? 'question'
            : 'other',
    isInAgent,
    isWait: sleeps.length > 0,
    waitMs: slept ?? limit,
    isAtMost: slept === null && limit !== null,
    requests: facts.flatMap(fact =>
      fact.is === 'request' ? [{ host: fact.host, times: fact.times, isLoop: fact.isLoop }] : [],
    ),
    shared: facts.flatMap(fact => (fact.is === 'change' && fact.isShared ? [fact.label] : [])).slice(0, 3),
  }
}

const added = (all: Record<string, Tally>, requests: Request[]): Record<string, Tally> => {
  const sum = { ...all }
  for (const one of requests) {
    const was = sum[one.host] ?? { count: 0, isLoop: false, isOpen: false }
    sum[one.host] = {
      count: was.count + (one.times ?? 1),
      isLoop: was.isLoop || one.isLoop,
      isOpen: was.isOpen || one.times === null,
    }
  }

  return sum
}

export const turnBegun = (live: Live, now: number): Live => ({
  ...IDLE,
  agents: live.agents,
  calls: live.calls.filter(one => one.isInAgent),
  isRunning: true,
  startedAt: now,
  thinkingSince: now,
  now,
})

export const callBegun = (live: Live, call: LiveCall): Live => ({
  ...live,
  calls: [...live.calls, call].slice(-30),
  // A command the person runs between turns is no step of one.
  steps: live.steps + (call.isInAgent || !live.isRunning ? 0 : 1),
  now: Math.max(live.now, call.startedAt),
})

export const callEnded = (live: Live, id: number, isRefused: boolean, now: number): Live => {
  const call = live.calls.find(one => one.id === id)

  return call === undefined
    ? live
    : {
        ...live,
        calls: live.calls.filter(one => one !== call),
        thinkingSince: call.isInAgent ? live.thinkingSince : now,
        requests: isRefused ? live.requests : added(live.requests, call.requests),
        now,
      }
}

const isDoneTalk = (answer: string) =>
  /\b(?:done|fixed|completed?|resolved|finished|ready|all set|works now|successfully|implemented)\b/i.test(answer) &&
  !/\b(?:fail(?:s|ed|ing|ure|ures)?|not (?:yet |fully )?(?:done|fixed|complete|working|passing|ready)|broken|still (?:red|errors?))\b/i.test(answer)

/** The last check of each name. */
const latest = (board: Board) => [...new Map(board.checks.map(one => [one.label, one])).values()]

export const turnEnded = (
  live: Live,
  board: Board,
  reason: 'answer' | 'aborted' | 'refusal' | 'error',
  answer: string,
  now: number,
): Live => {
  const failed = latest(board).filter(one => one.status === 'fail' && one.turn === board.turn).at(-1)
  const isAnswer = reason === 'answer'

  return {
    ...live,
    isRunning: false,
    waitingFor: null,
    calls: live.calls.filter(one => one.isInAgent),
    tookMs: live.startedAt === 0 ? 0 : now - live.startedAt,
    end: isAnswer ? (/\?[*_)\s]*$/.test(answer) ? 'question' : 'answer') : reason === 'aborted' ? 'aborted' : 'error',
    saying: '',
    sent: null,
    doneDespite: isAnswer && failed !== undefined && isDoneTalk(answer) ? failed.label : null,
    now,
  }
}

/** One short line of what the agent just wrote. */
export const sayingOf = (answer: string): string => {
  const lines = answer
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .split('\n')
    .map(line => line.replace(/^[\s>#*-]+|[*`]/g, '').trim())
    .filter(line => line !== '' && !line.startsWith('|'))

  return clip(mask(lines.at(-1) ?? ''), 160)
}

// ---- the Now block ----

export type Now = {
  state: 'working' | 'waiting' | 'you' | 'idle'
  title: string
  /** Turn time and steps. */
  meta: string
  what: string
  /** How long the call has run. */
  elapsed: string
  bar: { value: number; max: number } | null
  /** What runs inside a subagent, or beside the call. */
  also: string
  saying: string
}

export const nowOf = (live: Live): Now => {
  const meta = [live.isRunning ? span(live.now - live.startedAt) : '', live.steps === 0 ? '' : plural(live.steps, 'step')]
    .filter(Boolean)
    .join(' · ')
  const main = live.calls.filter(one => !one.isInAgent)
  const inner = live.calls.filter(one => one.isInAgent)
  const question = main.find(one => one.kind === 'question')
  const call = main.find(one => one.kind === 'command') ?? main[0] ?? inner[0]
  const empty = { what: '', elapsed: '', bar: null, also: '', saying: '' }

  if (live.waitingFor !== null || question !== undefined) {
    return {
      ...empty,
      state: 'you',
      title: 'Waiting for you',
      meta,
      what:
        question?.text ??
        (live.waitingFor === 'permission prompt' && call !== undefined ? `Allow this? ${call.text}` : `On screen: ${live.waitingFor ?? ''}`),
      saying: live.saying,
    }
  }
  if (!live.isRunning && call === undefined && live.agents.length === 0) {
    const last = live.tookMs === 0 ? '' : ['last turn', span(live.tookMs), meta].filter(Boolean).join(' · ').replace(' · ', ' ')
    const what = live.end === 'aborted' ? 'You stopped the last turn.' : live.end === 'error' ? 'The last turn ended in an error.' : ''

    return live.end === 'question'
      ? { ...empty, state: 'you', title: 'Waiting for you', meta: last, what: 'It ended with a question.' }
      : { ...empty, state: 'idle', title: 'Idle', meta: last, what }
  }

  const beside = main.length > 1 ? `+${main.length - 1} more running` : ''
  if (call === undefined) {
    return {
      ...empty,
      state: 'working',
      title: 'Working',
      meta,
      what: live.isRunning ? 'Thinking' : `${plural(live.agents.length, 'subagent')} in the background`,
      elapsed: live.isRunning ? span(live.now - live.thinkingSince) : '',
      saying: live.saying,
    }
  }
  const ran = live.now - call.startedAt
  const isWaiting = call.kind === 'command' && (call.isWait || ran > LONG_MS)
  // Past its own wait, a command does something else of unknown length.
  const length = call.waitMs === null || call.waitMs === 0 || ran > call.waitMs ? null : call.waitMs
  const about = length === null ? '' : ` of ${call.isAtMost ? 'at most' : 'about'} ${span(length)}`

  return {
    state: isWaiting ? 'waiting' : 'working',
    title: isWaiting ? 'Waiting on a long command' : 'Working',
    meta,
    what: call.isInAgent ? `subagent: ${call.text}` : call.text,
    elapsed: isWaiting ? `waiting (${span(ran)}${about})` : span(ran),
    bar: isWaiting && length !== null ? { value: ran, max: length } : null,
    also: [call.kind === 'agent' && inner[0] !== undefined ? `↳ ${inner[0].text}` : '', beside].filter(Boolean).join(' · '),
    saying: live.saying,
  }
}

// ---- Attention ----

export type Item = { text: string; tone: Tone }

export const attentionOf = (board: Board, live: Live): { items: Item[]; hidden: number } => {
  const bad: Item[] = []
  const warn: Item[] = []

  const requests = live.calls.reduce((sum, call) => added(sum, call.requests), live.requests)
  for (const [host, one] of Object.entries(requests)) {
    if (one.isLoop || one.count > MANY_REQUESTS) {
      bad.push({
        text: one.isOpen ? `Requests in a loop to ${host}` : `${one.isLoop ? 'About ' : ''}${plural(one.count, 'request')}${one.isLoop ? ' in a loop' : ''} to ${host}`,
        tone: 'bad',
      })
    }
  }
  if (live.doneDespite !== null) {
    bad.push({ text: `Says done, but this check failed: ${live.doneDespite}`, tone: 'bad' })
  }
  for (const label of live.calls.flatMap(call => call.shared)) {
    bad.push({ text: `Changing now, shared: ${label}`, tone: 'bad' })
  }

  for (const call of live.calls) {
    const ran = live.now - call.startedAt
    if (call.kind === 'command' && ran > SILENT_MS && live.waitingFor === null) {
      warn.push({ text: `Command silent for ${span(ran)}`, tone: 'warn' })
    }
  }
  const isNow = (one: { turn: number }) => one.turn === board.turn
  const shared = board.changes.filter(one => one.isShared && one.outcome !== 'failed' && isNow(one)).reverse()
  shared.slice(0, 2).forEach(one => warn.push({ text: `Changed, shared: ${one.label}${one.count > 1 ? ` x${one.count}` : ''}`, tone: 'warn' }))
  if (shared.length > 2) {
    warn.push({ text: `${shared.length - 2} more shared changes`, tone: 'warn' })
  }
  const outside = board.home === '' ? [] : board.written.filter(one => isNow(one) && !isInside(one.path, board.home))
  if (outside.length > 0) {
    const dirs = [...new Set(outside.map(one => `${shortPath(board, one.path.slice(0, one.path.lastIndexOf('/')))}/`))]
    warn.push({
      text: `${plural(outside.length, 'file')} written outside ${base(board.home)}: ${dirs.slice(0, 2).join(', ')}${dirs.length > 2 ? ` +${dirs.length - 2}` : ''}`,
      tone: 'warn',
    })
  }
  // Edits under way are not checked yet, and that is no fault.
  const note = uncheckedNote(board)
  if (note !== '' && !live.isRunning) {
    warn.push({ text: note, tone: 'warn' })
  }
  const unread = unruled(board).at(-1)
  if (unread !== undefined) {
    warn.push({ text: `No project rules read in ${base(unread.path)}, yet changed`, tone: 'warn' })
  }

  const items = [...bad, ...warn]

  return { items: items.slice(0, MOST_ITEMS), hidden: Math.max(0, items.length - MOST_ITEMS) }
}

// ---- the tiles ----

/** `places` stand in for `value` and `detail` in the first tile. */
export type Tile = { label: string; share: number; places?: Part[][]; value: string; detail: string; tone: Tone }

/** `columns`: how wide the pane is. */
export const tilesOf = (board: Board, columns: number): Tile[] => {
  const checks = latest(board)
  const count = (status: string) => checks.filter(one => one.status === status).length
  const [passed, failed, open] = [count('pass'), count('fail'), count('unclear') + count('running')]
  const unchecked = Object.keys(board.unchecked).length
  const done = board.changes.filter(one => one.outcome !== 'failed')
  const sum = (isShared: boolean) => done.filter(one => one.isShared === isShared).reduce((all, one) => all + one.count, 0)
  const [shared, local, files] = [sum(true), sum(false), board.written.length]
  const isOutside = board.home !== '' && board.written.some(one => !isInside(one.path, board.home))
  const parts = [
    shared === 0 ? '' : `${shared} shared`,
    files === 0 ? '' : plural(files, 'file'),
    local === 0 ? '' : `${local} local`,
  ].filter(Boolean)

  return [
    {
      label: 'WHERE',
      share: 46,
      places: placeRows(board, Math.max(12, Math.floor(columns * 0.46) - 5)),
      value: 'not seen',
      detail: '',
      tone: 'dim',
    },
    {
      label: 'CHECKS',
      share: 27,
      value: [passed === 0 ? '' : `✓ ${passed}`, failed === 0 ? '' : `✗ ${failed}`, open === 0 ? '' : `? ${open}`].filter(Boolean).join('  ') || 'none',
      detail: unchecked === 0 ? '' : `${unchecked} unchecked`,
      tone: failed > 0 ? 'bad' : unchecked > 0 || open > 0 ? 'warn' : passed > 0 ? 'good' : 'dim',
    },
    {
      label: 'CHANGED',
      share: 27,
      value: parts[0] ?? 'nothing',
      detail: parts.slice(1).join(' · '),
      tone: parts.length === 0 ? 'good' : shared > 0 || isOutside ? 'warn' : 'plain',
    },
  ]
}
