import type { ClientSurface } from 'claude-code'

type Props = { isRunning: boolean; startedAt: number; endedAt: number; color: string }
const BARS = '▁▂▃▄▅▆▇█'
let isLive = false

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))

  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** A wave in the phase's color. It travels while the agent works and holds still, color kept, when it stops. */
export default function Pulse(props: Props, surface: ClientSurface<{ t: number }>) {
  const { Box, Text } = surface.elements
  isLive = props.isRunning && !surface.isMotionReduced
  if (surface.state === undefined) {
    surface.setState({ t: 0 })
    surface.every(140, () => {
      if (isLive && surface.isWindowFocused) surface.setState({ t: (surface.state?.t ?? 0) + 1 })
    })
  }
  const t = surface.state?.t ?? 0
  const time = props.startedAt === 0 ? '' : ` ${clock((props.isRunning ? Date.now() : props.endedAt) - props.startedAt)}`
  const label = ` ${props.isRunning ? 'LIVE' : 'STANDBY'}${time} `
  const width = Math.max(4, (surface.columns || 30) - label.length - 1)
  let wave = ''
  for (let x = 0; x < width; x++) {
    const a = Math.sin((x - t) * 0.45) * Math.sin((x + t * 0.6) * 0.17)
    wave += BARS[Math.round(Math.max(0, a) * 7)]
  }

  return (
    <Box flexDirection="row">
      <Text bold inverse color={props.color}>{label}</Text>
      <Text color={props.color}> {wave}</Text>
    </Box>
  )
}
