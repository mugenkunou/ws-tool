import type { ClientSurface } from 'claude-code'

type Props = { skill: string; color: string }
const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
const LINES = ['putting on the hat', 'reading the rulebook', 'squinting at your answer', 'rearranging the furniture', 'sanding the edges', 'taking a second look']
const WAVE = '▁▂▃▄▅▆▇█'

export default function Cooking(props: Props, surface: ClientSurface<{ t: number }>) {
  const { Box, Text } = surface.elements
  if (surface.state === undefined) {
    surface.setState({ t: 0 })
    surface.every(110, () => {
      if (!surface.isMotionReduced) surface.setState({ t: (surface.state?.t ?? 0) + 1 })
    })
  }
  const t = surface.state?.t ?? 0
  const width = Math.max(4, Math.min(48, (surface.columns || 40) - 2))
  const wave = Array.from({ length: width }, (_, x) => WAVE[Math.round(Math.abs(Math.sin((x - t) * 0.35) * Math.sin(x * 0.11 + t * 0.07)) * 7)]).join('')

  return (
    <Box flexDirection="column">
      <Text color={props.color} bold>{`${FRAMES[t % FRAMES.length]} ${props.skill} is ${LINES[Math.floor(t / 25) % LINES.length]}…`}</Text>
      <Text color={props.color}>{wave}</Text>
    </Box>
  )
}
