import type { EngineInterface } from 'claude-code'

import type { Bar } from '../types'

/** `/usage` as text. It asks no model and costs nothing; safe mode loads no plugins or hooks. */
const COMMAND = ['claude', '-p', '/usage', '--safe-mode', '--no-session-persistence']
const MAX_BARS = 3

/** Reads lines such as `Current week (Fable): 49% used · resets Dec 31`. */
export function parseUsage(text: string): Bar[] {
  return [...text.matchAll(/^Current (\w+)(?: \(([^)]+)\))?: (\d+(?:\.\d+)?)% used/gm)]
    .map(([, span = '', scope = '', percent]) => {
      const name = scope === '' || scope === 'all models' ? span : `${span} ${scope}`

      return { name: name.charAt(0).toUpperCase() + name.slice(1), percent: Number(percent) }
    })
    .slice(0, MAX_BARS)
}

/** The bars, or null when they cannot be read. */
export async function readUsage($: EngineInterface): Promise<Bar[] | null> {
  try {
    const bars = parseUsage((await $.process.run(COMMAND)).stdout)

    return bars.length > 0 ? bars : null
  } catch {
    return null
  }
}
