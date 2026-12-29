import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Live, Mark, Phase, Piece } from '../types'
import { DEMO_LENGTH, DEMO_STEP_MS, demoAt } from './demo'
import { PHASES, SCHEMA, SYSTEM, digest, parse } from './mapper'
import { readUsage } from './usage'

const PANE = 'ws-map' // also the name of the command and of this skill
const TITLE = 'Mission map'
const MODEL = 'haiku'
const TICK_MS = 2_000
const GAP_MS = 25_000 // least time between two briefs while the agent works
const USAGE_MS = 10 * 60_000 // time between two reads of the plan usage
const EVENTS = 4 // tool calls that make a new brief worthwhile

const IDLE: Live = { isRunning: false, isSettling: false, startedAt: 0, endedAt: 0, visits: [] }
const brief = atom({ plugin: 'ws-map', key: 'brief' } as const, null, { shape: 'brief-2' })
const live = atom({ plugin: 'ws-map', key: 'live' } as const, IDLE, { shape: 'live-5' })
const demo = atom({ plugin: 'ws-map', key: 'demo' } as const, null, { shape: 'demo-6' })
const trouble = atom({ plugin: 'ws-map', key: 'trouble' } as const, '', { shape: 'trouble-1' })
const usage = atom({ plugin: 'ws-map', key: 'usage' } as const, [], { shape: 'usage-1' })
const context = atom({ plugin: 'ws-map', key: 'context' } as const, 0, { shape: 'context-1' })

let events = 0
let isDue = false
let isMapping = false
let mappedAt = 0
let usageAt = 0
let cursor: string | undefined

async function refresh($: EngineInterface) {
  const before = await read($, brief)
  let rows = cursor && before ? await $.session.messages({ after: cursor }) : null
  if (!Array.isArray(rows)) rows = await $.session.messages({ last: 120 })
  if (!Array.isArray(rows) || rows.length === 0) return
  const { isRunning } = await read($, live)
  const reply = await $.model.complete({
    model: MODEL,
    system: SYSTEM,
    maxTokens: 2000,
    schema: SCHEMA,
    prompt: `PREVIOUS BRIEF\n${before ? JSON.stringify(before) : 'none'}\n\nTHE AGENT IS ${isRunning ? 'WORKING' : 'STOPPED'}\n\nNEW EVENTS\n${digest(rows)}`,
  })
  const next = reply.isAnswered ? parse(reply.text, before, isRunning) : null
  if (!next) {
    const reason = reply.isAnswered ? 'unreadable reply' : reply.reason
    await update($, trouble, () => `This brief may be out of date: the last update failed (${reason}).`)
    return
  }
  cursor = rows.at(-1)?.uuid ?? cursor
  await update($, brief, () => next)
  await update($, trouble, () => '')
  await update($, live, l => {
    const visits = before && before.goal !== next.goal ? [] : l.visits

    return { ...l, visits: visits.at(-1) === next.phase ? visits : [...visits, next.phase].slice(-100) }
  })
}

// A pane nobody sees costs nothing.
const isSeen = async ($: EngineInterface) => (await $.ui.panes()).some(p => p.id === PANE && p.isPlaced)

async function tickUsage($: EngineInterface) {
  if (!(await isSeen($))) return
  // The session knows its context without asking anyone, so this bar is live.
  const percent = (await $.session.usage()).context.percent ?? 0
  if (percent !== (await read($, context))) await update($, context, () => percent)
  const now = await $.clock.now()
  if (now - usageAt < USAGE_MS) return
  usageAt = now
  const bars = await readUsage($)
  if (bars) await update($, usage, () => bars)
}

async function tick($: EngineInterface) {
  if (isMapping || !(isDue || events >= EVENTS)) return
  const now = await $.clock.now()
  if (!isDue && now - mappedAt < GAP_MS) return
  if (!(await isSeen($))) return
  isMapping = true
  isDue = false
  events = 0
  mappedAt = now
  try {
    await refresh($)
  } catch (error) {
    await update($, trouble, () => `This brief may be out of date: the last update failed (${String(error).slice(0, 160)}).`)
  } finally {
    isMapping = false
    // A turn that ended meanwhile asked for one more read.
    if (!isDue) await update($, live, l => ({ ...l, isSettling: false }))
  }
}

