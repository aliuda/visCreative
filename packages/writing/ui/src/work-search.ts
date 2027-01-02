import { EditorState } from '@codemirror/state'
import { SearchQuery } from '@codemirror/search'
import { expandReplacement } from './search'

export type WorkSearchOptions = {
  search: string
  replace: string
  caseSensitive: boolean
  wholeWord: boolean
  regexp: boolean
}

export type WorkChapterSnapshot = {
  chapterId: string
  slotId: string
  title: string
  revision: number
  body: string
}

export type WorkSearchHunk = {
  id: string
  chapterId: string
  from: number
  to: number
  lineNumber: number
  matched: string
  replacement: string
  beforeLine: string
  afterLine: string
  matchStartInLine: number
  matchEndInLine: number
}

export type WorkSearchChapterGroup = {
  chapterId: string
  slotId: string
  title: string
  revision: number
  body: string
  hunks: WorkSearchHunk[]
}

export type WorkSearchResult = {
  valid: boolean
  zeroWidth: boolean
  groups: WorkSearchChapterGroup[]
  totalMatches: number
  capped: boolean
}

const MAX_TOTAL_MATCHES = 2000

/**
 * Search across a list of chapters using the same CodeMirror SearchQuery engine and replacement expansion rules as
 * in-chapter find/replace (RFC 0059 Phase 2). Returns reviewable per-match hunks grouped by chapter.
 */
export function searchWorkChapters(chapters: readonly WorkChapterSnapshot[], options: WorkSearchOptions, limit = MAX_TOTAL_MATCHES): WorkSearchResult {
  if (!options.search) return { valid: true, zeroWidth: false, groups: [], totalMatches: 0, capped: false }
  const query = new SearchQuery({
    search: options.search,
    replace: options.replace,
    caseSensitive: options.caseSensitive,
    wholeWord: options.wholeWord,
    regexp: options.regexp,
  })
  if (!query.valid) return { valid: false, zeroWidth: false, groups: [], totalMatches: 0, capped: false }

  const groups: WorkSearchChapterGroup[] = []
  let totalMatches = 0
  let zeroWidth = false
  let capped = false

  for (const chapter of chapters) {
    const state = EditorState.create({ doc: chapter.body })
    const cursor = query.getCursor(state)
    const hunks: WorkSearchHunk[] = []
    let index = 0
    for (let next = cursor.next(); !next.done; next = cursor.next()) {
      const { from, to } = next.value
      if (from === to) {
        zeroWidth = true
        break
      }
      if ('precise' in next.value && !next.value.precise) continue
      if (totalMatches >= limit) {
        capped = true
        break
      }
      const matched = chapter.body.slice(from, to)
      const replacement = expandReplacement(query, next.value)
      const line = state.doc.lineAt(from)
      const matchStartInLine = from - line.from
      // If a match spans multiple lines, preview from the first line's start through the last matched line's end
      const endLine = to <= line.to ? line : state.doc.lineAt(to)
      const spanText = chapter.body.slice(line.from, endLine.to)
      const relEnd = to - line.from
      const afterLine = spanText.slice(0, matchStartInLine) + replacement + spanText.slice(relEnd)
      hunks.push({
        id: `${chapter.chapterId}:${index++}:${from}:${to}`,
        chapterId: chapter.chapterId,
        from,
        to,
        lineNumber: line.number,
        matched,
        replacement,
        beforeLine: spanText,
        afterLine,
        matchStartInLine,
        matchEndInLine: relEnd,
      })
      totalMatches++
    }
    if (hunks.length) {
      groups.push({
        chapterId: chapter.chapterId,
        slotId: chapter.slotId,
        title: chapter.title,
        revision: chapter.revision,
        body: chapter.body,
        hunks,
      })
    }
    if (zeroWidth || capped) break
  }

  return { valid: true, zeroWidth, groups, totalMatches, capped }
}

/**
 * Apply only the selected non-overlapping hunks to a chapter body, splicing from back to front so offsets stay valid.
 */
export function applyChapterHunks(body: string, hunks: readonly WorkSearchHunk[], selectedIds: ReadonlySet<string>): { nextBody: string; appliedCount: number } {
  const chosen = hunks.filter(hunk => selectedIds.has(hunk.id)).sort((a, b) => b.from - a.from)
  if (!chosen.length) return { nextBody: body, appliedCount: 0 }
  let nextBody = body
  for (const hunk of chosen) {
    nextBody = nextBody.slice(0, hunk.from) + hunk.replacement + nextBody.slice(hunk.to)
  }
  return { nextBody, appliedCount: chosen.length }
}
