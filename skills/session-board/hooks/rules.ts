import type { TargetKind } from '../types'

/** The person's own names for places, from an optional file. */
export type Rules = {
  /** A script or program, and which of its arguments names a place. */
  commands: { command: RegExp; kind: TargetKind; arg: number }[]
  /** Hosts whose first label is a bucket. */
  bucketHosts: RegExp[]
}

export const NO_RULES: Rules = { commands: [], bucketHosts: [] }
/** Under the home folder. */
export const RULES_FILE = '.config/ws/session-board.json'

const KINDS: readonly TargetKind[] = ['host', 'cluster', 'object', 'container', 'service', 'bucket', 'flag']
const MOST = 50

/** A pattern has to match the whole name. */
const pattern = (value: unknown, where: string): RegExp => {
  if (typeof value !== 'string' || value === '' || value.length > 200) {
    throw new Error(`${where} must be a pattern of 1 to 200 characters`)
  }
  try {
    return new RegExp(`^(?:${value})$`)
  } catch {
    throw new Error(`${where} is not a valid pattern`)
  }
}

const list = (value: unknown, where: string): unknown[] => {
  if (value === undefined) {
    return []
  }
  if (!Array.isArray(value)) {
    throw new Error(`${where} must be a list`)
  }

  return value.slice(0, MOST)
}

/** Throws, with a message for the person, where the file is wrong. */
export const readRules = (text: string): Rules => {
  let whole: unknown
  try {
    whole = JSON.parse(text)
  } catch {
    throw new Error('not valid JSON')
  }
  if (typeof whole !== 'object' || whole === null || Array.isArray(whole)) {
    throw new Error('must be a JSON object')
  }
  const file = whole as { commands?: unknown; bucketHosts?: unknown }

  return {
    commands: list(file.commands, 'commands').map((one, i) => {
      const where = `commands[${i}]`
      const rule = (one ?? {}) as { command?: unknown; kind?: unknown; arg?: unknown }
      const kind = KINDS.find(known => known === rule.kind)
      if (kind === undefined) {
        throw new Error(`${where}.kind must be one of ${KINDS.join(', ')}`)
      }
      if (typeof rule.arg !== 'number' || !Number.isInteger(rule.arg) || rule.arg < 1) {
        throw new Error(`${where}.arg must be 1 or more`)
      }

      return { command: pattern(rule.command, `${where}.command`), kind, arg: rule.arg }
    }),
    bucketHosts: list(file.bucketHosts, 'bucketHosts').map((one, i) => pattern(one, `bucketHosts[${i}]`)),
  }
}
