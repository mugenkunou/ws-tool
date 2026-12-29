import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Exchange, Run, Skill } from '../types'
import { lastExchange, parseSkill, rewritePrompt, words } from './core'

const PANE = 'ws-playground' // also the name of the command and of this skill
const ARROWS = ['up', 'down', 'left', 'right']
const TITLE = 'Playground'
// The Mission map's four colors, then two more so neighbors rarely match.
const COLORS = ['#b794f6', '#5fa8ff', '#2ec4c4', '#f0a050', '#ff7aa8', '#8fd46a']
const ACCENT = COLORS[0]!

const skills = atom({ plugin: 'ws-playground', key: 'skills' } as const, [], { shape: 'skills-1' })
const muted = atom({ plugin: 'ws-playground', key: 'muted' } as const, [], { shape: 'muted-1' })
const exchange = atom({ plugin: 'ws-playground', key: 'exchange' } as const, null, { shape: 'exchange-1' })
const runs = atom({ plugin: 'ws-playground', key: 'runs' } as const, {}, { shape: 'runs-1' })
const current = atom({ plugin: 'ws-playground', key: 'current' } as const, '', { shape: 'current-1' })
const isOriginal = atom({ plugin: 'ws-playground', key: 'isOriginal' } as const, false, { shape: 'flag-1' })
const isMutedOpen = atom({ plugin: 'ws-playground', key: 'isMutedOpen' } as const, false, { shape: 'flag-1' })

// Bumped by each new turn: a run started before it has nothing left to say.
let generation = 0


async function load($: EngineInterface) {
  // The workspace as ws finds it, without its --workspace flag.
  const home = (await $.env.get('HOME')) ?? ''
  const workspace = (await $.env.get('WS_WORKSPACE')) || '~/Workspace'
  const root = `${workspace.replace(/^~(?=\/|$)/, home)}/agent/skills`
  const found: Skill[] = []
  for (const entry of await $.fs.list(root).catch(() => [])) {
    const source = await $.fs.read(`${root}/${entry.name}/SKILL.md`).catch(() => null)
    if (typeof source === 'string') found.push(parseSkill(entry.name, source))
  }
  found.sort((a, b) => a.name.localeCompare(b.name))
  await update($, skills, () => found)
  const stored = await $.store.get('muted')
  await update($, muted, () => (Array.isArray(stored) ? stored.filter(n => typeof n === 'string') : []))
}

async function capture($: EngineInterface) {
  const rows = await $.session.messages({ last: 200 })
  const found = Array.isArray(rows) ? lastExchange(rows) : null
  await update($, exchange, () => found)

  return found
}

async function toggleMute($: EngineInterface, name: string) {
  const stored = await $.store.get('muted')
  const before = Array.isArray(stored) ? (stored as string[]) : []
  const after = before.includes(name) ? before.filter(n => n !== name) : [...before, name]
  await $.store.set('muted', after)
  await update($, muted, () => after)
}

const put = ($: EngineInterface, name: string, run: Run) => update($, runs, all => ({ ...all, [name]: run }))

async function cook($: EngineInterface, skill: Skill, turn: Exchange, startedAt: number) {
  const born = generation
  let text = ''
  let shownAt = startedAt
  const end = async (status: Run['status'], note: string) => {
    if (born !== generation) return
    await put($, skill.name, { status, text, note, startedAt, endedAt: await $.clock.now() })
  }
  try {
    // `from` sends the conversation along: no tools, and nothing is written to it.
    const stream = $.model.stream({ from: {}, prompt: rewritePrompt(skill, turn), maxTokens: 8000 })
    for await (const piece of stream) {
      if (born !== generation) return
      text += piece.text
      const now = await $.clock.now()
      if (now - shownAt > 250) {
        shownAt = now
        await put($, skill.name, { status: 'running', text, note: '', startedAt, endedAt: 0 })
      }
    }
    const reply = await stream.result
    if (!reply.isAnswered) {
      return await end('failed', `The model did not answer (${reply.reason}). Pick the skill again to retry.`)
    }
    text = reply.text
    const u = reply.usage
    await end('done', `${u.input_tokens + (u.cache_creation_input_tokens ?? 0)} fresh · ${u.cache_read_input_tokens ?? 0} cached · ${u.output_tokens} out`)
  } catch (error) {
    await end('failed', `It could not run: ${String(error).slice(0, 200)}`)
  }
}

