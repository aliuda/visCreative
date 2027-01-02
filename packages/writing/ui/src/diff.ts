/**
 * Pure line/paragraph diff and single-hunk restore utilities for historical revision comparison (RFC 0059 Phase 2).
 * Dependency-free: uses LCS with prefix/suffix trimming and a size guard for very large chapters.
 */

export type DiffLine = {
  kind: 'same' | 'removed' | 'added'
  text: string
  /** 1-based line number in the historical (old) text, when present */
  oldLine?: number
  /** 1-based line number in the current (new) text, when present */
  newLine?: number
}

export type SideBySideRow = {
  kind: 'same' | 'change'
  oldLine: number | null
  oldText: string | null
  newLine: number | null
  newText: string | null
}

export type DiffHunk = {
  id: number
  /** 0-based line range [oldStart, oldEnd) in splitLines(oldText) */
  oldStart: number
  oldEnd: number
  /** 0-based line range [newStart, newEnd) in splitLines(newText) */
  newStart: number
  newEnd: number
  oldLines: string[]
  newLines: string[]
  rows: SideBySideRow[]
  beforeContext: SideBySideRow[]
  afterContext: SideBySideRow[]
}

export type RevisionDiffResult = {
  hunks: DiffHunk[]
  identical: boolean
}

/** Bijective line split: '' -> [], 'a' -> ['a'], 'a\n' -> ['a', ''], so joinLines(splitLines(s)) === s for all s. */
export function splitLines(text: string): string[] {
  return text === '' ? [] : text.split('\n')
}

export function joinLines(lines: readonly string[]): string {
  return lines.join('\n')
}

/** Compute an LCS line diff from `oldText` (historical) to `newText` (current). */
export function diffLines(oldText: string, newText: string, limit = 4_000_000): DiffLine[] {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }

  const out: DiffLine[] = []
  for (let i = 0; i < start; i++) out.push({ kind: 'same', text: a[i]!, oldLine: i + 1, newLine: i + 1 })

  const x = a.slice(start, endA)
  const y = b.slice(start, endB)
  if (x.length * y.length > limit) {
    for (let i = 0; i < x.length; i++) out.push({ kind: 'removed', text: x[i]!, oldLine: start + i + 1 })
    for (let j = 0; j < y.length; j++) out.push({ kind: 'added', text: y[j]!, newLine: start + j + 1 })
  } else {
    const width = y.length + 1
    const table = new Uint32Array((x.length + 1) * width)
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        table[i * width + j] = x[i] === y[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) {
        out.push({ kind: 'same', text: x[i]!, oldLine: start + i + 1, newLine: start + j + 1 })
        i++; j++
      } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
        out.push({ kind: 'removed', text: x[i]!, oldLine: start + i + 1 })
        i++
      } else {
        out.push({ kind: 'added', text: y[j]!, newLine: start + j + 1 })
        j++
      }
    }
    while (i < x.length) { out.push({ kind: 'removed', text: x[i]!, oldLine: start + i + 1 }); i++ }
    while (j < y.length) { out.push({ kind: 'added', text: y[j]!, newLine: start + j + 1 }); j++ }
  }

  for (let k = 0; k < a.length - endA; k++) {
    out.push({ kind: 'same', text: a[endA + k]!, oldLine: endA + k + 1, newLine: endB + k + 1 })
  }
  return out
}

function sameRow(line: DiffLine): SideBySideRow {
  return { kind: 'same', oldLine: line.oldLine ?? null, oldText: line.text, newLine: line.newLine ?? null, newText: line.text }
}

/** Group diff lines into restorable change hunks with aligned side-by-side rows and surrounding context. */
export function computeDiffHunks(oldText: string, newText: string, contextLines = 2, limit = 4_000_000): RevisionDiffResult {
  if (oldText === newText) return { hunks: [], identical: true }
  const lines = diffLines(oldText, newText, limit)
  const hunks: DiffHunk[] = []
  let i = 0
  let oldCursor = 0
  let newCursor = 0
  while (i < lines.length) {
    if (lines[i]!.kind === 'same') {
      oldCursor++
      newCursor++
      i++
      continue
    }
    const startIdx = i
    const oldStart = oldCursor
    const newStart = newCursor
    const removed: DiffLine[] = []
    const added: DiffLine[] = []
    while (i < lines.length && lines[i]!.kind !== 'same') {
      const item = lines[i]!
      if (item.kind === 'removed') { removed.push(item); oldCursor++ }
      else { added.push(item); newCursor++ }
      i++
    }
    const endIdx = i
    const rows: SideBySideRow[] = []
    const count = Math.max(removed.length, added.length)
    for (let r = 0; r < count; r++) {
      const rem = removed[r]
      const add = added[r]
      rows.push({
        kind: 'change',
        oldLine: rem?.oldLine ?? null,
        oldText: rem ? rem.text : null,
        newLine: add?.newLine ?? null,
        newText: add ? add.text : null,
      })
    }
    const beforeContext: SideBySideRow[] = []
    for (let c = Math.max(0, startIdx - contextLines); c < startIdx; c++) {
      if (lines[c]!.kind === 'same') beforeContext.push(sameRow(lines[c]!))
    }
    const afterContext: SideBySideRow[] = []
    for (let c = endIdx; c < Math.min(lines.length, endIdx + contextLines); c++) {
      if (lines[c]!.kind === 'same') afterContext.push(sameRow(lines[c]!))
      else break
    }
    hunks.push({
      id: hunks.length,
      oldStart,
      oldEnd: oldCursor,
      newStart,
      newEnd: newCursor,
      oldLines: removed.map(item => item.text),
      newLines: added.map(item => item.text),
      rows,
      beforeContext,
      afterContext,
    })
  }
  return { hunks, identical: hunks.length === 0 }
}

/**
 * Apply a single historical hunk back onto `currentText`, replacing only its current line range [newStart, newEnd)
 * with the historical `oldLines`. All other lines remain untouched.
 */
export function applyRestoreHunk(currentText: string, hunk: Pick<DiffHunk, 'newStart' | 'newEnd' | 'oldLines'>): string {
  const lines = splitLines(currentText)
  const next = [...lines.slice(0, hunk.newStart), ...hunk.oldLines, ...lines.slice(hunk.newEnd)]
  return joinLines(next)
}
