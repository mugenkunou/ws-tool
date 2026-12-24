import type { Board, Target } from '../types'

/** A run of text drawn one way. */
export type Part = { text: string; color?: string; isStrong?: boolean; isDim?: boolean }

/** One colour to a kind, everywhere. Warning and error colours are left to risk. */
const INK = {
  folder: 'suggestion',
  git: 'merged',
  cluster: 'ide',
  host: 'planMode',
  container: 'planMode',
  service: 'remember',
  bucket: 'remember',
  command: 'bashBorder',
} as const

export const LEGEND =
  'Signs: folder/ · file.ext · repo ⎇ branch · ⎈ cluster › namespace · user@host · ▣ container · registry/ · bucket://name · $ command'

/** `path` in at most `room` characters: the middle goes, the last name stays. */
const fit = (path: string, room: number): string => {
  if (path.length <= room) {
    return path
  }
  const names = path.split('/')
  const [first = ''] = names
  for (let from = 2; from < names.length; from += 1) {
    const short = `${first}/…/${names.slice(from).join('/')}`
    if (short.length <= room || from === names.length - 1) {
      return short
    }
  }

  return path
}

export const folder = (path: string, room = Infinity): Part[] => [
  { text: `${fit(path.replace(/\/+$/, ''), room - 1)}/`, color: INK.folder },
]

export const file = (path: string): Part[] => {
  const at = path.lastIndexOf('/') + 1

  return [...(at === 0 ? [] : [{ text: path.slice(0, at), isDim: true }]), { text: path.slice(at), isStrong: true }]
}

export const git = (path: string, branch: string | null): Part[] => [
  { text: path.split('/').pop() || '/', color: INK.git, isStrong: true },
  { text: ` ⎇ ${branch ?? '?'}`, color: INK.git },
]

export const cluster = (name: string, detail: string): Part[] => {
  const via = /^via /.test(detail)

  return [
    { text: `⎈ ${name}${detail === '' || via ? '' : ` › ${detail}`}`, color: INK.cluster },
    ...(via ? [{ text: ` ${detail}`, isDim: true }] : []),
  ]
}

export const host = (name: string): Part[] => [{ text: name.includes('@') ? name : `@${name}`, color: INK.host }]
export const container = (name: string): Part[] => [{ text: `▣ ${name}`, color: INK.container }]
/** Part of a cluster, so in its colour: `pod/web-1`. */
export const object = (name: string): Part[] => [{ text: name, color: INK.cluster }]

const BUCKET = /^([\w-]+)\.(.+)$/

export const target = (one: Target): Part[] => {
  switch (one.kind) {
    case 'cluster': {
      const [, context = one.name, space, via] = /^context (.*?)(?:, namespace (.*?))?(?:, via (.*))?$/.exec(one.name) ?? []

      return [
        ...cluster(context === '(default)' ? 'default context' : context, space ?? ''),
        ...(via === undefined ? [] : [{ text: ` via ${via}`, isDim: true }]),
      ]
    }
    case 'host': {
      const shared = /^shared terminal (.*)/.exec(one.name)?.[1]

      return shared === undefined ? host(one.name) : [...host(shared), { text: ' shared terminal', isDim: true }]
    }
    case 'container':
      return container(one.name)
    case 'object':
      return object(one.name)
    case 'service':
      return [{ text: `${one.name}/`, color: INK.service }]
    case 'bucket': {
      const [, name = one.name, domain] = BUCKET.exec(one.name) ?? []

      return [
        { text: `bucket://${name}`, color: INK.bucket },
        ...(domain === undefined ? [] : [{ text: ` ${domain}`, isDim: true }]),
      ]
    }
    case 'flag':
      return [{ text: `--${one.name}`, isDim: true }]
  }
}

/** A command, with the place it ran at first and the repository last. */
export const command = (board: Board, label: string): Part[] => {
  const [, at, rest = label] = /^([\w.@/-]+): ([\s\S]*)$/.exec(label) ?? []
  const [, words = rest, where] = /^(git .*?)( in [\w.-]+(?: \(discards edits\))?)$/.exec(rest) ?? []
  const kind = board.targets.find(one => at !== undefined && (one.name === at || one.name === `pod/${at}`))?.kind
  const place = at === undefined ? [] : kind === 'object' || at.includes('/') ? object(at) : kind === 'container' ? container(at) : host(at)

  return [
    ...place,
    { text: `${at === undefined ? '' : ' '}$ `, color: INK.command },
    { text: words },
    ...(where === undefined ? [] : [{ text: where, isDim: true }]),
  ]
}
/** A skill as the person would call it. */
export const skill = (name: string): Part[] => [{ text: `/${name}`, color: INK.command }]
