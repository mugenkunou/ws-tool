import type { Brief, Demo, Mark, Piece, Point } from '../types'

const standing: Point[] = [{ mark: 'done', text: 'No downtime for running services' }, { mark: 'no', text: 'Moving to a hosted registry' }]
const decided: Point[] = [...standing, { mark: 'done', text: 'Fix the image, not only the servers' }]
const pieces = (...all: [Mark, string][]): Piece[] =>
  all.map(([mark, line], i) => ({ mark, line, name: ['Find the cause', 'Fix servers and image', 'Prove it'][i] ?? '' }))

const steps: Omit<Brief, 'goal'>[] = [
  { phase: 'plan', calls: [], direction: standing,
    status: 'New servers in DC2 are refused when they fetch images. Narrowing down where it breaks.', why: 'It decides whether this is a network job or a login job.',
    points: pieces(['going', 'Either the network or the login fails.'], ['todo', 'Waits for the cause.'], ['todo', 'A fresh server must work without help.']) },
  { phase: 'test', calls: [], direction: standing,
    status: 'The network is fine. The registry gets the login and refuses it.', why: 'If the login itself is bad, no network change will help.',
    points: pieces(['going', 'The network is ruled out. The login looks invalid.'], ['todo', 'Waits for the cause.'], ['todo', 'A fresh server must work without help.']) },
  { phase: 'plan', calls: [], direction: standing,
    status: 'Cause found: clocks on the new servers run slow, so their logins look invalid. Choosing the fix.', why: 'A fix on the servers alone is faster, but the fault comes back.',
    points: pieces(['done', 'Slow clocks make every login look invalid.'], ['going', 'Weighing a quick fix against a lasting one.'], ['todo', 'A fresh server must work without help.']) },
  { phase: 'build', calls: [], direction: decided,
    status: 'Building a server image that keeps the right time from its first start.', why: 'Every future server is then right without extra work.',
    points: pieces(['done', 'Slow clocks make every login look invalid.'], ['going', 'The image is ready. The two live servers are next.'], ['todo', 'A fresh server must work without help.']) },
  { phase: 'test', calls: [], direction: decided,
    status: 'Both live servers fetch images again. The new image is not proven yet.', why: 'A fresh server shows whether the fix lasts.',
    points: pieces(['done', 'Slow clocks make every login look invalid.'], ['done', 'Both live servers work again.'], ['going', 'Starting a fresh server from the new image.']) },
  { phase: 'feedback', direction: decided, why: '',
    status: 'Fixed, and proven on a fresh server. Other data centres may have the same fault.',
    points: pieces(['done', 'Slow clocks make every login look invalid.'], ['done', 'Both live servers work again.'], ['done', 'A fresh server worked at first start.']),
    calls: [{ ask: 'Roll the new image out to the other data centres?', suggest: 'yes, one at a time' }] },
]

export const DEMO_STEP_MS = 5_000
export const DEMO_LENGTH = steps.length
export function demoAt(index: number, startedAt: number): Demo {
  const step = steps[index]
  if (!step) return null

  return {
    brief: { goal: 'New servers in DC2 can fetch container images', ...step },
    live: {
      isRunning: step.phase !== 'feedback', isSettling: false, startedAt, endedAt: startedAt + index * DEMO_STEP_MS,
      visits: steps.slice(0, index + 1).map(s => s.phase),
    },
  }
}
