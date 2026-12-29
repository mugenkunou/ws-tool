import { expect, mock, test } from 'claude-code/testing'

import { lastExchange, parseSkill } from '../hooks/core'

const PANE = {
  plugin: 'ws-playground', component: 'Pane', requestId: 'ws-playground', surface: 'terminal',
  props: { title: 'Playground', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 50 }, view: {} },
} as const

test('a skill file gives its description, body and whether it wants tools', () => {
  const it = parseSkill('x', '---\nname: x\ndescription: "Do x."\n---\n\n# X\n```bash\nls\n```\n')
  expect([it.about, it.needsTools, it.body.startsWith('# X')]).toEqual(['Do x.', true, true])
})

test('the exchange is the last answer and the message it answered', () => {
  expect(lastExchange([
    { role: 'user', text: 'explain it' },
    { role: 'assistant', text: 'Let me look.' },
    { role: 'user', text: 'tool output', toolResults: [{}] },
    { role: 'assistant', text: 'The answer.' },
    { role: 'user', text: '<command-name>/ws-playground</command-name>\n<command-args></command-args>' },
  ])).toEqual({ ask: 'explain it', answer: 'The answer.' })
  expect(lastExchange([{ role: 'user', text: 'hi' }])).toBe(null)
})

test('picking a skill rewrites the answer, and muting hides it', async ($, on) => {
  const kept: Record<string, unknown> = {}
  let asked = ''
  on('command.register', () => ({ value: { command: 'ws-playground' } }) as never)
  on('command.run', () => ({ text: '' }) as never)
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }) as never)
  on('fs.list', () => ({ value: [{ name: 'ste', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }) as never)
  on('fs.read', () => ({ value: '---\ndescription: Simple English\n---\nUse short words.' }) as never)
  on('store.get', (_, e) => ({ value: kept[e.key] }) as never)
  on('store.set', (_, e) => {
    kept[e.key] = e.value
    return { value: undefined } as never
  })
  on('session.messages', () => ({ value: [{ role: 'user', text: 'why', toolUses: [] }, { role: 'assistant', text: 'Because of reasons.', toolUses: [] }] }) as never)
  on('ui.open', () => ({ value: { isPlaced: true } }) as never)
  const clock = mock.clock(on)
  on('model.complete', (_, e) => {
    asked = String(e.prompt)
    return { value: { isAnswered: true, text: 'Short.', usage: { input_tokens: 1, output_tokens: 1 } } } as never
  })
  await $.command.run({ command: 'ws-playground', args: '' } as never)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'pick:ste' })
  await clock.settle()
  expect(asked).toContain('Use short words.')
  expect(asked).toContain('Because of reasons.')
  await ui.unmount()
  const full = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'full' } })
  expect((await full.find({ type: 'Markdown' }))?.props.text).toBe('Short.')
  await full.press({ key: 'flip' })
  expect((await full.find({ type: 'Markdown' }))?.props.text).toBe('Because of reasons.')
  expect(await full.find({ type: 'Button', key: 'again' })).toBeUndefined()
  await full.unmount()
  // Back in the side pane, after Esc: the tiles, never the result.
  const side = await $.ui.mount(PANE)
  expect(await side.find({ type: 'Button', key: 'pick:ste' })).toBeDefined()
  expect(await side.find({ type: 'Markdown' })).toBeUndefined()
  expect(await side.find({ type: 'Text', text: /SCORECARD/ })).toBeUndefined()
  await side.unmount()
  const again = await $.ui.mount(PANE)
  await again.press({ key: 'mute:ste' })
  expect(kept.muted).toEqual(['ste'])
  expect(await again.find({ type: 'Button', key: 'pick:ste' })).toBeUndefined()
})
