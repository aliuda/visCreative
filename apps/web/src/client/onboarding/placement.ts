import type { NodeView, SpaceEvent } from '@vis/protocol'

/** RFC 0064 step 3: a card shows this exact version of the asset. The same question for a live event and for what is on the canvas. */
export const showsAsset = (node: Pick<NodeView, 'slots'>, assetVersionId: string | null | undefined): boolean =>
  assetVersionId != null && node.slots.some(slot => slot.slotKey === 'main' && slot.content.type === 'asset' && slot.content.assetVersionId === assetVersionId)

/** The card a live event has just put on the canvas with this asset, however it got there. */
export function placedNode(event: Pick<SpaceEvent, 'type' | 'payload'>, assetVersionId: string | null | undefined): NodeView | undefined {
  if (event.type !== 'node.created') return undefined
  const node = event.payload as NodeView
  return showsAsset(node, assetVersionId) ? node : undefined
}
