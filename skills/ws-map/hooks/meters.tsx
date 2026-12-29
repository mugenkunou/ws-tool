import type { ClientSurface } from 'claude-code'

import type { Bar } from '../types'

type Props = { bars: Bar[]; isRunning: boolean }
type Rgb = [number, number, number]

/** The phase colors in order, then red: the fuller a bar, the warmer its tip. */
const STOPS: [number, Rgb][] = [
  [0, [183, 148, 246]],
  [0.3, [95, 168, 255]],
  [0.6, [46, 196, 196]],
  [0.85, [240, 160, 80]],
  [1, [255, 90, 90]],
]
const GAP = 14 // cells the glint waits past the end before it returns
let isLive = false

const mix = (a: Rgb, b: Rgb, part: number) => a.map((v, i) => Math.round(v + ((b[i] ?? v) - v) * part)) as Rgb
const hex = (c: Rgb) => `#${c.map(v => v.toString(16).padStart(2, '0')).join('')}`

export function colorAt(part: number): Rgb {
  const at = Math.min(1, Math.max(0, part))
  const next = Math.max(1, STOPS.findIndex(([stop]) => stop >= at))
  const [from, a] = STOPS[next - 1]!
  const [to, b] = STOPS[next]!

  return mix(a, b, (at - from) / (to - from))
}

/** The usage bars. A glint runs along them while the agent works and rests when it stops; the colors stay. */
export default function Meters(props: Props, surface: ClientSurface<{ t: number }>) {
  const { Box, Text } = surface.elements
  isLive = props.isRunning && !surface.isMotionReduced
  if (surface.state === undefined) {
    surface.setState({ t: 0 })
    surface.every(140, () => {
      if (isLive && surface.isWindowFocused) surface.setState({ t: (surface.state?.t ?? 0) + 1 })
    })
  }
  const t = surface.state?.t ?? 0
  const nameWidth = Math.max(...props.bars.map(b => b.name.length))
  const width = Math.max(4, (surface.columns || 40) - nameWidth - 10)

  return (
    <Box flexDirection="column">
      {props.bars.map((bar, row) => {
        const full = Math.min(width, bar.percent > 0 ? Math.max(1, Math.round((width * bar.percent) / 100)) : 0)
        const tip = hex(colorAt(bar.percent / 100))
        // Each bar's glint starts a little after the one above it.
        const glint = props.isRunning ? ((t - row * 5 + width + GAP) % (width + GAP)) : -GAP

        return (
          <Text>
            <Text>{`  ${bar.name.padEnd(nameWidth)}  `}</Text>
            {Array.from({ length: full }, (_, x) => (
              <Text color={hex(mix(colorAt(x / (width - 1)), [255, 255, 255], Math.max(0, 0.7 - Math.abs(x - glint) * 0.25)))}>█</Text>
            ))}
            <Text dimColor>{'░'.repeat(width - full)}</Text>
            <Text bold color={tip}>{`${Math.round(bar.percent)}%`.padStart(6)}</Text>
          </Text>
        )
      })}
    </Box>
  )
}
