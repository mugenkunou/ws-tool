/** Four kinds of work, in no fixed order: a run returns to any of them. */
export type Phase = 'plan' | 'build' | 'test' | 'feedback'
export type Mark = 'done' | 'going' | 'todo' | 'no'
export type Point = { mark: Mark; text: string }
/** One big piece of the work: its name, and one sentence on where it stands. */
export type Piece = { mark: Mark; name: string; line: string }
export type Call = { ask: string; suggest: string }
/** The whole brief. It fits one screen: the parser caps every list. */
export type Brief = {
  goal: string
  phase: Phase
  status: string
  /** What the present step decides. Empty when stopped. */
  why: string
  /** The big pieces of the work, whatever the phase. */
  points: Piece[]
  /** What the person must decide, each with a suggested answer. */
  calls: Call[]
  /** The decisions that steer the work: taken (`done`) and ruled out (`no`). */
  direction: Point[]
}
export type Live = {
  isRunning: boolean
  /** The agent stopped and the brief has not read its last words yet. */
  isSettling: boolean
  startedAt: number
  endedAt: number
  /** The phases in the order they were entered, returns included. */
  visits: Phase[]
}
/** One plan limit, as /usage shows it. */
export type Bar = { name: string; percent: number }
export type Demo = { brief: Brief; live: Live } | null

declare module 'claude-code' {
  interface PluginState {
    'ws-map': {
      brief: Shaped<Brief | null>
      live: Shaped<Live>
      demo: Shaped<Demo>
      trouble: Shaped<string>
      usage: Shaped<Bar[]>
      /** How full the context window is, in percent. */
      context: Shaped<number>
    }
  }
}
