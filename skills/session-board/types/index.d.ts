/** A prompt of the user's. `items` is null until (or unless) the observer read it. */
export type Said = {
  id: number
  head: string
  items: { kind: 'target' | 'constraint' | 'ask'; text: string }[] | null
  turn: number
}

export type Repo = {
  path: string
  branch: string | null
  isChanged: boolean
  turn: number
}

export type TargetKind = 'host' | 'cluster' | 'object' | 'container' | 'service' | 'bucket' | 'flag'
/** `isSeen`: named by the output of a remote command, by no command itself. */
export type Target = { kind: TargetKind; name: string; turn: number; isSeen?: boolean }

/** `loaded`: the harness put it in context; `agent`: only a subagent opened it. */
export type RuleHow = 'searched' | 'agent' | 'part' | 'loaded' | 'read'
export type Rule = { path: string; how: RuleHow; turn: number }

export type Decision = {
  chosen: string
  alternative: string
  basis: 'checked' | 'assumed'
  turn: number
}

export type CheckStatus = 'pass' | 'fail' | 'unclear' | 'running'
export type Check = { label: string; status: CheckStatus; turn: number }

export type Change = {
  label: string
  isShared: boolean
  outcome: 'done' | 'failed' | 'unclear'
  count: number
  turn: number
}

/** A place that a command worked in. Whether a `dir` is a repository, and its branch, is in `repos`. */
export type Where = { kind: 'dir' | 'cluster' | 'host' | 'container'; name: string; detail: string }

/** Everything here is masked before it is stored. */
export type Board = {
  /** Raised by a reset, so an observer reply for the old board is dropped. */
  epoch: number
  turn: number
  /** Counts finished tool calls. */
  seq: number
  isObserverOn: boolean
  isPaneClosed: boolean
  cwd: string
  /** The repository (or folder) the session started in. */
  home: string
  /** The latest places, the last one newest. */
  places: Where[]
  /** Folders outside any repository. */
  folders: { path: string; turn: number }[]
  said: Said[]
  repos: Repo[]
  targets: Target[]
  /** The context `kubectl config use-context` selected, by host ('' is local). */
  contexts: Record<string, string>
  rules: Rule[]
  decisions: Decision[]
  checks: Check[]
  /** Files edited since the last passing check, each with its last edit's seq. */
  unchecked: Record<string, number>
  written: { path: string; turn: number }[]
  changes: Change[]
}

export type Request = { host: string; times: number | null; isLoop: boolean }

/** A tool call under way. */
export type LiveCall = {
  id: number
  /** What it does, in plain words. */
  text: string
  startedAt: number
  kind: 'command' | 'agent' | 'question' | 'other'
  isInAgent: boolean
  /** The command says that it waits; `waitMs` is how long, where it can be read. */
  isWait: boolean
  waitMs: number | null
  isAtMost: boolean
  requests: Request[]
  /** What it changes on something shared, while nobody knows yet how it went. */
  shared: string[]
}

export type Tally = { count: number; isLoop: boolean; isOpen: boolean }

/** The turn as it runs. Not kept with the conversation: a resumed session is idle. */
export type Live = {
  isRunning: boolean
  /** What the session waits on the person for. */
  waitingFor: string | null
  startedAt: number
  tookMs: number
  end: 'none' | 'answer' | 'question' | 'aborted' | 'error'
  steps: number
  calls: LiveCall[]
  /** When the last call ended or the turn began: since then it thinks. */
  thinkingSince: number
  saying: string
  /** Requests of the turn's finished calls, by host. */
  requests: Record<string, Tally>
  agents: string[]
  /** A steering message on its way; `typed`: left in the prompt box; `failed`: neither worked. */
  sent: 'wrap' | 'status' | 'typed' | 'failed' | null
  /** The check that had failed last when the final message sounded done. */
  doneDespite: string | null
  now: number
}

export type SectionKey = 'said' | 'standing' | 'rules' | 'decisions' | 'checks' | 'changed'

declare module 'claude-code' {
  interface PluginState {
    'session-board': { board: Shaped<Board>; live: Shaped<Live>; open: SectionKey[] }
  }
}
