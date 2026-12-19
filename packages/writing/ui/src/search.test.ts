import { describe, expect, it } from 'vitest'
import { EditorState, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { SearchQuery, search, setSearchQuery } from '@codemirror/search'
import { countMatches, replaceAfterFlush, replaceCurrent } from './search'

function editor(doc: string, query: SearchQuery) {
  let state = EditorState.create({ doc, extensions: search() })
  const dispatch = (spec: TransactionSpec) => { state = state.update(spec).state }
  dispatch({ effects: setSearchQuery.of(query) })
  return { get state() { return state }, dispatch } as EditorView
}

it('expands absent captures as empty strings for single and bulk replacements', async () => {
  const query = new SearchQuery({ search: 'cat(s)?', replace: 'dog$1', regexp: true })
  const view = editor('cat cats', query)
  view.dispatch({ selection: { anchor: 0, head: 3 } })
  expect(replaceCurrent(view)).toBe(true)
  expect(view.state.doc.toString()).toBe('dog cats')
  expect(view.state.selection.main.from).toBe(4)
  const all = editor('cat cats', query)
  expect(await replaceAfterFlush(all, async () => true, () => true)).toBe(2)
  expect(all.state.doc.toString()).toBe('dog dogs')
  const either = editor('ab', new SearchQuery({ search: '(a)|(b)', replace: '$2$1:$&:$$:$12:$3\\n', regexp: true }))
  await replaceAfterFlush(either, async () => true, () => true)
  expect(either.state.doc.toString()).toBe('a:a:$:a2:$3\nb:b:$:2:$3\n')
})

it('blocks both commands for empty matches, even beyond the displayed count', async () => {
  for (const search of ['^', '\\b', 'x*', '(?=[\\s\\S])', 'a|(?=z)']) {
    const query = new SearchQuery({ search, regexp: true, replace: 'X' })
    const doc = 'a'.repeat(1002) + ' z'
    const view = editor(doc, query)
    expect(countMatches(view.state, query)?.zeroWidth, search).toBe(true)
    expect(replaceCurrent(view)).toBe(false)
    expect(await replaceAfterFlush(view, async () => true, () => true)).toBe(0)
    expect(view.state.doc.toString()).toBe(doc)
  }
})

it('blocks an empty caret match skipped by the full cursor after a non-empty match', async () => {
  const query = new SearchQuery({ search: 'x*', regexp: true, replace: 'X' })
  const view = editor('xxx', query)
  view.dispatch({ selection: { anchor: 3 } })
  expect(replaceCurrent(view)).toBe(false)
  expect(await replaceAfterFlush(view, async () => true, () => true)).toBe(0)
  expect(view.state.doc.toString()).toBe('xxx')
})

describe('replace all', () => {
  it('cancels if the submitted query changes during the save', async () => {
    const config = { search: 'cat', replace: 'dog' }
    for (const patch of [{ search: 'lamp' }, { replace: 'bird' }, { caseSensitive: true }]) {
      const view = editor('cat lamp', new SearchQuery(config))
      const result = replaceAfterFlush(view, async () => true, () => true)
      view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ ...config, ...patch })) })
      expect(await result).toBe(0)
      expect(view.state.doc.toString()).toBe('cat lamp')
    }
  })

  it('counts only precise matches that were replaced', async () => {
    const view = editor('e é', new SearchQuery({ search: 'e', replace: 'X' }))
    expect(await replaceAfterFlush(view, async () => true, () => true)).toBe(1)
    expect(view.state.doc.toString()).toBe('X é')
  })
})
