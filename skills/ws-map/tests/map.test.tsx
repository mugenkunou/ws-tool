import { expect, test } from 'claude-code/testing'

import { demoAt, DEMO_LENGTH } from '../hooks/demo'
import { digest, parse } from '../hooks/mapper'
import { colorAt } from '../hooks/meters'
import { parseUsage } from '../hooks/usage'

const PANE = {
  plugin: 'ws-map', component: 'Pane', requestId: 'ws-map', surface: 'terminal',
  props: { title: 'Mission map', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 50 }, view: {} },
} as const
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ mark: 'done', text: `point ${i}`, name: `piece ${i}`, line: 'x' }))
const reply = (more: object) => JSON.stringify({ goal: 'g', phase: 'build', status: 's', why: 'w', points: [], calls: [], direction: [], ...more })

test('the brief is capped to one screen, whatever the model returns', () => {
  const it = parse(reply({ points: many(20), direction: many(20), calls: Array(9).fill({ ask: 'a?', suggest: '' }) }), null, false)!
  expect([it.points.length, it.direction.length, it.calls.length]).toEqual([3, 4, 3])
})

test('stopped is the person\'s turn and working is not, whatever the model says', () => {
  expect(parse(reply({ phase: 'build' }), null, false)?.phase).toBe('feedback')
  const before = parse(reply({ phase: 'test' }), null, true)
  expect(parse(reply({ phase: 'feedback', calls: [{ ask: 'a?', suggest: '' }] }), before, true)).toMatchObject({ phase: 'test', calls: [] })
  expect(parse('sorry, no', null, true)).toBe(null)
})

test('the digest keeps what was said and shortens what was run', () => {
  const said = 'word '.repeat(300).trim()
  const out = digest([{ role: 'user', text: said, toolUses: [{ tool: 'Bash', input: { command: 'SECRET-COMMAND', description: 'Run the tests' } }], toolResults: [{ text: 'x'.repeat(9000) }] }])
  expect(out).toContain(said)
  expect(out).toContain('Run the tests')
  expect(out.includes('SECRET-COMMAND')).toBe(false)
  expect(out.length).toBeLessThan(said.length + 500)
})

test('every phase draws the same sections, and lights its own chip', async ($, on) => {
  let at = 0
  on('state.get', (_, e, next) =>
    e.key === 'demo' ? ({ value: { value: { shape: 'demo-6', value: demoAt(at, 0) }, version: 1 } } as never) : next(e))
  for (at = 0; at < DEMO_LENGTH; at++) {
    const ui = await $.ui.mount(PANE)
    for (const name of ['GOAL', demoAt(at, 0)!.live.isRunning ? 'NOW' : 'RESULT', 'PROGRESS', 'DIRECTION', 'USAGE']) {
      expect(await ui.find({ type: 'Text', text: new RegExp(`^${name}$`) })).toBeDefined()
    }
    const chips = await ui.findAll({ type: 'Text', text: new RegExp(`^ ${demoAt(at, 0)!.brief.phase}( ×2)? $`) })
    expect(chips.some(c => c.props.inverse === true)).toBe(true)
    await ui.unmount()
  }
})

test('only /ws-map and the ws-* skills open the pane, never the start of a session', async ($, on) => {
  const opened: string[] = []
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } } as never
  })
  on('command.register', () => ({ value: { command: 'ws-map' } }) as never)
  on('clock.every', () => ({ value: undefined }) as never)
  on('clock.now', () => ({ value: 0 }) as never)
  on('ui.panes', () => ({ value: [] }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }) as never)
  on('command.run', () => ({ text: '' }) as never)
  on('tool.call', () => ({ result: 'ok' }) as never)
  const typed = (command: string) => $.command.run({ command, args: '' } as never)
  const started = (skill: string) => $.tool.call({ tool: 'Skill', skill } as never)
  await $.session.start({ source: 'startup', isInteractive: true, cwd: '/' } as never)
  await typed('ste')
  await typed('ws-playground')
  await started('ste')
  expect(opened).toEqual([])
  for (const skill of ['ws-run', 'ws-write', 'ws-pinpoint', 'ws-audit']) await typed(skill)
  await started('ws-run')
  await typed('ws-map')
  expect(opened).toEqual(Array(6).fill('ws-map'))
})

test('the usage bars come from the text of /usage, and nothing else in it does', () => {
  const text = `Current session: 4% used · 58m of 5h · resets Dec 29, 4:20pm (Asia/Kolkata)
Current week (all models): 26% used · day 5 of 7 · resets Dec 31, 3:30pm (Asia/Kolkata)
Current week (Fable): 49% used · resets Dec 31, 3:30pm (Asia/Kolkata)

Last 24h · 485 requests · 25 sessions
  71%  Start fresh when you switch tasks`
  expect(parseUsage(text)).toEqual([{ name: 'Session', percent: 4 }, { name: 'Week', percent: 26 }, { name: 'Week Fable', percent: 49 }])
  expect(parseUsage('Not logged in')).toEqual([])
})

test('a bar runs through the phase colors and ends red', () => {
  expect([0, 0.3, 0.6, 0.85, 1, 2].map(colorAt)).toEqual([[183, 148, 246], [95, 168, 255], [46, 196, 196], [240, 160, 80], [255, 90, 90], [255, 90, 90]])
})
