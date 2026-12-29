import type { Exchange, Skill } from '../types'

export function parseSkill(folder: string, source: string): Skill {
  const [, front = '', rest = source] = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(source) ?? []
  const about = (/^description:\s*(.*)$/m.exec(front)?.[1] ?? '').trim().replace(/^["']|["']$/g, '')

  return {
    name: folder,
    about,
    body: rest.trim().slice(0, 40_000),
    needsTools: /^allowed-tools:/m.test(front) || /```(bash|sh|shell)\b/.test(rest),
  }
}

type Row = { role: 'user' | 'assistant'; text: string; toolResults?: readonly unknown[] }

/** A typed slash command arrives as tags; show it as it was typed. */
const asTyped = (text: string) => {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]
  if (name) return `${name} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? ''}`.trim()

  return text.trimStart().startsWith('<') ? '' : text.trim()
}

/** The last answer, with the message it answered. */
export function lastExchange(rows: readonly Row[]): Exchange | null {
  let answer = ''
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (row.role === 'assistant') answer ||= row.text.trim()
    else if (answer && !row.toolResults?.length) {
      const ask = asTyped(row.text)
      if (ask) return { ask, answer }
    }
  }

  return null
}

export const rewritePrompt = (skill: Skill, exchange: Exchange) =>
  `This is a side experiment, outside the conversation. Rewrite your last answer to the user as if the skill below had been active. Follow the skill closely, even where it changes the length or shape a lot. Do not call tools; rely on what you already learned. Reply with the rewritten answer only, with no preamble.

<skill name="${skill.name}">
${skill.body}
</skill>

<user_message>
${exchange.ask.slice(0, 8000)}
</user_message>

<your_last_answer>
${exchange.answer.slice(0, 30_000)}
</your_last_answer>`

export const words = (text: string) => text.split(/\s+/).filter(Boolean).length
