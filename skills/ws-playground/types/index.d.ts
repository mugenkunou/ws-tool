export type Skill = { name: string; about: string; body: string; needsTools: boolean }
/** The turn under the lens: what was asked and what was answered. */
export type Exchange = { ask: string; answer: string }
export type Run = {
  status: 'running' | 'done' | 'failed'
  text: string
  note: string
  startedAt: number
  endedAt: number
}

declare module 'claude-code' {
  interface PluginState {
    'ws-playground': {
      skills: Shaped<Skill[]>
      muted: Shaped<string[]>
      exchange: Shaped<Exchange | null>
      runs: Shaped<Record<string, Run>>
      /** The skill on screen; '' when none. */
      current: Shaped<string>
      isOriginal: Shaped<boolean>
      isMutedOpen: Shaped<boolean>
    }
  }
}
