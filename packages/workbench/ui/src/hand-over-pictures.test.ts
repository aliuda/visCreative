import { describe, expect, it } from 'vitest'
import { besideFilm, firstRows, pictureRows } from './hand-over-pictures'

const wide = 16 / 9, upright = 9 / 16
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)

describe('the rows of a contact sheet', () => {
  it('keeps every picture, in rows of similar height', () => {
    for (const ratios of [[wide], Array(7).fill(wide), [wide, upright, 1, wide, 3, 0.5, wide, upright, upright, wide, 1]]) {
      const rows = pictureRows(ratios, 5)
      expect(sum(rows)).toBe(ratios.length)
      let start = 0
      const heights = rows.map(length => 1 / sum(ratios.slice(start, start += length)))
      if (rows.length > 1) expect(Math.max(...heights) / Math.min(...heights)).toBeLessThan(2)
    }
    expect(pictureRows([], 5)).toEqual([])
    expect(pictureRows([wide, upright, wide], 3.3)).toEqual([3])
  })
  it('stops at the rows it may show, and never leaves the count on a sliver', () => {
    expect(firstRows(Array(20).fill(wide), 6.5, 1)).toEqual([4])
    expect(firstRows([wide, wide], 6.5, 1)).toEqual([2])
    // The fifth would be 26 px wide on the narrowest card
    expect(firstRows([wide, wide, wide, upright, wide, wide, wide], 6, 1)).toEqual([3])
    expect(firstRows(Array(30).fill(wide), 5, 3)).toHaveLength(3)
  })
  it('stays quick for the largest hand-over', () => {
    const started = performance.now()
    pictureRows(Array.from({ length: 200 }, (_, index) => [wide, upright, 1][index % 3]!), 5)
    expect(performance.now() - started).toBeLessThan(100)
  })
})

it('gives an upright film and the pictures beside it the same height', () => {
  for (const count of [1, 2, 3, 8]) {
    const ratios = Array<number>(count).fill(wide), { rows, share } = besideFilm(upright, ratios)
    expect(sum(rows)).toBeLessThanOrEqual(count)
    let start = 0
    const column = (1 - share) * sum(rows.map(length => 1 / sum(ratios.slice(start, start += length))))
    expect(share / upright, `${count}`).toBeCloseTo(column, 5)
  }
})
