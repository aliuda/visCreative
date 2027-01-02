import { describe, expect, it } from 'vitest'
import { buildContinuityCheckPrompt } from './continuity'
import { typewriterScrollTop } from './typewriter'

describe('typewriterScrollTop', () => {
  it('centers the caret line vertically inside the scroller', () => {
    // Scroller top 100, height 600, current scrollTop 200; caret at viewport y=520, height 28
    // Caret center in content = (520 - 100 + 200) + 14 = 634; target scrollTop = 634 - 300 = 334
    expect(typewriterScrollTop(520, 28, 100, 600, 200)).toBe(334)
  })

  it('clamps negative targets to zero', () => {
    expect(typewriterScrollTop(120, 20, 100, 800, 0)).toBe(0)
  })
})

describe('buildContinuityCheckPrompt', () => {
  it('directs the Agent to check memory and settings with verbatim quotes and propose-only fixes', () => {
    const prompt = buildContinuityCheckPrompt({ nodeId: 'node_ch1', slotId: 'slot_ch1', title: '第一章' })
    expect(prompt).toContain('nodeId: node_ch1')
    expect(prompt).toContain('slotId: slot_ch1')
    expect(prompt).toContain('Chapter: "第一章"')
    expect(prompt).toContain('memory.query')
    expect(prompt).toContain('entity.list')
    expect(prompt).toContain('verbatim quotes')
    expect(prompt).toContain('text.propose')
    expect(prompt).toContain('Never score or judge')
  })
})
