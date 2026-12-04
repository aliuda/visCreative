import type { NodeView } from '@vis/protocol'
import type { messages } from './messages'

export const kindLabels = (m: typeof messages['en']): Record<NodeView['kind'], string> => ({ text: m.text, image: m.image, video: m.video, audio: m.audio, frame: m.frame, script: m.script, timeline: m.timeline, previz: m.previz, scene: m.scene })

export function refLabel(node: NodeView | undefined, m: typeof messages['en']): string {
  if (!node) return m.deletedNode
  if (node.title) return node.title
  const c = (node.slots.find(slot => slot.slotKey === 'main') ?? node.slots[0])?.content
  if (c?.type === 'text') {
    const line = c.body.replace(/\s+/g, ' ').trim()
    return line ? m.textRef(line.length > 14 ? `${line.slice(0, 14)}…` : line) : m.emptyText
  }
  return kindLabels(m)[node.kind]
}
