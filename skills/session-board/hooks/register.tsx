import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Board, Live, SectionKey } from '../types'
import { applied, cleared, EMPTY, factsOf, heard, sectionsOf, startedIn, statusLine, withRule } from './board'
import type { Call, Section, Tone } from './board'
import { LEGEND } from './cues'
import type { Part } from './cues'
import { attentionOf, callBegun, callEnded, callOf, IDLE, nowOf, sayingOf, tilesOf, turnBegun, turnEnded } from './live'
import type { Now } from './live'
import { decisionsRequest, promptText, readDecisions, readSaid, REPLY_CAP, saidRequest, toolLine } from './observer'
import type { Ask } from './observer'
import { NO_RULES, readRules, RULES_FILE } from './rules'
import { setHome, setRules } from './shell'

const PANE = 'session-board'
const TITLE = 'Session board'
// Change the tag when the board's fields change.
const board = atom({ plugin: 'session-board', key: 'board' } as const, EMPTY, { shape: 'board-3' })
const live = atom({ plugin: 'session-board', key: 'live' } as const, IDLE, { shape: 'live-1' })
const open = atom({ plugin: 'session-board', key: 'open' } as const, [])

const STEER = {
  status: 'status? one line, then continue',
  wrap: 'wrap up: give me the answer with what is proven so far',
} as const

const COLORS: Record<Tone, string | undefined> = {
  plain: undefined,
  dim: 'inactive',
  good: 'success',
  warn: 'warning',
  bad: 'error',
}

/** Fixed, so that a key means the same section whichever are shown. */
const KEYS: Record<SectionKey, string> = { said: '1', standing: '2', rules: '3', decisions: '4', checks: '5', changed: '6' }

const SENT: Record<NonNullable<Live['sent']>, string> = {
  wrap: '✓ Sent, read when this step ends',
  status: '✓ Sent, read when this step ends',
  typed: 'In your prompt box: press Enter to send',
  failed: 'Type any time: it is read between steps',
}

const DOTS: Record<Now['state'], string> = {
  working: 'success',
  waiting: 'warning',
  you: 'permission',
  idle: 'inactive',
}

/** Kept with the conversation, so a resumed session has its board. */
const change = async ($: EngineInterface, fn: (now: Board) => Board): Promise<Board> => {
  const now = await update($, board, fn, { lasts: 'transcript' })
  $.ui.status(statusLine(now) || undefined)

  return now
}

/** Root and branch as git has them; undefined where git could not be asked. */
const probe = async ($: EngineInterface, dir: string): Promise<{ root: string; branch: string } | null | undefined> => {
  try {
    const ran = await $.process.run(['git', '-C', dir, 'rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'], { timeoutMs: 3000 })
    const [root, branch] = ran.stdout.trim().split('\n')
    if (ran.exitCode !== 0 || root === undefined || branch === undefined) {
      return /not a git repository/.test(ran.stderr) ? null : undefined
    }

    return { root, branch: branch === 'HEAD' ? 'detached' : branch }
  } catch {
    return undefined
  }
}

/** The live view is a help: a failure of it never reaches a tool call. */
const follow = async ($: EngineInterface, fn: (now: Live) => Live): Promise<Live | undefined> => {
  try {
    return await update($, live, fn)
  } catch {
    return undefined
  }
}

/** The person's own rules for places. No file is the usual case. */
const loadRules = async ($: EngineInterface, home: string): Promise<void> => {
  setRules(NO_RULES)
  const text = home === '' ? undefined : await $.fs.read(`${home}/${RULES_FILE}`).catch(() => undefined)
  if (text === undefined) {
    return
  }
  try {
    setRules(readRules(text))
  } catch (error) {
    $.ui.toast(`Session board: ~/${RULES_FILE} not used: ${error instanceof Error ? error.message : String(error)}`)
  }
}

let ticking: { cancel: () => void } | undefined

/** Moves the board's clock while something runs. */
const tick = ($: EngineInterface): void => {
  ticking ??= $.clock.every(1000, () => {
    void (async () => {
      const at = await $.clock.now()
      const now = await follow($, one => ({ ...one, now: at }))
      if (now !== undefined && !now.isRunning && now.calls.length === 0 && now.agents.length === 0) {
        ticking?.cancel()
        ticking = undefined
      }
    })()
  })
}

/**
 * The person's press, sent as their words into the running turn: read after
 * the calls under way, with nothing interrupted.
 */
