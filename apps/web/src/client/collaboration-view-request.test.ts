import { describe, expect, it } from 'vitest'
import { viewRequestFor } from './CollaborationUI'

// A comment jump is tagged with the space it was made in, so it never moves the viewport of another space (for example
// after switching between a local project and a cloud project before the clearing effect runs).
describe('viewRequestFor', () => {
  const request = { x: 10, y: 20, zoom: 1, seq: 1 }

  it('applies a jump only in the space it was requested in', () => {
    expect(viewRequestFor({ spaceId: 'a', request }, 'a')).toBe(request)
    expect(viewRequestFor({ spaceId: 'a', request }, 'b')).toBeUndefined()
  })

  it('never applies a jump when no space is open, even one tagged without a space', () => {
    expect(viewRequestFor({ spaceId: undefined, request }, undefined)).toBeUndefined()
    expect(viewRequestFor({ spaceId: 'a', request }, undefined)).toBeUndefined()
    expect(viewRequestFor(undefined, 'a')).toBeUndefined()
  })
})
