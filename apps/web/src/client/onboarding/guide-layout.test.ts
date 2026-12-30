import { describe, expect, it } from 'vitest'
import { guideLayout, type Box, type GuideMeasure } from './guide-layout'

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, right: left + width, bottom: top + height })
const history = box(15, 15, 70, 38)
/** The controls as the canvas puts them for a room this wide (canvas.css, right-dock.css) */
function canvas(width: number, inset = 0, height = 860): GuideMeasure {
  const room = width - inset
  const slim = room < 340
  return {
    width, height, inset,
    history: slim ? box(15, 60, 70, 38) : history,
    toolbar: room >= 951 ? box((room - 466) / 2, height - 59, 466, 44) : box(15, height - 59, room < 725 ? 180 : 466, 44),
    navigation: slim ? box(15, height - 98, 120, 38) : box(room - 230, height - 53, 215, 38),
  }
}
const meets = (a: Box, b: Box | undefined) => !!b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top

describe('where the guide stands (RFC 0064)', () => {
  it('stands beside the tool bar on a wide canvas and above it on others', () => {
    expect(guideLayout(canvas(1396))).toMatchObject({ place: 'card', bottom: 16, width: 300 })
    // Wide enough by the number, but the bar reaches into the corner
    expect(guideLayout({ ...canvas(1120), toolbar: box(300, 801, 520, 44) }).bottom).toBe(72)
    expect(guideLayout(canvas(1040)).bottom).toBe(72)
    expect(guideLayout(canvas(840)).bottom).toBe(72)
  })

  it.each([[1396, 0], [1040, 0], [840, 0], [916, 316], [636, 0], [636, 200]])('covers no control with %i px and %i of them under the dock', (width, inset) => {
    const measure = canvas(width, inset)
    const layout = guideLayout(measure)
    expect(layout.place).toBe('card')
    const card = box(16, measure.height - layout.bottom - 220, layout.width, 220)
    const coach = box(layout.coach.left, layout.coach.top, layout.coach.width, 200)
    for (const guide of [card, coach]) {
      expect(guide.right).toBeLessThanOrEqual(width - inset)
      for (const control of [measure.history, measure.toolbar, measure.navigation]) expect(meets(guide, control)).toBe(false)
    }
  })

  it('leaves a canvas under 360 px, and its pill clears the controls that stack there', () => {
    // A 680 px window with the 360 px dock open, and a 400 px one
    for (const measure of [canvas(636, 316), canvas(356, 312)]) {
      const layout = guideLayout(measure)
      expect(layout.place).toBe('dock')
      const pill = box(14, measure.height - layout.pillBottom - 30, 140, 30)
      expect([measure.toolbar, measure.navigation].some(control => meets(pill, control))).toBe(false)
    }
  })

  it('puts the coach mark below undo where nothing fits beside it', () => {
    const measure = canvas(356)
    expect(guideLayout(measure).coach).toEqual({ left: 14, top: measure.history!.bottom + 8, width: 300 })
    // Undo is not there yet: still inside the canvas
    expect(guideLayout({ width: 600, height: 700, inset: 0 }).coach).toEqual({ left: 14, top: 8, width: 300 })
  })
})
