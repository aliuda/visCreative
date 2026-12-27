// How the report's pictures share its width (RFC 0062). A row fills the width, so the sum of its ratios alone sets its
// height: nothing here measures the card, and no picture is cropped to fit.

/** Row lengths, in order, whose ratio sums stay closest to `target`; a larger target makes lower rows. */
export function pictureRows(ratios: readonly number[], target: number): number[] {
  const best: { cost: number; from: number }[] = [{ cost: 0, from: 0 }]
  for (let end = 1; end <= ratios.length; end++) {
    best[end] = { cost: Infinity, from: end - 1 }
    let sum = 0
    for (let from = end - 1; from >= 0 && (sum < target * 3 || from === end - 1); from--) {
      sum += ratios[from]!
      const cost = best[from]!.cost + Math.log(sum / target) ** 2
      if (cost < best[end]!.cost) best[end] = { cost, from }
    }
  }
  const rows: number[] = []
  for (let end = ratios.length; end > 0; end = best[end]!.from) rows.unshift(end - best[end]!.from)
  return rows
}

function nearestRow(ratios: readonly number[], target: number): number {
  let length = 1, sum = ratios[0]!
  while (length < ratios.length && Math.abs(Math.log((sum + ratios[length]!) / target)) < Math.abs(Math.log(sum / target))) sum += ratios[length++]!
  return length
}

/** The first `max` rows. A last tile that has to carry "+12" is never a sliver: thin ones make way for a wider picture. */
export function firstRows(ratios: readonly number[], target: number, max: number): number[] {
  // A single row owes nothing to the rows after it
  const rows = max === 1 ? [nearestRow(ratios, target)] : pictureRows(ratios, target).slice(0, max)
  const count = () => rows.reduce((sum, length) => sum + length, 0)
  if (count() === ratios.length) return rows
  const thin = () => {
    const end = count(), row = ratios.slice(end - rows.at(-1)!, end)
    return row.at(-1)! / row.reduce((sum, ratio) => sum + ratio, 0) < 0.155
  }
  while (rows.at(-1)! > 1 && thin()) rows[rows.length - 1]!--
  return rows
}

/** Beside an upright film: the rows whose column is as tall as the film, and the film's share of the width. */
export function besideFilm(film: number, ratios: readonly number[]): { rows: number[]; share: number } {
  let best = { rows: [1], share: 0.5, off: Infinity }
  for (const per of [1, 2, 3]) for (let count = 1; count <= 4 && count * per < ratios.length + per; count++) {
    const rows = Array.from({ length: count }, (_, row) => Math.min(per, ratios.length - row * per))
    const height = rows.reduce((sum, length, row) => sum + 1 / ratios.slice(row * per, row * per + length).reduce((a, b) => a + b, 0), 0)
    // The column is 1 wide, the film as wide as its height times its ratio; about two thirds of the card's width looks right
    const width = 1 + height * film, off = Math.abs(height / width - 0.65)
    if (off < best.off) best = { rows, share: height * film / width, off }
  }
  return { rows: best.rows, share: best.share }
}