const steer = async ($: EngineInterface, what: keyof typeof STEER): Promise<void> => {
  const now = await read($, live)
  if (!now.isRunning || now.sent !== null) {
    return
  }
  await update($, live, one => ({ ...one, sent: what }))
  // Not awaited: it resolves only as the turn takes it in.
  void (async () => {
    const text = STEER[what]
    const refused = await $.prompt.submit({ text, wait: false, asUser: true }).then(
      done => done.drop,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    if (refused === undefined) {
      await follow($, one => ({ ...one, sent: null }))

      return
    }
    // Next best: the words in the person's empty prompt box, one Enter away.
    const isTyped = await $.prompt.read().then(
      async box => box.text.trim() === '' && (await $.prompt.fill({ text, mode: 'replace' })).isFilled,
      () => false,
    )
    await follow($, one => ({ ...one, sent: one.isRunning ? (isTyped ? 'typed' : 'failed') : null }))
    if (!isTyped) {
      $.ui.toast(`Session board: message not sent (${refused.slice(0, 160)})`)
    }
  })().catch(() => undefined)
}

/** The observer's one way to a model: no history, no tools, a small reply. */
const observe = ($: EngineInterface, { system, prompt, schema }: Ask) =>
  $.model.complete({ model: 'haiku', system, prompt, schema, maxTokens: REPLY_CAP, timeoutMs: 20_000 })

export const register: Register = on => {
  // What the observer reads at the turn's end. A reload comes between turns.
  let tools: string[] = []
  let lastRow: string | undefined
  let request = ''
  let isHomeKnown = false
  let lastId = 0
  // The pane as this module last saw it; `$.ui.panes()` is asked first.
  let isShown = false

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'board',
      description: 'Open the session board, or close it when it is open; off or on switches its observer, clear empties it, help lists its signs',
    })
    const found = await probe($, e.cwd)
    const now = await change($, one => startedIn(one, e.cwd, found))
    await follow($, () => IDLE)
    if (!now.isPaneClosed) {
      // Rejects where no surface is attached, as under `claude -p`.
      void $.ui.open({ id: PANE, title: TITLE }).then(opened => { isShown = opened.isPlaced }, () => undefined)
    }

    return next(e)
  })

  on('session.end', { reason: 'clear' }, async ($, e, next) => {
    request = ''
    await change($, cleared)
    await follow($, () => IDLE)

    return next(e)
  })

  on('ui.close', { id: PANE }, async ($, e, next) => {
    isShown = false
    if (e.origin.kind === 'person') {
      await change($, one => ({ ...one, isPaneClosed: true }))
    }

    return next(e)
  })

  on('command.run', { command: 'board' }, async ($, e) => {
    const word = e.args.trim().toLowerCase()
    if (word === 'on' || word === 'off') {
      await change($, one => ({ ...one, isObserverOn: word === 'on' }))

      return {
        text: word === 'on' ? 'Session board: observer on.' : 'Session board: observer off. No model calls; your last prompts are shown as typed.',
        isTextDisplayOnly: true,
      }
    }
    if (word === 'clear') {
      await change($, cleared)

      return { text: 'Session board cleared.', isTextDisplayOnly: true }
    }
    const isUp = await $.ui.panes().then(panes => panes.some(pane => pane.id === PANE && pane.isPlaced !== false), () => isShown)
    if (word === 'close' || (word === '' && isUp)) {
      await change($, one => ({ ...one, isPaneClosed: true }))
      await $.ui.close({ id: PANE })
      isShown = false

      return { text: 'Session board closed. /board opens it again.', isTextDisplayOnly: true }
    }
    if (word !== '' && word !== 'open') {
      return { text: `Use /board (opens it, or closes it when it is open), /board close, /board on, /board off or /board clear.\nKeys: ctrl+x tab goes to the board and back. There, s asks for status, w wraps up, 1 to 6 open a section, tab and enter work too.\n${LEGEND}`, isTextDisplayOnly: true }
    }
    await change($, one => ({ ...one, isPaneClosed: false }))
    const opened = await $.ui.open({ id: PANE, title: TITLE })
    isShown = opened.isPlaced

    return {
      text: opened.isPlaced ? 'Session board opened.' : 'Session board: nothing here can show a pane right now.',
      isTextDisplayOnly: true,
    }
  })

  on('prompt.submit', async ($, e, next) => {
    const entered = await next(e)
    const isPerson = ['composer', 'bridge', 'sdk', 'unclassified'].includes(e.origin.kind)
    const words = e.command === undefined ? e.text : e.command.args
    if (entered.drop !== undefined || e.isMeta === true || !isPerson || words.trim() === '') {
      return entered
    }
    request = words
    const now = await change($, one => heard(one, words, e.turnId === undefined))
    const id = now.said.at(-1)?.id
    if (now.isObserverOn) {
      // On a timer, so that the prompt never waits for the observer.
      $.clock.after(1, () => {
        void (async () => {
          const source = promptText(words)
          const reply = await observe($, saidRequest(source))
          const items = reply.isAnswered ? readSaid(reply.text, source) : null
          await change($, one =>
            one.epoch === now.epoch
              ? { ...one, said: one.said.map(said => (said.id === id ? { ...said, items } : said)) }
              : one,
          )
        })().catch(() => undefined)
      })
    }

    return entered
  })

  on('session.state', async ($, e, next) => {
    const at = await $.clock.now()
    await follow($, one => {
      if (e.status === 'waiting') {
        return { ...one, waitingFor: e.waitingFor ?? 'input needed', now: at }
      }
      // A call that waited for permission starts only now.
      const calls = one.waitingFor === 'permission prompt' ? one.calls.map(call => ({ ...call, startedAt: at })) : one.calls

      return e.status === 'idle'
        ? { ...one, waitingFor: null, isRunning: false, calls: [], agents: [], now: at }
        : { ...one, waitingFor: null, calls, now: at }
    })

    return next(e)
  })

  // The text of each step as it ends: a progress note comes just ahead of the
  // call it announces.
  on('turn.step', async function* ($, e, next) {
    const step = yield* next(e)
    const saying = e.agentId === undefined ? sayingOf(step.answer) : ''
    if (saying !== '') {
      await follow($, one => ({ ...one, saying }))
    }

    return step
  })

  on('turn.start', async ($, e, next) => {
    const at = await $.clock.now()
    const { agentId } = e
    await follow($, one =>
      agentId === undefined ? turnBegun(one, at) : { ...one, agents: [...one.agents.filter(id => id !== agentId), agentId] },
    )
    tick($)
    if (e.agentId === undefined) {
      tools = []
      lastRow = undefined
      try {
        const rows = await $.session.messages({ last: 1 })
        lastRow = Array.isArray(rows) ? rows.at(-1)?.uuid : undefined
      } catch {
        // The turn's final answer stands in for its whole text.
      }
    }

    return next(e)
  })

  on('classic.InstructionsLoaded', async ($, e, next) => {
    await change($, one => withRule(one, e.file_path, 'loaded'))

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (!isHomeKnown) {
      isHomeKnown = true
      const home = await $.env.get('HOME').then(found => found ?? '', () => '')
      setHome(home)
      await loadRules($, home)
    }
    const cwd = await $.session.cwd()
    const { seq: startSeq, home } = await read($, board)
    if (home === '') {
      const found = await probe($, cwd)
      await change($, one => (one.home === '' ? startedIn(one, cwd, found) : one))
    }
    const input = e as unknown as Record<string, unknown>
    const isAgent = e.agentId !== undefined
    const facts = factsOf(e.tool, input, cwd)
    lastId += 1
    const id = lastId
    const begun = callOf(id, e.tool, input, facts, isAgent, await $.clock.now())
    await follow($, one => callBegun(one, begun))
    tick($)
    let isRefused = true
    let ran: Awaited<ReturnType<typeof next>>
    try {
      ran = await next(e)
      isRefused = ran.deny !== undefined
    } finally {
      const at = await $.clock.now().catch(() => begun.startedAt)
      await follow($, one => callEnded(one, id, isRefused, at))
    }
    if (ran.deny !== undefined) {
      if (!isAgent) {
        tools.push(toolLine(e.tool, input, 'refused'))
      }

      return ran
    }
    const isError = ran.isError === true
    if (!isAgent) {
      tools.push(toolLine(e.tool, input, isError ? 'error' : ''))
    }

    const result = (ran.result ?? {}) as { backgroundTaskId?: unknown; stdout?: unknown; stderr?: unknown }
    const local = facts.flatMap(fact =>
      (fact.is === 'repo' && fact.isLocal) || fact.is === 'folder'
        ? [fact.dir]
        : fact.is === 'check' && fact.dir !== undefined
          ? [fact.dir]
        : fact.is === 'wrote'
          ? [fact.path.slice(0, fact.path.lastIndexOf('/')) || '/']
          : [],
    )
    const probes: Call['probes'] = {}
    for (const dir of [...new Set(local)].slice(0, 4)) {
      const found = await probe($, dir)
      if (found !== undefined) {
        probes[dir] = found
      }
    }
    const call: Call = {
      facts,
      command: e.tool === 'Bash' ? e.command : '',
      text: ran.text ?? [result.stdout, result.stderr].filter(one => typeof one === 'string').join('\n'),
      isError,
      isBackground: result.backgroundTaskId !== undefined,
      isAgent,
      startSeq,
      cwd: isAgent ? '' : await $.session.cwd(),
      probes,
    }
    await change($, one => applied(one, call))

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    const at = await $.clock.now()
    const { agentId } = e
    if (agentId !== undefined) {
      await follow($, one => ({ ...one, agents: one.agents.filter(id => id !== agentId), now: at }))

      return next(e)
    }
    const ended = await read($, board)
    await follow($, one => turnEnded(one, ended, e.reason, e.answer, at))
    const calls = tools
    const asked = request
    const after = lastRow
    tools = []
    const now = await read($, board)
    if (now.isObserverOn) {
      let text = e.answer
      if (after !== undefined) {
        try {
          const rows = await $.session.messages({ after })
          const said = Array.isArray(rows)
            ? rows.filter(row => row.role === 'assistant' && row.text !== '').map(row => row.text)
            : []
          // The answer may not be in the transcript yet.
          text = (said.includes(e.answer) ? said : [...said, e.answer]).join('\n\n')
        } catch {
          // The answer alone, then.
        }
      }
      if (calls.length > 0 || text.trim().length >= 200) {
        $.clock.after(1, () => {
          void (async () => {
            const reply = await observe($, decisionsRequest(asked, text, calls))
            const found = reply.isAnswered ? readDecisions(reply.text, now.turn) : []
            if (found.length > 0) {
              // Reversed: the board draws the last one first.
              await change($, one =>
                one.epoch === now.epoch
                  ? { ...one, decisions: [...one.decisions, ...found.reverse()].slice(-5) }
                  : one,
              )
            }
          })().catch(() => undefined)
        })
      }
    }

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Progress, Text } = $.ui.resolve(e)
    const now = await read($, board)
    const turn = await read($, live)
    const opened = await read($, open)
    const doing = nowOf(turn)
    const { items, hidden } = attentionOf(now, turn)
    // A minimized pane is for the glance alone.
    const isSmall = e.props.placement === 'widget'
    const ink = (parts: Part[]) =>
      parts.map(part => (
        <Text color={part.color} dimColor={part.isDim === true} weight={part.isStrong === true ? 'bold' : 'regular'}>
          {part.text}
        </Text>
      ))
    // Above the prompt, where a narrow terminal seats it, a pane has few rows.
    const isLow = e.props.placement === 'inline'
    const toggle = (key: SectionKey) =>
      update($, open, list => (list.includes(key) ? list.filter(one => one !== key) : [...list, key]))

    const sections = sectionsOf(now)
    const header = (section: Section) => (
      <Button key={`section:${section.key}`} hotkey={KEYS[section.key]} plain onPress={() => toggle(section.key)}>
        {opened.includes(section.key) ? '▾ ' : '▸ '}
        {section.title} <Text dimColor>{section.count}</Text>
        {section.alert !== '' && <Text color="warning"> ({section.alert})</Text>}
        {section.rows.some(row => row.isNew) && <Text color="suggestion"> •</Text>}
      </Button>
    )
    const details = (section: Section) => (
      <Box flexDirection="column">
        {section.rows.map(row => (
          <Box columnGap="xs" paddingLeft={1}>
            <Text color="suggestion">{row.isNew ? '•' : ' '}</Text>
            {row.mark !== undefined && <Text color={COLORS[row.tone]}>{row.mark}</Text>}
            {row.label !== undefined && <Text dimColor>{row.label}</Text>}
            <Text maxLines={2}>
              {ink(row.parts)}
              {(row.note ?? '') !== '' && <Text dimColor> {row.note}</Text>}
            </Text>
          </Box>
        ))}
        {section.hidden > 0 && (
          <Box paddingLeft={3}>
            <Text dimColor>+{section.hidden} more</Text>
          </Box>
        )}
      </Box>
    )

    return (
      <Box flexDirection="column" rowGap={isLow ? 0 : 1}>
        <Box flexDirection="column" {...(isLow ? {} : { borderStyle: 'round', borderColor: DOTS[doing.state], paddingX: 1 })}>
          <Box justifyContent="space-between" columnGap="md">
            <Box columnGap="xs">
              <Text color={DOTS[doing.state]}>●</Text>
              <Text weight="bold">{doing.title}</Text>
            </Box>
            <Text dimColor tabular wrap="end">{doing.meta}</Text>
          </Box>
          {doing.what !== '' && <Text maxLines={2}>{doing.what}</Text>}
          {doing.also !== '' && <Text dimColor maxLines={1}>{doing.also}</Text>}
          {doing.elapsed !== '' && (
            <Text tabular color={doing.state === 'waiting' ? 'warning' : 'inactive'}>
              {doing.elapsed}
            </Text>
          )}
          {doing.bar !== null && (
            <Box height={e.surface === 'terminal' ? 1 : 0.3} backgroundColor={'promptBorder'}>
              <Box
                height="100%"
                width={`${Math.round((100 * doing.bar.value) / doing.bar.max)}%`}
                backgroundColor="warning"
              />
            </Box>
          )}
          {doing.saying !== '' && <Text dimColor italic maxLines={2}>“{doing.saying}”</Text>}
          {turn.isRunning && doing.state !== 'you' && !isSmall && (
            <Box justifyContent={turn.sent === null && e.surface === 'terminal' ? 'space-between' : 'flex-end'} columnGap="sm">
              {turn.sent === null && e.surface === 'terminal' && (
                <Text dimColor wrap="end">{e.props.isFocused ? 's or w' : 'ctrl+x tab, s or w'}</Text>
              )}
              {turn.sent === null ? (
                <Box columnGap="xs">
                  <Button key="steer:status" hotkey="s" label="What are you doing?" onPress={() => steer($, 'status')} />
                  <Button key="steer:wrap" hotkey="w" label="Wrap up" onPress={() => steer($, 'wrap')} />
                </Box>
              ) : (
                <Text dimColor>{SENT[turn.sent]}</Text>
              )}
            </Box>
          )}
        </Box>
        {items.length > 0 && (
          <Box flexDirection="column">
            {items.map(item => (
              <Box columnGap="xs">
                <Text color={COLORS[item.tone]}>▲</Text>
                <Text color={COLORS[item.tone]} maxLines={2}>{item.text}</Text>
              </Box>
            ))}
            {hidden > 0 && <Text dimColor>+{hidden} more</Text>}
          </Box>
        )}
        {!isSmall && isLow && (
          <Box columnGap="md">
            {tilesOf(now, e.props.bodyColumns).map(tile => (
              <Box columnGap="xs">
                <Text dimColor>{tile.label}</Text>
                {(tile.places ?? []).length > 0 ? (
                  tile.places?.map(parts => <Text wrap="end">{ink(parts)}</Text>)
                ) : (
                  <Text weight="bold" color={COLORS[tile.tone]} wrap="end">{tile.value}</Text>
                )}
                {tile.detail !== '' && <Text dimColor wrap="end">{tile.detail}</Text>}
              </Box>
            ))}
          </Box>
        )}
        {!isSmall && !isLow && (
          <Box columnGap="xs">
            {tilesOf(now, e.props.bodyColumns).map(tile => (
              <Box flexDirection="column" width={`${tile.share}%`} borderStyle="round" borderColor="promptBorder" paddingX={1}>
                <Text dimColor size="caption">{tile.label}</Text>
                {(tile.places ?? []).length > 0 ? (
                  tile.places?.map(parts => <Text wrap="end">{ink(parts)}</Text>)
                ) : (
                  <Text size="heading" weight="bold" color={COLORS[tile.tone]} wrap="end">{tile.value}</Text>
                )}
                {tile.detail !== '' && <Text dimColor size="caption" wrap="end">{tile.detail}</Text>}
              </Box>
            ))}
          </Box>
        )}
        {!isSmall && (
          <Box flexDirection="column">
            {isLow && (
              <Box columnGap="md" flexWrap="wrap">
                {sections.map(section => header(section))}
              </Box>
            )}
            {sections.map(section => (
              <Box flexDirection="column">
                {!isLow && header(section)}
                {isLow && opened.includes(section.key) && <Text dimColor>{section.title}</Text>}
                {opened.includes(section.key) && details(section)}
              </Box>
            ))}
            {!now.isObserverOn && <Text dimColor>observer off</Text>}
          </Box>
        )}
      </Box>
    )
  })
}
