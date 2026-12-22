import { describe, expect, it } from 'vitest'
import { placePromptPanel, type PanelObstacle } from './prompt-panel-bounds'

const rect = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height })
const area = rect(0, 0, 1200, 800)
const toolbar: PanelObstacle = { kind: 'fixed', rect: rect(375, 740, 450, 45) }
const minimap: PanelObstacle = { kind: 'minimap', rect: rect(1021, 631, 164, 110) }
/** The panel's natural spot: centred 16px under its card. */
const under = (card: ReturnType<typeof rect>, width = 420, height = 240) => rect((card.left + card.right - width) / 2, card.bottom + 16, width, height)
const place = (card: ReturnType<typeof rect>, others: PanelObstacle[], bounds = under(card)) => placePromptPanel(bounds, area, card, [{ kind: 'card', rect: card }, toolbar, minimap, ...others])

describe('placePromptPanel', () => {
  it('stays under the card when nothing fixed is in the way, even over a neighbour', () => {
    const card = rect(400, 100, 360, 240)
    expect(place(card, [{ kind: 'neighbor', rect: rect(400, 400, 360, 240) }, { kind: 'neighbor', rect: rect(780, 100, 360, 240) }, { kind: 'neighbor', rect: rect(20, 100, 360, 240) }, { kind: 'fixed', rect: rect(400, 0, 360, 60) }]))
      .toEqual({ left: 370, top: 356, coversMinimap: false })
  })
  it('asks the minimap to step aside instead of leaving the card', () => {
    const card = rect(820, 120, 360, 400)
    const placed = place(card, [{ kind: 'neighbor', rect: rect(380, 120, 420, 400) }, { kind: 'fixed', rect: rect(0, 0, 810, 700) }], under(card, 360, 190))
    expect(placed).toEqual({ left: 820, top: 536, coversMinimap: true })
  })
  it('prefers a side of the card that leaves the minimap alone', () => {
    const card = rect(820, 300, 360, 220)
    const placed = place(card, [], under(card, 360, 190))
    expect(placed.coversMinimap).toBe(false)
  })
  it('covers part of a card that fills the canvas before it covers a fixed control', () => {
    const card = rect(-100, -100, 1400, 1000)
    const placed = place(card, [])
    expect(placed.top + 240).toBeLessThanOrEqual(740)
  })
})
