import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { branchIn, readShell } from '../hooks/shell'
import { mask } from '../hooks/mask'
import { readRules } from '../hooks/rules'

const PANE = {
  plugin: 'session-board',
  component: 'Pane',
  requestId: 'session-board',
  props: {
    title: 'Session board',
    isFocused: false,
    bodyColumns: 70,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const RULES = JSON.stringify({
  commands: [{ command: 'bucket-[a-z]+\\.sh', kind: 'bucket', arg: 2 }],
  bucketHosts: ['[a-z0-9-]+\\.objects\\.example\\.com'],
})

declare const console: { log: (text: string) => void }

type Reply = { text: string; isError?: boolean; isRefused?: boolean }
type World = {
  /** Answers of Bash, by command. */
  bash: Record<string, Reply>
  /** What the observer replies, and the prompts it was sent. */
  replies: string[]
  asked: { prompt: string; model: string; maxTokens?: number }[]
  status: (string | undefined)[]
  /** What the mod itself sends into the session. */
  sent: Record<string, unknown>[]
  /** How long a call takes, by the mocked clock. */
  takes: { ms: number }
  /** Whether the session refuses what the mod sends. */
  refuses: { is: boolean }
}

/** The engine beneath the mod, with no git to ask unless `git` is given. */
const world = (on: On, git?: { root: string; branch: string }, cwd = '/work/app') => {
  const made: World = { bash: {}, replies: [], asked: [], status: [], sent: [], takes: { ms: 0 }, refuses: { is: false } }
  const clock = mock.clock(on, { now: 1_000_000 })
  on('command.register', () => ({ value: { command: 'board' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.status', (_, e) => {
    made.status.push(e.text)

    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.messages', () => ({ value: [] }))
  on('process.run', () =>
    git === undefined
      ? { value: { exitCode: 127, stdout: '', stderr: 'no git here', isStdoutTruncated: false, isStderrTruncated: false } }
      : { value: { exitCode: 0, stdout: `${git.root}\n${git.branch}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } },
  )
  on('prompt.submit', (_, e) => {
    if (e.origin.kind === 'plugin') {
      made.sent.push({ ...e })
      if (made.refuses.is) {
        return { drop: 'not now' }
      }
    }

    return { text: e.text }
  })
  on('session.state', (_, e) => ({ status: e.status }))
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: made.replies.shift() ?? '', toolUses: [], stopReason: 'tool_use', usage: null }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('model.complete', (_, e) => {
    made.asked.push({ prompt: e.prompt, model: e.model, maxTokens: e.maxTokens })
    const text = made.replies.shift()
    const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }

    return {
      value: text === undefined ? { isAnswered: false, reason: 'empty-reply', usage } : { isAnswered: true, text, usage },
    }
  })
  on('tool.call', async (_, e) => {
    if (made.takes.ms > 0) {
      await clock.sleep(made.takes.ms)
    }
    const reply = e.tool === 'Bash' ? made.bash[e.command] : undefined
    const text = reply?.text ?? ''

    if (reply?.isRefused === true) {
      return { deny: 'no' }
    }

    return reply?.isError === true ? { isError: true, result: text, text } : { result: {}, text }
  })

  return { ...made, clock }
}

const say = ($: Engine, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
const bash = ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command, description: '' })
const edit = ($: Engine, file_path: string) =>
  $.tool.call({ tool: 'Edit', file_path, old_string: 'a', new_string: 'b', replace_all: false })
const end = ($: Engine, answer: string) =>
  $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

type Node = { type: string; props?: Record<string, unknown>; children?: unknown }
const kids = (node: Node): unknown[] =>
  [node.children ?? node.props?.children ?? []].flat(9).filter(one => one !== null && one !== undefined && one !== false && one !== '')
const words = (one: unknown): string =>
  typeof one === 'object' && one !== null
    ? kids(one as Node).length === 0
      ? String((one as Node).props?.label ?? '')
      : kids(one as Node).map(words).join('')
    : String(one)
const wrap = (text: string, width: number, most: number): string[] => {
  const lines = ['']
  for (const word of text.split(' ')) {
    const last = lines.at(-1) ?? ''
    if (last !== '' && last.length + 1 + word.length > width) {
      lines.push(word)
    } else {
      lines[lines.length - 1] = last === '' && lines.length > 1 ? word : lines.length === 1 && last === '' && word === '' ? ' ' : last === '' ? word : `${last} ${word}`
    }
  }

  return lines.slice(0, most).map((line, i) => (line.length > width || (i === most - 1 && lines.length > most) ? `${line.slice(0, width - 1)}…` : line))
}
/** The tree as a terminal would lay it out, near enough to judge the layout. */
const sketch = (one: unknown, width: number): string[] => {
  if (typeof one !== 'object' || one === null) {
    return [String(one)]
  }
  const node = one as Node
  const props = node.props ?? {}
  if (node.type === 'Text') {
    return wrap(words(node), width, props.wrap === 'end' ? 1 : Number(props.maxLines ?? 9))
  }
  if (node.type === 'Button') {
    return [props.plain === true ? words(node) : `[ ${words(node)} ]`]
  }
  const edge = props.borderStyle === undefined ? 0 : 1
  const pad = Number(props.paddingX ?? props.paddingLeft ?? 0)
  const inside = width - 2 * edge - (props.paddingX === undefined ? pad : 2 * pad)
  let rows: string[]
  if (props.backgroundColor !== undefined) {
    const share = /^(\d+)%/.exec(String((kids(node)[0] as Node | undefined)?.props?.width ?? ''))?.[1]
    const full = Math.round((inside * Number(share ?? 0)) / 100)
    rows = ['█'.repeat(full) + '░'.repeat(Math.max(0, inside - full))]
  } else if (props.flexDirection === 'column') {
    rows = kids(node).flatMap((kid, i) => [...(i > 0 && Number(props.rowGap) > 0 ? [''] : []), ...sketch(kid, inside)])
  } else {
    let left = inside
    const cells = kids(node).map(kid => {
      const share = /^(\d+)%/.exec(String((kid as Node).props?.width ?? ''))?.[1]
      const cell = sketch(kid, share === undefined ? left : Math.floor(((inside - 2) * Number(share)) / 100))
      left -= Math.max(...cell.map(line => line.length)) + 1

      return cell
    })
    const wide = cells.map(cell => Math.max(0, ...cell.map(line => line.length)))
    const free = inside - wide.reduce((sum, each) => sum + each, 0)
    const gap = props.justifyContent === 'space-between' && cells.length > 1 ? Math.max(1, Math.floor(free / (cells.length - 1))) : 1
    rows = Array.from({ length: Math.max(0, ...cells.map(cell => cell.length)) }, (_, i) =>
      cells.map((cell, at) => (cell[i] ?? '').padEnd(wide[at] ?? 0)).join(' '.repeat(gap)).trimEnd(),
    )
    if (props.justifyContent === 'flex-end') {
      rows = rows.map(row => row.padStart(inside))
    }
  }
  rows = rows.map(row => ' '.repeat(pad) + row)

  return edge === 0
    ? rows
    : [`╭${'─'.repeat(width - 2)}╮`, ...rows.map(row => `│${row.padEnd(width - 2)}│`), `╰${'─'.repeat(width - 2)}╯`]
}

/** The pane as it stands, each open section as the person left it. */
const seen = async ($: Engine, props: Record<string, unknown> = {}): Promise<string> => {
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, ...props }, surface: 'terminal' })
  const text = sketch(await ui.drawn(), 70).join('\n')
  await ui.unmount()

  return text
}
const press = async ($: Engine, key: string) => {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key })
  await ui.unmount()
}
/** Every line the pane draws with all its sections open. */
const drawn = async ($: Engine): Promise<string> => {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  for (const one of await ui.findAll({ type: 'Button' })) {
    if (one.key?.startsWith('section:') === true && one.text.startsWith('▸')) {
      await ui.press({ key: one.key })
    }
  }
  const text = sketch(await ui.drawn(), 200).join('\n')
  await ui.unmount()

  return text
}

describe('standing on', () => {
  test('a branch switch, from git’s own output', async ($, on) => {
    const { bash: answers, status } = world(on)
    answers['git switch feature-x'] = { text: "Switched to branch 'feature-x'" }
    await say($, 'go')
    await bash($, 'git switch feature-x')

    expect(await drawn($)).toContain('• app ⎇ feature-x /work/app/')
    expect(status.at(-1)).toBe('feature-x')
  })

  test('a failed switch keeps the old branch', async ($, on) => {
    const { bash: answers } = world(on)
    answers['git status'] = { text: 'On branch master\nnothing to commit' }
    answers['git switch nope'] = { text: 'fatal: invalid reference: nope', isError: true }
    await bash($, 'git status')
    await bash($, 'git switch nope')

    expect(await drawn($)).toContain('app ⎇ master')
  })

  test('git, where it can be asked, is believed over the command', async ($, on) => {
    world(on, { root: '/work', branch: 'main' })
    await bash($, 'git checkout -q -b other || true')

    expect(await drawn($)).toContain('work ⎇ main /work/')
  })

  test('an ssh target, and what ran there', async ($, on) => {
    world(on)
    await bash($, "ssh -p 2222 admin@db1.example.com 'sudo systemctl restart nginx'")
    const board = await drawn($)

    expect(board).toContain('admin@db1.example.com')
    expect(board).toContain('@db1.example.com $ sudo systemctl restart nginx shared')
  })

  test('clusters, containers and registries', async ($, on) => {
    world(on)
    await bash($, 'kubectl --context prod -n web delete pod web-1')
    await bash($, 'docker exec -it -u root pg psql -c "select 1"')
    await bash($, 'docker push registry.example.com/app:1.2')
    const board = await drawn($)

    expect(board).toContain('⎈ prod › web')
    expect(board).toContain('▣ pg')
    expect(board).toContain('registry.example.com/')
    expect(board).toContain('▲ $ docker push registry.example.com/app:1.2 shared')
    expect(board).toContain('kubectl delete pod web-1 -n web (prod) shared')
  })

  test('a README read, and the note where none was', async ($, on) => {
    world(on, { root: '/work/app', branch: 'master' })
    await edit($, '/work/app/src/a.ts')
    expect(await drawn($)).toContain('No project rules read in app, yet changed')

    await $.tool.call({ tool: 'Read', file_path: '/work/app/README.md' })
    const board = await drawn($)
    expect(board).toMatch(/Rules read 1[\s\S]*README\.md/)
    expect(board).not.toContain('No project rules read')
  })
})

describe('checks', () => {
  test('three edits, a failing test, then a passing one', async ($, on) => {
    const { bash: answers, status } = world(on)
    for (const name of ['a', 'b', 'c']) {
      await edit($, `/work/app/${name}.ts`)
    }
    expect(await drawn($)).toContain('3 files changed since last check')

    answers['npm test'] = { text: 'Exit code 1\n1 failed', isError: true }
    await bash($, 'npm test')
    let board = await drawn($)
    expect(board).toContain('✗ $ npm test')
    expect(board).toContain('3 files changed since last check')
    expect(status.at(-1)).toBe('3 unchecked')

    answers['npm test'] = { text: '12 passed' }
    await bash($, 'npm test')
    board = await drawn($)
    expect(board).toContain('✓ $ npm test')
    expect(board).not.toContain('changed since last')
    expect(status.at(-1)).toBeUndefined()
  })

  test('a pipe hides the exit code: the output decides, or nobody does', async ($, on) => {
    const { bash: answers } = world(on)
    await edit($, '/work/app/a.ts')
    answers['pytest | tail -3'] = { text: '2 failed, 3 passed in 1s' }
    await bash($, 'pytest | tail -3')
    expect(await drawn($)).toContain('✗ $ pytest')

    answers['make check | tail -1'] = { text: 'done' }
    await bash($, 'make check | tail -1')
    const board = await drawn($)
    expect(board).toContain('? $ make check result unclear')
    expect(board).toContain('1 file changed since last check')
  })

  test('a session that works under /tmp has its files counted', () => {
    expect(readShell('echo x > a.ts', '/tmp/play').length).toBe(1)
    expect(readShell('echo x > /tmp/a.ts', '/work/app').length).toBe(0)
  })

  test('a check covers only its own repository, or its own file', async ($, on) => {
    world(on, { root: '/work/app', branch: 'master' })
    await edit($, '/work/app/a.sh')
    await edit($, '/work/app/b.sh')
    await edit($, '/work/other/c.sh')
    await bash($, 'bash -n a.sh')
    expect(await drawn($)).toContain('2 files changed since last passing check')
    await bash($, 'make test')
    expect(await drawn($)).toContain('1 file changed since last passing check')
  })

  test('an edit in the same command as its check is covered, one after is not', async ($, on) => {
    world(on)
    await bash($, "sed -i 's/a/b/' src/a.ts && npm test")
    expect(await drawn($)).not.toContain('changed since last')
    await bash($, "npm test && sed -i 's/a/b/' src/a.ts")
    expect(await drawn($)).toContain('1 file changed since last passing check')
  })
})

describe('changed', () => {
  test('a push names its target', async ($, on) => {
    world(on)
    await say($, 'push it')
    await bash($, 'git push origin feature-x')

    expect(await drawn($)).toContain('• ▲ $ git push origin feature-x in app shared')
  })

  test('a refused call changes nothing, a failed one says so', async ($, on) => {
    const { bash: answers } = world(on)
    answers['git push origin main'] = { text: 'error: failed to push', isError: true }
    await bash($, 'git push origin main')

    expect(await drawn($)).toContain('✗ $ git push origin main in app shared, failed')
  })
})

describe('secrets', () => {
  test('a password on a command line is never stored', async ($, on) => {
    const { asked, clock } = world(on)
    await say($, 'log in with password: hunter2hunter')
    await bash($, 'sudo mysql -p hunter2 --password "hunter3 hunter7" app')
    await bash($, 'curl -H "Authorization: Bearer abcdefgh12345" https://bob:hunter4@api.example.com/x')
    await bash($, "sshpass -p 'hunter8 hunter9' ssh db2 uptime")
    await bash($, 'TOKEN=hunter5 ssh db1 "sudo deploy --token=hunter6"')
    await end($, 'ok')
    await clock.advance(5)
    const board = await drawn($)

    expect(board).toContain('sudo mysql -p *** --password *** app')
    expect(board).toContain('api.example.com')
    expect(board).toContain('db2')
    expect(board).not.toMatch(/hunter|abcdefgh/)
    expect(asked.length).toBe(2)
    expect(JSON.stringify(asked)).not.toMatch(/hunter|abcdefgh/)
  })

  test('mask', () => {
    const SECRETS = [
      'export API_KEY=zzzsecret',
      '{"password": "zzzsecret"}',
      'the password is zzzsecret',
      'sshpass -p zzzsecret ssh x',
      'docker login -u me -p zzzsecret r.example.com',
      'echo zzzsecret | docker login --password-stdin',
      'curl -u me:zzzsecret https://x.example.com',
      'glpat-zzzsecretzzzsecret',
      '-----BEGIN RSA PRIVATE KEY-----\nzzzsecret\n-----END RSA PRIVATE KEY-----',
      'Authorization: Basic zzzsecret',
    ]
    for (const text of SECRETS) {
      expect(mask(text)).not.toContain('zzzsecret')
    }
    expect(mask('aGVsbG8gd29ybGQgaGVsbG8gd29ybGQ5NTk1OTU5')).toBe('***')
    for (const text of [
      '/home/me/Projects/shop-master-internal/README.md',
      'feature/PROJ-1234-add-the-login-button-to-home',
      'mkdir -p build && git push origin feature-x',
      'ssh -p 2222 db1',
    ]) {
      expect(mask(text)).toBe(text)
    }
  })
})

describe('the observer', () => {
  const SAID = JSON.stringify({
    items: [
      { kind: 'target', text: 'Merge request !153', quote: 'review MR 153' },
      { kind: 'constraint', text: 'Do not touch the CI file', quote: 'do not touch .gitlab-ci.yml' },
      { kind: 'target', text: 'Branch develop', quote: 'on the develop branch' },
    ],
  })

  test('one small call a prompt; what the user never wrote is dropped', async ($, on) => {
    const { asked, replies, clock } = world(on)
    replies.push(SAID)
    await say($, 'Review MR 153, do not touch .gitlab-ci.yml')
    expect(await drawn($)).toContain('“Review MR 153, do not touch .gitlab-ci.yml”')
    await clock.advance(5)
    const board = await drawn($)

    expect(board).toContain('• on Merge request !153')
    expect(board).toContain('• limit Do not touch the CI file')
    expect(board).not.toContain('develop')
    expect(asked.length).toBe(1)
    expect(asked[0]?.model).toBe('haiku')
    expect(asked[0]?.maxTokens).toBe(400)
  })

  test('a failed call falls back to the prompt; a long one is capped', async ($, on) => {
    const { asked, clock } = world(on)
    await say($, `Fix the parser. ${'x y '.repeat(5000)}`)
    await clock.advance(5)

    expect(await drawn($)).toContain('“Fix the parser.')
    expect(asked[0]?.prompt.length ?? 0).toBeLessThan(6001)
  })

  test('decisions of a turn, once, and none for a small quiet turn', async ($, on) => {
    const { asked, replies, status, clock } = world(on)
    await $.command.run({ command: 'board', args: 'on', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 80 } })
    await end($, 'Hello.')
    await clock.advance(5)
    expect(asked.length).toBe(0)

    replies.push(JSON.stringify({ decisions: [{ chosen: 'patch release 1.6.1', alternative: 'minor release 1.7.0', basis: 'assumed' }] }))
    replies.unshift('{"items":[]}')
    await say($, 'Release it')
    await clock.advance(5)
    asked.length = 0
    await $.turn.start({ text: '', turnId: 't1' })
    await bash($, 'git log -3')
    await end($, 'z '.repeat(9000))
    await clock.advance(5)

    expect(asked.length).toBe(1)
    expect(asked[0]?.prompt).toContain('Release it')
    expect(asked[0]?.prompt).toContain('Bash: git log -3')
    expect(asked[0]?.prompt.length ?? 0).toBeLessThan(6001)
    expect(await drawn($)).toContain('patch release 1.6.1, not minor release 1.7.0 assumed')
    expect(status.at(-1)).toBe('1 decision')
  })

  test('switched off: prompts as typed, no model call; clear empties', async ($, on) => {
    const { asked, clock } = world(on)
    const run = (args: string) =>
      $.command.run({ command: 'board', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 80 } })
    await run('off')
    for (const text of ['first prompt', 'second prompt', 'third prompt', `fourth ${'long '.repeat(40)}`]) {
      await say($, text)
    }
    await bash($, 'git push origin a')
    await end($, 'z '.repeat(500))
    await clock.advance(5)
    let board = await drawn($)

    expect(asked.length).toBe(0)
    expect(board).not.toContain('first prompt')
    expect(board).toContain('“second prompt”')
    expect(board).toContain('“third prompt”')
    expect(board).toContain('• “fourth long')
    expect(board).toContain('observer off')

    await run('clear')
    board = await drawn($)
    expect(board).not.toContain('prompt')
    expect(board).not.toContain('git push')
    expect(board).toContain('observer off')
  })

  test('a notification is no prompt of the user’s', async ($, on) => {
    const { asked, clock } = world(on)
    await $.prompt.submit({ text: 'task done', wait: false, origin: { kind: 'task-notification' } })
    await clock.advance(5)

    expect(asked.length).toBe(0)
    expect(await drawn($)).not.toContain('task done')
  })
})

test('a busy board stays short while its sections are closed, on every surface', async ($, on) => {
  world(on)
  for (let i = 0; i < 12; i += 1) {
    await say($, `prompt ${i} ${'word '.repeat(30)}`)
    await edit($, `/work/app/f${i}.ts`)
    await bash($, `git tag v${i}`)
    await bash($, `ssh host${i} make test`)
  }
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(sketch(await ui.drawn(), 70).length).toBeLessThan(26)
    await ui.press({ key: 'section:changed' })
    expect(await ui.find({ type: 'Text', text: /^\+18 more$/ })).toBeDefined()
    await ui.press({ key: 'section:changed' })
    await ui.unmount()
  }
})

describe('now', () => {
  const start = ($: Engine) => $.turn.start({ text: '', turnId: 't1' })
  const run = ($: Engine, command: string, description: string) => $.tool.call({ tool: 'Bash', command, description })

  test('a call in flight, by its own description, with the times', async ($, on) => {
    const { clock, takes, replies } = world(on)
    await start($)
    expect(await seen($)).toContain('Thinking')
    replies.push('## Plan\n\nCheck 2/4: is the **registry** up?')
    for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'haiku', messageCount: 1 })) {
      // Only its end matters.
    }
    takes.ms = 30_000
    const call = run($, 'helm list', 'List the releases with password=hunter2')
    await clock.advance(12_000)
    let pane = await seen($)
    expect(pane).toContain('● Working')
    expect(pane).toContain('12s · 1 step')
    expect(pane).toContain('List the releases with password=***')
    expect(pane).toContain('“Check 2/4: is the registry up?”')
    await clock.advance(20_000)
    await call
    pane = await seen($)
    expect(pane).toContain('Thinking')
    await end($, 'All good.')
    pane = await seen($)
    expect(pane).toContain('● Idle')
    expect(pane).toContain('last turn 32s · 1 step')
    expect(pane).not.toContain('Check 2/4')
  })

  test('a long sleep is a wait of a known length', async ($, on) => {
    const { clock, takes } = world(on)
    await start($)
    takes.ms = 240_000
    const call = run($, 'sleep 240', 'Wait for the token limit to lift')
    await clock.advance(130_000)
    const pane = await seen($)
    expect(pane).toContain('Waiting on a long command')
    expect(pane).toContain('waiting (2m 10s of about 4m)')
    expect(pane).toContain('█')
    expect(pane).toContain('▲ Command silent for 2m 10s')
    await clock.advance(120_000)
    await call
    expect(await seen($)).not.toContain('silent')
  })

  test('a command turns into a wait after 45 seconds; a subagent does not', async ($, on) => {
    const { clock, takes } = world(on)
    await start($)
    takes.ms = 200_000
    const call = run($, 'make world', 'Build it')
    const agent = $.tool.call({ tool: 'Agent', description: 'Read the logs', prompt: 'x', subagent_type: 'Explore' })
    await clock.advance(40_000)
    expect(await seen($)).toContain('+1 more running')
    await clock.advance(10_000)
    expect(await seen($)).toContain('waiting (50s)')
    await clock.advance(160_000)
    await Promise.all([call, agent])
    const alone = $.tool.call({ tool: 'Agent', description: 'Read the logs', prompt: 'x', subagent_type: 'Explore' })
    await clock.advance(150_000)
    const pane = await seen($)
    expect(pane).toContain('subagent: Read the logs')
    expect(pane).toContain('● Working')
    expect(pane).not.toContain('silent')
    await clock.advance(60_000)
    await alone
  })

  test('waiting for the person', async ($, on) => {
    const { clock, takes } = world(on)
    await start($)
    takes.ms = 5000
    const call = run($, 'rm -rf build', 'Remove the build')
    await clock.advance(1)
    await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
    expect(await seen($)).toContain('Allow this? Remove the build')
    // Nothing can be sent past a question that is open.
    expect(await seen($)).not.toContain('Wrap up')
    await $.session.state({ status: 'busy' })
    expect(await seen($)).toContain('● Working')
    await clock.advance(5000)
    await call
    await end($, 'Shall I push it?')
    expect(await seen($)).toContain('It ended with a question.')
  })

  test('above the prompt, all of it fits in a few rows', async ($, on) => {
    const { clock, takes } = world(on)
    await say($, 'go')
    await start($)
    await bash($, 'kubectl --context prod -n web get pods')
    takes.ms = 60_000
    const call = run($, 'sleep 60', 'Wait a minute')
    await clock.advance(10_000)
    const pane = await seen($, { placement: 'inline' })
    expect(pane.split('\n').length).toBeLessThan(11)
    expect(pane).toMatch(/WHERE ⎈ prod › web \/work\/app\/ +CHECKS none/)
    expect(pane).toMatch(/▸ You said 1.*▸ Standing on 2/)
    expect(pane).toContain('Wrap up')
    await clock.advance(60_000)
    await call
  })

  test('the buttons send one message each into the running turn, and only then', async ($, on) => {
    const { sent } = world(on)
    expect(await seen($)).not.toContain('Wrap up')
    await start($)
    expect(await seen($)).toContain('[ What are you doing? ] [ Wrap up ]')
    await press($, 'steer:wrap')
    await press($, 'steer:status')
    expect(sent.map(one => [one.text, one.wait])).toEqual([
      ['wrap up: give me the answer with what is proven so far', false],
      ['status? one line, then continue', false],
    ])
    expect(await seen($, { placement: 'widget' })).not.toContain('Wrap up')
    await end($, 'ok')
    expect(await seen($)).not.toContain('Wrap up')
  })
})

describe('a steering message the session refuses', () => {
  const refuse = (on: On, draft: string) => {
    const filled: string[] = []
    const made = world(on)
    made.refuses.is = true
    on('ui.toast', () => ({ value: undefined }))
    on('prompt.read', () => ({ value: { text: draft, cursor: 0 } }))
    on('prompt.fill', (_, e) => {
      filled.push(e.text)

      return { isFilled: true, text: e.text, cursor: e.text.length }
    })

    return filled
  }

  test('goes to the empty prompt box', async ($, on) => {
    const filled = refuse(on, '')
    await $.turn.start({ text: '', turnId: 't1' })
    await press($, 'steer:status')
    expect(filled).toEqual(['status? one line, then continue'])
    expect(await seen($)).toContain('In your prompt box: press Enter to send')
  })

  test('never overwrites a draft', async ($, on) => {
    const filled = refuse(on, 'half a thought')
    await $.turn.start({ text: '', turnId: 't1' })
    await press($, 'steer:status')
    expect(filled).toEqual([])
    expect(await seen($)).toContain('Type any time: it is read between steps')
  })
})

describe('attention', () => {
  const start = ($: Engine) => $.turn.start({ text: '', turnId: 't1' })

  test('15 requests to one host in a turn; ten are fine; the next turn starts over', async ($, on) => {
    world(on)
    await start($)
    for (let i = 0; i < 15; i += 1) {
      if (i === 10) {
        expect(await seen($)).not.toContain('▲')
      }
      await bash($, `curl -s https://reg.example.com/v2/${i}`)
    }
    expect(await seen($)).toContain('▲ 15 requests to reg.example.com')
    await start($)
    expect(await seen($)).not.toContain('▲')
  })

  test('a loop inside a pod shows while it still runs; a refused one leaves nothing', async ($, on) => {
    const { clock, takes, bash: answers } = world(on)
    await start($)
    answers['while :; do curl https://b.example.com; done'] = { text: '', isRefused: true }
    await bash($, 'while :; do curl https://b.example.com; done')
    expect(await seen($)).not.toContain('▲')
    takes.ms = 1000
    const call = bash($, `kubectl exec -n web api-1 -- sh -c 'for i in $(seq 1 30); do curl -s https://reg.example.com/token & done; wait'`)
    await clock.advance(1)
    expect(await seen($)).toContain('▲ About 30 requests in a loop to reg.example.com')
    await clock.advance(1000)
    await call
    expect(await seen($)).toContain('▲ About 30 requests in a loop to reg.example.com')
  })

  test('a file written into ~/Workspace from a session in another repository', async ($, on) => {
    world(on, { root: '/home/me/app', branch: 'main' }, '/home/me/app')
      await $.session.start({ cwd: '/home/me/app', surface: 'desktop', isInteractive: true })
    await say($, 'check it')
    await $.tool.call({ tool: 'Write', file_path: '/home/me/Workspace/references/reg.md', content: 'x' })
    const pane = await seen($)
    expect(pane).toContain('1 file written outside app: ~/Workspace/references/')
    // Prose needs no check.
    expect(pane).not.toContain('unchecked')
  })

  test('done, it says, over a failed check', async ($, on) => {
    const { bash: answers } = world(on)
    await start($)
    answers['npm test'] = { text: '1 failed', isError: true }
    await bash($, 'npm test')
    await end($, 'All done, the parser is fixed.')
    expect(await seen($)).toContain('▲ Says done, but this check failed: npm test')
    await start($)
    await end($, 'Done, but one test still fails.')
    expect(await seen($)).not.toContain('Says done')
  })

  test('edits under way are no alarm; left unchecked at the end they are', async ($, on) => {
    world(on)
    await start($)
    await edit($, '/work/app/a.ts')
    expect(await seen($)).not.toContain('since last check')
    expect(await seen($)).toContain('1 unchecked')
    await end($, 'ok')
    expect(await seen($)).toContain('▲ 1 file changed since last check')
  })
})

describe('tiles and sections', () => {
  test('nothing changed, nothing checked: a calm board with no empty section', async ($, on) => {
    world(on, { root: '/work/app', branch: 'main' })
    await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
    const pane = await seen($)
    expect(pane).toMatch(/WHERE.*CHECKS.*CHANGED/)
    expect(pane).toMatch(/app .*none .*nothing/)
    expect(pane).toContain('main')
    expect(pane).toContain('▸ Standing on 1')
    expect(pane).not.toMatch(/Decisions|You said|▲/)
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect((await ui.find({ type: 'Text', text: /^nothing$/ }))?.props.color).toBe('success')
    await ui.unmount()
  })

  test('the places of a long look, each with its sign, two by rules of the person', async ($, on) => {
    const root = '/home/me/Workspace/experiments/image-sync'
    const { bash: answers } = world(on, undefined, root)
    on('env.get', () => ({ value: '/home/me' }))
    on('fs.read', (_, e) => {
      expect(e.path).toBe('/home/me/.config/ws/session-board.json')

      return { value: RULES }
    })
    const exec = `k="kubectl --context internal -n registry --request-timeout=200s"\n$k exec deploy/image-sync -c image-sync -- sh -c 'tail -n 50 /var/log/image-sync.log' 2>&1`
    answers[exec] = {
      text: 'GET https://registry.example.com/v2/shop/base/tags/list 400\nPUT https://shop-manifests.objects.example.com/base/latest 200\nsee https://docs.example.com/x',
    }
    await $.session.start({ cwd: root, surface: 'terminal', isInteractive: true })
    await say($, 'Are the daemons syncing?')
    await bash($, 'cd ~/Workspace; bash scripts/image-check.sh shop/base:v1.3 2>&1')
    await bash($, 'cd ~/Workspace; bash scripts/bucket-list.sh shop shop-ext-manifests eu --json 2>&1')
    await bash($, exec)
    const pane = await seen($)
    expect(pane).toMatch(/│ ⎈ internal › registry +│/)
    expect(pane).toMatch(/│ ~\/Workspace\/ +│/)

    await press($, 'section:standing')
    await bash($, 'cd ~/Workspace/experiments/image-sync; ls docs')
    await $.tool.call({ tool: 'Read', file_path: '/home/me/Workspace/references/RUNBOOKS.md' })
    await bash($, 'cd ~/Workspace; bash scripts/run-tests.sh; kubectl --context internal -n registry rollout restart deploy/image-sync')
    for (const key of ['rules', 'checks', 'changed']) {
      await press($, `section:${key}`)
    }
    const open = await seen($)
    console.log(open)
    for (const row of [
      '~/Workspace/experiments/image-sync/',
      '~/Workspace/',
      '⎈ internal › registry',
      'deploy/image-sync',
      'registry.example.com/ in output',
      'bucket://shop-ext-manifests',
      'bucket://shop-manifests objects.example.com in output',
      '~/Workspace/references/RUNBOOKS.md',
      '$ bash scripts/run-tests.sh',
      '▲ $ kubectl rollout restart',
    ]) {
      expect(open).toContain(row)
    }
    expect(open).not.toContain('docs.example.com')
  })

  test('one colour to a kind; no kind takes a warning colour', async ($, on) => {
    world(on, { root: '/work/app', branch: 'main' })
    await bash($, 'git status')
    await bash($, 'kubectl --context prod -n web get pods')
    await press($, 'section:standing')
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    const colors = async (text: RegExp) =>
      new Set((await ui.findAll({ type: 'Text', text })).map(one => one.props.color).filter(one => one !== undefined))
    expect([...(await colors(/^⎈ prod › web$/))]).toEqual(['ide'])
    expect([...(await colors(/^ ⎇ main$/))]).toEqual(['merged'])
    await ui.unmount()
  })

  test('/board closes an open board and opens a closed one', async ($, on) => {
    world(on)
    const run = (args: string) => $.command.run({ command: 'board', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
    expect(JSON.stringify(await run(''))).toContain('opened')
    expect(JSON.stringify(await run(''))).toContain('closed')
    expect(JSON.stringify(await run(''))).toContain('opened')
    expect(JSON.stringify(await run('close'))).toContain('closed')
  })

  test('/board help says what the signs mean', async ($, on) => {
    world(on)
    const said = await $.command.run({ command: 'board', args: 'help', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 80 } })
    expect(JSON.stringify(said)).toContain('⎈ cluster › namespace')
  })

  test('where follows the commands', async ($, on) => {
    world(on)
    await bash($, 'kubectl --context prod -n web get pods')
    expect(await seen($)).toMatch(/│ ⎈ prod › web /)
    await bash($, 'ssh db1 uptime')
    expect(await seen($)).toMatch(/│ @db1 /)
    await bash($, 'git status')
    expect(await seen($)).toMatch(/│ app ⎇ \? /)
  })

  test('a section opens and closes by its own row', async ($, on) => {
    world(on)
    await bash($, 'npm test')
    expect(await seen($)).toContain('▸ Checks 1')
    expect(await seen($)).not.toContain('✓ $ npm test')
    await press($, 'section:checks')
    expect(await seen($)).toContain('▾ Checks 1')
    expect(await seen($)).toContain('✓ $ npm test')
    await press($, 'section:checks')
    expect(await seen($)).not.toContain('✓ $ npm test')
  })
})

describe("the person's own rules", () => {
  test('a wrong file says what is wrong', () => {
    expect(readRules('{}')).toEqual({ commands: [], bucketHosts: [] })
    for (const [text, why] of [
      ['{', 'not valid JSON'],
      ['[]', 'must be a JSON object'],
      ['{"commands":{}}', 'commands must be a list'],
      ['{"commands":[null]}', 'commands[0].kind must be one of'],
      ['{"commands":[{"command":"x","kind":"bucket","arg":0}]}', 'commands[0].arg must be 1 or more'],
      ['{"bucketHosts":["("]}', 'bucketHosts[0] is not a valid pattern'],
    ] as const) {
      expect(() => readRules(text)).toThrow(why)
    }
  })

  test('a wrong file is told in a toast, and the board works on', async ($, on) => {
    world(on)
    const toasts: string[] = []
    on('env.get', () => ({ value: '/home/me' }))
    on('fs.read', () => ({ value: '{' }))
    on('ui.toast', (_, e) => {
      toasts.push(JSON.stringify(e))

      return { value: undefined }
    })
    await bash($, 'bash scripts/bucket-list.sh shop shop-ext-manifests')
    await bash($, 'ssh db1 uptime')
    expect(toasts.join()).toContain('session-board.json not used: not valid JSON')
    expect(toasts.length).toBe(1)
    const pane = await seen($)
    expect(pane).toContain('@db1')
    expect(pane).not.toContain('bucket://')
  })
})

/** Not checks: the pane in three states, printed when the tests run. */
test('sketches', async ($, on) => {
  const { clock, takes, replies, bash: answers } = world(on, { root: '/home/me/app', branch: 'fix/token' }, '/home/me/app')
  await $.session.start({ cwd: '/home/me/app', surface: 'desktop', isInteractive: true })
  await say($, 'Check why the registry refuses the image sync')
  await $.turn.start({ text: '', turnId: 't1' })
  await $.tool.call({ tool: 'Read', file_path: '/home/me/app/README.md' })
  await bash($, 'git status')
  takes.ms = 62_000
  const first = bash($, 'git log')
  await clock.advance(62_000)
  await first
  await end($, 'The daemon asks for a token on every image.')
  const one = await seen($)

  takes.ms = 0
  await say($, 'Is it a rate limit?')
  await $.turn.start({ text: '', turnId: 't2' })
  await bash($, `kubectl --context prod -n registry exec api-1 -- sh -c 'for i in $(seq 1 30); do curl -s https://reg.example.com/token; done'`)
  replies.length = 0
  replies.push('Check 2/4: does the limit lift after a pause?')
  for await (const _ of $.turn.step({ turnId: 't2', index: 1, model: 'haiku', messageCount: 1 })) {
    // Only its end matters.
  }
  takes.ms = 240_000
  const wait = $.tool.call({
    tool: 'Bash',
    command: `kubectl --context prod -n registry exec api-1 -- sh -c 'for i in $(seq 12); do curl -s https://reg.example.com/token; sleep 20; done'`,
    description: 'Poll the token endpoint until it answers again',
  })
  await clock.advance(130_000)
  const two = await seen($)
  await clock.advance(120_000)
  await wait
  await end($, 'Yes, a rate limit.')

  takes.ms = 0
  await say($, 'Then fix it')
  await $.turn.start({ text: '', turnId: 't3' })
  for (const name of ['sync', 'token', 'cache']) {
    await edit($, `/home/me/app/src/${name}.ts`)
  }
  answers['npm test'] = { text: '2 failed', isError: true }
  await bash($, 'npm test')
  await end($, 'Done: the daemon now caches its token.')
  await press($, 'section:checks')
  await press($, 'section:changed')
  const three = await seen($)
  console.log([one, two, three].join('\n\n=====\n\n'))
  expect(two).toContain('waiting (2m 10s of about 4m)')
  expect(three).toContain('Says done')
  expect(three).toContain('fix/token')
})

describe('reading shell', () => {
  const said = (command: string) => readShell(command, '/home/me/app').map(fact => JSON.stringify(fact)).join('\n')

  test('what is no fact stays out', () => {
    expect(said('echo "git push origin x"; grep -r "rm -rf" . | head')).toBe('')
    expect(said("cat <<'EOF' > /tmp/x.sh\ngit push origin main\nEOF")).toBe('')
    expect(said('git push --dry-run origin x')).not.toContain('"change"')
    expect(said('kubectl apply --dry-run=server -f x.yaml')).not.toContain('"change"')
    expect(said('for h in a b; do ssh $h uptime; done')).not.toContain('"host"')
    expect(said('git commit -m "see example.com and rm things"')).not.toContain('"service"')
    expect(said('curl -s https://docs.example.com/page')).not.toContain('"check"')
    expect(said('bash scripts/session-check.sh sd; curl -x http://127.0.0.1:3128 https://a.example.com/')).not.toContain('"check"')
    expect(said('ls 2>&1 >/dev/null; npm --version')).toBe('')
  })

  test('what is one is found', () => {
    expect(said('cd ~/other && git -C sub status')).toContain('"/home/me/other/sub"')
    expect(said('cat > src/a.ts <<EOF\nx\nEOF')).toContain('"path":"/home/me/app/src/a.ts"')
    expect(said("ssh web1 <<'EOF'\nsudo rm -rf /srv/x\nEOF")).toContain('web1: sudo rm -rf /srv/x')
    expect(said('H=web2; ssh "$H" uptime')).toContain('"web2"')
    expect(said('kubectl apply -f deploy.yaml')).toContain('kubectl apply deploy.yaml')
    expect(said('./manage.sh --group SHOP_INTERNAL')).toContain('group=SHOP_INTERNAL')
    expect(said('curl -fsS http://localhost:8080/health')).toContain('"check"')
    expect(said('git tag -a -m "first release" v1.0.0')).toContain('git tag v1.0.0')
    expect(said("agent-tmux wait --contains 'x=' prod; agent-tmux send prod 'docker push r.example.com/a'")).toContain('"shared terminal prod"')
    expect(said("agent-tmux send prod 'docker push r.example.com/a'")).toContain('"isUnseen":true')
    expect(said('timeout 60 npx vitest run')).toContain('"check"')
  })

  test('requests, loops and waits', () => {
    const facts = (command: string) => readShell(command, '/home/me/app').filter(fact => fact.is === 'request' || fact.is === 'wait')
    const loop = (host: string, times: number | null) => ({ is: 'request', host, times, isLoop: true })
    expect(facts('for i in 1 2 3; do curl -s https://a.example.com/x; done; curl https://a.example.com/y')).toEqual([
      loop('a.example.com', 3),
      { is: 'request', host: 'a.example.com', times: 1, isLoop: false },
    ])
    expect(facts('for i in {1..4}; do for j in {1..5}; do wget -qO- a.example.com/x; done; done')).toEqual([loop('a.example.com', 20)])
    expect(facts('until curl -sf "$URL/ok"; do sleep 5; done')).toEqual([
      loop('an address in a variable', null),
      { is: 'wait', ms: null, isAtMost: false },
    ])
    expect(facts('seq 30 | xargs -P10 -I{} curl -s https://a.example.com/{}')).toEqual([loop('a.example.com', null)])
    expect(facts("python3 - <<'EOF'\nimport requests\nfor i in range(30):\n  requests.get('https://a.example.com/t')\nEOF")).toEqual([loop('a.example.com', 30)])
    expect(facts('until curl -sf http://localhost:8080/; do :; done')).toEqual([])
    expect(facts('ssh web1 "while true; do curl -s localhost:80; done"')).toEqual([loop('web1', null)])
    expect(facts("ssh web1 'for i in 1 2 3; do sleep 1m; done'")).toEqual([{ is: 'wait', ms: 180_000, isAtMost: false }])
    expect(facts('timeout 5m make test; echo curl https://a.example.com')).toEqual([{ is: 'wait', ms: 300_000, isAtMost: true }])
    expect(facts('curl -sSo out.json -w "%{http_code}" https://a.example.com/x -H "X: https://b.example.com"')).toEqual([
      { is: 'request', host: 'a.example.com', times: 1, isLoop: false },
    ])
  })

  test('a look as root is no change', () => {
    expect(said("ssh web1 'sudo journalctl -u nginx | tail'")).not.toContain('"change"')
    expect(said("ssh web1 'sudo systemctl status nginx'")).not.toContain('"change"')
    expect(said("ssh web1 'sudo find /srv -name x -delete'")).toContain('"change"')
    expect(said("sudo docker exec web systemctl restart nginx")).toContain('"change"')
  })

  test('branches in output', () => {
    expect(branchIn('git status -sb', '## fix/a.b...origin/fix/a.b [ahead 1]')).toBe('fix/a.b')
    expect(branchIn('git branch', '  main\n* dev\n')).toBe('dev')
    expect(branchIn('git branch --show-current', 'dev\n')).toBe('dev')
    expect(branchIn('git log', '* fixed the thing')).toBeUndefined()
    expect(branchIn('git commit -m x', '[dev 1234567] x')).toBe('dev')
  })
})
