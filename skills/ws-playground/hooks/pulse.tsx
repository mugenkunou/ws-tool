import type { ClientSurface } from 'claude-code'

type Props = { isRunning: boolean; color: string }
const BARS = '▁▂▃▄▅▆▇█'
let isLive = false

/** The Mission map's bar: a wave that travels while a skill cooks and holds still after. */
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
  const label = props.isRunning ? ' COOKING ' : ' STANDBY '
  const width = Math.max(4, (surface.columns || 30) - label.length - 1)
  let wave = ''
  for (let x = 0; x < width; x++) {
    wave += BARS[Math.round(Math.max(0, Math.sin((x - t) * 0.45) * Math.sin((x + t * 0.6) * 0.17)) * 7)]
  }

  return (
    <Box flexDirection="row">
      <Text bold inverse color={props.color}>{label}</Text>
      <Text color={props.color}> {wave}</Text>
    </Box>
  )
}
