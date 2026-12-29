import type { NodeView, PrevizDoc, PrevizPanel } from '@vis/protocol'

export function newestBlockout(nodes: readonly NodeView[], previzNodeId: string) {
  return nodes.filter(node => node.kind === 'video' && node.inputs?.includes(previzNodeId) && (!node.shot || node.shot.role === 'previz')
    && node.slots.some(slot => slot.slotKey === 'main' && slot.content.type === 'asset'))
    .sort((a, b) => a.nodeId.slice(5, 15).localeCompare(b.nodeId.slice(5, 15))).at(-1)
}

/** Accepted gap between the panels and the video; extraction allows one video frame, whose length the client does not know. */
const TIMING_TOLERANCE_SEC = 0.1

/** Where each panel starts in its blockout, in seconds, as extraction would cut it; null when extraction would refuse. */
export function blockoutFrameTimes(doc: PrevizDoc, videoSec: number): number[] | null {
  if (!doc.panels.length || !Number.isFinite(videoSec) || videoSec <= 0) return null
  const timed = doc.panels.filter(panel => panel.durationSec !== null).length
  if (timed && timed < doc.panels.length) return null
  let elapsed = 0
  const times = doc.panels.map(panel => {
    const at = elapsed
    elapsed += panel.durationSec ?? videoSec / doc.panels.length
    return at
  })
  return Math.abs(elapsed - videoSec) <= TIMING_TOLERANCE_SEC && times.every(at => at < videoSec) ? times : null
}

/** A blockout often spans several shots and a node holds one shot link, so shots come from the panels of the previz it renders. */
export function shotBlockouts(nodes: readonly NodeView[], scriptNodeId: string): ReadonlyMap<string, NodeView> {
  const blockouts = new Map<string, NodeView>()
  for (const node of nodes) {
    const content = node.slots.find(slot => slot.slotKey === 'main')?.content
    if (content?.type !== 'previz') continue
    const blockout = newestBlockout(nodes, node.nodeId)
    if (!blockout) continue
    for (const panel of content.doc.panels) if (panel.shot?.scriptNodeId === scriptNodeId) blockouts.set(panel.shot.shotId, blockout)
  }
  return blockouts
}

export function previzScripts(nodes: readonly NodeView[]) {
  return nodes.flatMap(node => {
    const slot = node.slots.find(slot => slot.slotKey === 'main')
    return slot?.content.type === 'script' ? [{ node, slot, doc: slot.content.doc }] : []
  })
}
export function panelShot(panel: PrevizPanel, scripts: ReturnType<typeof previzScripts>) {
  const script = scripts.find(script => script.node.nodeId === panel.shot?.scriptNodeId)
  const index = script?.doc.shots.findIndex(shot => shot.id === panel.shot?.shotId) ?? -1
  return script && index >= 0 ? { script, index, shot: script.doc.shots[index]! } : null
}

/** Where a panel's output goes: its role, and the linked shot while that shot exists. */
export const panelDestination = (panel: PrevizPanel, linked: PrevizPanel['shot']) =>
  JSON.stringify([panel.use === 'frame' ? panel.frameRole ?? 'first' : panel.use, linked?.scriptNodeId, linked?.shotId])

export function orderedPanelLinks(doc: PrevizDoc, script: ReturnType<typeof previzScripts>[number], replace: boolean): PrevizDoc {
  return { ...doc, panels: doc.panels.map((panel, index) => {
    if (panel.shot && !replace) return panel
    const shot = script.doc.shots[index]
    return { ...panel, rev: panel.rev + 1, shot: shot ? { scriptNodeId: script.node.nodeId, shotId: shot.id } : null }
  }) }
}