// The two panes are no work to map.
const isWsSkill = (name: string) => name.startsWith('ws-') && name !== PANE && name !== 'ws-playground'
/** Not awaited: the skill runs whether the pane opens or not. */
function openFor($: EngineInterface) {
  isDue = true
  void $.ui.open({ id: PANE, title: TITLE }).catch(() => undefined)
}

let demoRun = 0
async function playDemo($: EngineInterface) {
  const run = ++demoRun
  const startedAt = await $.clock.now()
  const step = async (i: number) => {
    if (run !== demoRun) return
    await update($, demo, () => demoAt(i, startedAt))
    if (i + 1 < DEMO_LENGTH) $.clock.after(DEMO_STEP_MS, () => void step(i + 1))
  }
  await step(0)
}
async function stopDemo($: EngineInterface) {
  demoRun++
  await update($, demo, () => null)
}

// The phase lends its color to the whole pane, working or stopped. Headings
// start at column 0, all text at column 2.
const HUE: Record<Phase, string> = { plan: '#b794f6', build: '#5fa8ff', test: '#2ec4c4', feedback: '#f0a050' }
const LOOK: Record<Mark, { glyph: string; word: string; color?: string; dim?: boolean }> = {
  going: { glyph: '●', word: 'in progress' },
  todo: { glyph: '○', word: 'to do' },
  done: { glyph: '◆', word: 'done', color: 'green' },
  no: { glyph: '✕', word: 'dropped', dim: true },
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: PANE,
      description: 'Mission map: the goal, where the work stands, and what needs your decision',
      argumentHint: '[demo | now | off]',
      immediate: true,
    })
    // The pane stays closed until the person or a ws-* skill opens it.
    if (e.isInteractive) {
      $.clock.every(TICK_MS, () => {
        void tick($)
        void tickUsage($)
      })
    }

    return next(e)
  })

  on('command.run', { command: PANE }, async ($, e) => {
    const word = e.args.trim()
    if (word === 'off') {
      await stopDemo($)
      await $.ui.close({ id: PANE })
      return { text: 'Mission map closed. /ws-map opens it again.' }
    }
    await $.ui.open({ id: PANE, title: TITLE })
    if (word === 'demo') {
      await playDemo($)
      return { text: 'Playing a made-up 30-second project in the pane. /ws-map returns to your own.' }
    }
    await stopDemo($)
    isDue = true
    if (word === 'now') usageAt = 0

    return { text: 'Mission map open.' }
  })

  // A ws-* skill opens the pane: typed by the person here, started by the agent
  // in tool.call below. (skill.prompt covers both but skips a person's plugins.)
  on('command.run', ($, e, next) => {
    if (isWsSkill(e.command)) openFor($)

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const startedAt = await $.clock.now()
      if (await read($, demo)) await stopDemo($)
      await update($, live, l => ({ ...l, isRunning: true, isSettling: false, startedAt }))
      isDue = true
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      const endedAt = await $.clock.now()
      await update($, live, l => ({ ...l, isRunning: false, isSettling: true, endedAt }))
      isDue = true
    }

    return next(e)
  })

  on('tool.call', ($, e, next) => {
    if (e.agentId === undefined) events++
    if (e.tool === 'Skill' && isWsSkill(e.skill)) openFor($)

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const playing = await read($, demo)
    const it = playing ? playing.brief : await read($, brief)
    const now = playing ? playing.live : await read($, live)
    const problem = await read($, trouble)
    const width = Math.max(24, e.props.bodyColumns)
    const accent = HUE[it?.phase ?? 'plan']

    const pulse =
      e.surface === 'terminal'
        ? (() => {
            const { Client } = $.ui.resolve(e)
            return <Client key="pulse" module="./pulse.tsx" width={width} height={1} props={{ isRunning: now.isRunning, startedAt: now.startedAt, endedAt: now.endedAt, color: accent }} />
          })()
        : <Text bold color={accent}>{now.isRunning ? 'LIVE' : 'STANDBY'}</Text>

    // Every section opens with the same line: its name, then a rule to the edge.
    const heading = (title: string, isHot = false) => (
      <Text>
        <Text bold color={isHot ? accent : undefined}>{title}</Text>
        <Text dimColor>{` ${'─'.repeat(Math.max(0, width - title.length - 1))}`}</Text>
      </Text>
    )
    const bars = [{ name: 'Context', percent: await read($, context) }, ...(await read($, usage))]
    const meters = () => {
      if (e.surface !== 'terminal') return bars.map(b => <Text color={accent}>{`${b.name}: ${Math.round(b.percent)}%`}</Text>)
      const { Client } = $.ui.resolve(e)

      return <Client key="meters" module="./meters.tsx" width={width} height={bars.length} props={{ bars, isRunning: now.isRunning }} />
    }
    // The usage stays at the foot of the pane, however short the brief is.
    const page = (body: JSX.Element) => (
      <Box flexDirection="column" justifyContent="space-between" gap={1} minHeight={e.props.placement === 'dock' ? e.props.scroll.bodyRows : undefined}>
        {body}
        <Box flexDirection="column">
          {heading('USAGE', true)}
          {meters()}
        </Box>
      </Box>
    )

    if (!it) {
      return page(
        <Box flexDirection="column" gap={1}>
          {pulse}
          <Text>{now.isRunning ? 'Writing the first brief. It takes a few seconds.' : 'No mission yet. Ask for something in the chat.'}</Text>
          {problem !== '' && <Text>{problem}</Text>}
          <Text dimColor>/ws-map demo plays a made-up project.</Text>
        </Box>
      )
    }

    const piece = (p: Piece) => {
      const look = p.mark === 'going' ? { ...LOOK.going, color: accent } : LOOK[p.mark]

      return (
        <Box flexDirection="column">
          <Box flexDirection="row" justifyContent="space-between" columnGap={2}>
            <Text bold={!look.dim} dimColor={look.dim} color={look.color}>{`${look.glyph} ${p.name}`}</Text>
            <Box flexShrink={0}>
              <Text dimColor>{look.word}</Text>
            </Box>
          </Box>
          <Box paddingLeft={2}>
            <Text dimColor={look.dim}>{p.line}</Text>
          </Box>
        </Box>
      )
    }

    return page(
      <Box flexDirection="column" gap={1}>
        {pulse}
        <Box flexDirection="column">
          {heading('GOAL')}
          <Box flexDirection="column" paddingLeft={2}>
            <Text bold>{it.goal}</Text>
            <Text>
              {PHASES.map((phase, i) => {
                const times = now.visits.filter(v => v === phase).length
                const isHere = phase === it.phase

                return (
                  <Text>
                    {i > 0 && '  '}
                    <Text bold={isHere} inverse={isHere} color={isHere || times > 0 ? HUE[phase] : undefined} dimColor={!isHere && times === 0}>
                      {` ${phase}${times > 1 ? ` ×${times}` : ''} `}
                    </Text>
                  </Text>
                )
              })}
            </Text>
          </Box>
        </Box>
        <Box flexDirection="column">
          {heading(now.isRunning ? 'NOW' : now.isSettling ? 'RESULT (reading)' : 'RESULT', true)}
          <Box flexDirection="column" paddingLeft={2}>
            <Text>{it.status}</Text>
            {it.why !== '' && now.isRunning && <Text dimColor>{it.why}</Text>}
          </Box>
        </Box>
        {it.calls.length > 0 && !now.isRunning && !now.isSettling && (
          <Box flexDirection="column">
            {heading('YOUR MOVE', true)}
            {it.calls.map((call, i) => (
              <Box flexDirection="column" paddingLeft={2}>
                <Text bold>{it.calls.length > 1 ? `${i + 1}. ${call.ask}` : call.ask}</Text>
                {call.suggest !== '' && <Text>{`→ ${call.suggest}`}</Text>}
              </Box>
            ))}
          </Box>
        )}
        <Box flexDirection="column">
          {heading('PROGRESS')}
          {it.points.length === 0 ? (
            <Box paddingLeft={2}>
              <Text dimColor>Nothing to report yet.</Text>
            </Box>
          ) : (
            <Box flexDirection="column" gap={1}>{it.points.map(piece)}</Box>
          )}
        </Box>
        {it.direction.length > 0 && (
          <Box flexDirection="column">
            {heading('DIRECTION')}
            {it.direction.map(p => (
              <Box flexDirection="row">
                <Box width={2} flexShrink={0}>
                  <Text dimColor={p.mark === 'no'} color={p.mark === 'no' ? undefined : 'green'}>{p.mark === 'no' ? '✕' : '◆'}</Text>
                </Box>
                <Text dimColor={p.mark === 'no'}>{p.text}</Text>
              </Box>
            ))}
          </Box>
        )}
        {problem !== '' && !playing && <Text dimColor>{problem}</Text>}
      </Box>
    )
  })
}