/** Shows a skill's rewrite, running it first unless it is there already. */
async function pick($: EngineInterface, name: string) {
  const skill = (await read($, skills)).find(s => s.name === name)
  if (!skill) return
  const turn = (await read($, exchange)) ?? (await capture($))
  if (!turn) return void $.ui.toast('Playground: there is no answer to rewrite yet.')
  await update($, current, () => name)
  await update($, isOriginal, () => false)
  // No `focus`: asked for a pane the person left with Esc, it gives up the full window.
  await $.ui.open({ id: PANE, title: TITLE, placement: 'full', columns: 70 })
  const had = (await read($, runs))[name]
  if (had?.status === 'running' || had?.status === 'done') return
  const startedAt = await $.clock.now()
  await put($, name, { status: 'running', text: '', note: '', startedAt, endedAt: 0 })
  // A press has a short budget; the model call outlives it on a timer.
  $.clock.after(0, () => void cook($, skill, turn, startedAt))
}

async function reset($: EngineInterface) {
  generation++
  await update($, runs, () => ({}))
  await update($, current, () => '')
  await update($, exchange, () => null)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: PANE, description: 'See the last answer through one of your skills', argumentHint: '[off]', immediate: true })

    return next(e)
  })

  on('command.run', { command: PANE }, async ($, e) => {
    if (e.args.trim() === 'off') {
      await $.ui.close({ id: PANE })
      return { text: 'Playground closed.' }
    }
    await load($)
    await capture($)
    await $.ui.open({ id: PANE, title: TITLE, focus: true, columns: 70 })

    return { text: 'Playground open. Pick a skill.' }
  })

  // Skills are switched with Tab. A full pane never raises this.
  on('ui.key', { component: 'Pane', requestId: PANE }, ($, e, next) => (ARROWS.includes(e.key) ? {} : next(e)))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await reset($)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && (await $.ui.panes()).some(p => p.id === PANE)) await capture($)

    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Markdown } = $.ui.resolve(e)
    const all = await read($, skills)
    const off = await read($, muted)
    const done = await read($, runs)
    const turn = await read($, exchange)
    const name = await read($, current)
    const original = await read($, isOriginal)
    const live = all.filter(s => !off.includes(s.name))
    const hidden = all.filter(s => off.includes(s.name))
    const width = Math.max(24, e.props.bodyColumns)
    const colorOf = (skill: string) => COLORS[Math.max(0, all.findIndex(s => s.name === skill)) % COLORS.length]!
    const isFull = e.props.placement === 'full'
    const run: Run | undefined = done[name]
    const isCooking = Object.values(done).some(r => r.status === 'running')
    const hue = name === '' ? ACCENT : colorOf(name)
    // As on the Mission map: a section is its name, then a rule to the edge.
    const heading = (title: string, color?: string) => (
      <Text>
        <Text bold color={color}>{title}</Text>
        <Text dimColor>{` ${'─'.repeat(Math.max(0, width - title.length - 1))}`}</Text>
      </Text>
    )
    const pulse = () => {
      if (e.surface !== 'terminal') return <Text bold color={hue}>{isCooking ? 'COOKING' : 'STANDBY'}</Text>
      const { Client } = $.ui.resolve(e)

      return <Client key="pulse" module="./pulse.tsx" width={width} height={1} props={{ isRunning: isCooking, color: hue }} />
    }
    const badge = (s: Skill) => (done[s.name]?.status === 'done' ? '★' : done[s.name]?.status === 'running' ? '◌' : done[s.name]?.status === 'failed' ? '!' : '○')

    // Footer: what is only looked up stays at the foot of the pane.
    const page = (body: JSX.Element, keys: string, score?: JSX.Element) => (
      <Box flexDirection="column" justifyContent="space-between" gap={1} minHeight={e.props.placement === 'inline' ? undefined : e.props.scroll.bodyRows}>
        {body}
        <Box flexDirection="column">
          {score}
          <Text dimColor>{keys}</Text>
        </Box>
      </Box>
    )

    const scorecard = () => {
      if (run?.status !== 'done' || !turn) return undefined
      const before = words(turn.answer)
      const after = words(run.text)
      const size = Math.max(8, Math.min(40, Math.floor(width / 3)))
      const bar = (label: string, n: number, color: string) => (
        <Text>
          <Text dimColor>{label.slice(0, 16).padEnd(17)}</Text>
          <Text color={color}>{'█'.repeat(Math.max(1, Math.round((size * n) / Math.max(before, after, 1))))}</Text>
          <Text dimColor>{` ${n} words`}</Text>
        </Text>
      )
      const change = Math.round(((after - before) / Math.max(1, before)) * 100)

      return (
        <Box flexDirection="column">
          <Text dimColor>{`SCORECARD ${'─'.repeat(Math.max(0, width - 10))}`}</Text>
          {bar('original', before, '#888888')}
          {bar(name, after, colorOf(name))}
          <Text dimColor>{`${change > 0 ? '+' : ''}${change}% words · ${((run.endedAt - run.startedAt) / 1000).toFixed(1)}s · tokens: ${run.note}`}</Text>
        </Box>
      )
    }

    const reader = (shownRun: Run, asked: Exchange) => {
      const color = colorOf(name)
      const shown = original ? asked.answer : shownRun.text
      const cooking = () => {
        if (e.surface !== 'terminal') return <Text color={color}>{`${name} is working…`}</Text>
        const { Client } = $.ui.resolve(e)

        return <Client key="cooking" module="./cooking.tsx" width={width} height={2} props={{ skill: name, color }} />
      }

      return (
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
            <Text bold inverse color={original ? undefined : color}>{original ? ' ORIGINAL ' : ` ${name.toUpperCase()} `}</Text>
            <Button key="flip" hotkey="o" variant="primary" onPress={() => update($, isOriginal, v => !v)}>{original ? `see ${name}` : 'see original'}</Button>
            <Button key="back" hotkey="b" onPress={() => update($, current, () => '')}>all skills</Button>
          </Box>
          {shownRun.status === 'running' && !original && cooking()}
          {shownRun.status === 'failed' && !original && <Text color="red">{shownRun.note}</Text>}
          {shown !== '' && <Markdown text={shown.slice(0, 30_000)} />}
        </Box>
      )
    }

    const columns = width >= 84 ? 2 : 1
    const tileWidth = Math.floor((width - (columns - 1)) / columns)
    const clip = (text: string) => {
      const room = Math.max(10, tileWidth - 6) * 2 - 4

      return text.length <= room ? text : `${text.slice(0, room).trimEnd()}…`
    }
    const tile = (s: Skill) => {
      const color = colorOf(s.name)
      const state = done[s.name]?.status

      return (
        <Box flexDirection="column" width={tileWidth} borderStyle={s.name === name ? 'bold' : 'round'} borderColor={color} paddingX={1}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold inverse color={color}>{` ${s.name} `}</Text>
            <Button key={`mute:${s.name}`} plain dimColor onPress={() => toggleMute($, s.name)}>mute</Button>
          </Box>
          <Button key={`pick:${s.name}`} plain onPress={() => pick($, s.name)}>
            <Box flexDirection="column">
              <Text>{clip(s.about)}</Text>
              <Box flexDirection="row" columnGap={2}>
                <Text bold color={color}>{state === 'done' ? '◆ done · open' : state === 'running' ? '● cooking' : state === 'failed' ? '✕ failed · retry' : '▶ try it'}</Text>
                {s.needsTools && <Text dimColor>text only here</Text>}
              </Box>
            </Box>
          </Button>
        </Box>
      )
    }

    // A result is read in the full window only. The side pane lists the skills.
    if (isFull && run && turn) {
      return page(
        <Box flexDirection="column" gap={1}>
          {pulse()}
          <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
            {live.map(s => (
              <Box flexDirection="row">
                <Text color={colorOf(s.name)}>{`${badge(s)} `}</Text>
                <Button key={`tab:${s.name}`} plain dimColor={s.name !== name} onPress={() => pick($, s.name)}>{s.name}</Button>
              </Box>
            ))}
          </Box>
          <Text dimColor wrap="truncate-end">{`you asked: ${turn.ask.replace(/\s+/g, ' ')}`}</Text>
          {heading('RESULT', hue)}
          {reader(run, turn)}
        </Box>,
        'tab switch · o original · b list · esc chat',
        scorecard()
      )
    }

    const isOpen = await read($, isMutedOpen)

    return page(
      <Box flexDirection="column" gap={1}>
        {pulse()}
        <Box flexDirection="column">
          {heading('ON THE BENCH')}
          <Box flexDirection="column" paddingLeft={2}>
            {turn ? <Text bold wrap="truncate-end">{turn.ask.replace(/\s+/g, ' ')}</Text> : <Text>Nothing yet. Ask something in the chat.</Text>}
          </Box>
        </Box>
        <Box flexDirection="column">
          {heading('SKILLS', ACCENT)}
          {all.length === 0 && <Text>No skills found in agent/skills of your workspace.</Text>}
          <Box flexDirection="row" flexWrap="wrap" columnGap={1}>{live.map(tile)}</Box>
        </Box>
        {hidden.length > 0 && (
          <Box flexDirection="column">
            {heading('MUTED')}
            <Box paddingLeft={2} flexDirection="column">
              <Button key="muted" plain dimColor onPress={() => update($, isMutedOpen, v => !v)}>{`${isOpen ? '▾ hide' : '▸ show'} (${hidden.length})`}</Button>
              {isOpen &&
                hidden.map(s => (
                  <Box flexDirection="row" columnGap={2}>
                    <Text dimColor>{`✕ ${s.name}`}</Text>
                    <Button key={`unmute:${s.name}`} plain onPress={() => toggleMute($, s.name)}>unmute</Button>
                  </Box>
                ))}
            </Box>
          </Box>
        )}
      </Box>,
      'tab switch · enter pick · esc chat'
    )
  })
}
