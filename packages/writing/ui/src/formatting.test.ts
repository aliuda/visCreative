import { describe, expect, it } from 'vitest'
import { EditorSelection, EditorState, type StateCommand } from '@codemirror/state'
import { continueList, toggleBold, toggleItalic } from './formatting'
import { manuscriptMarkdown } from './markdown'

// `|` marks the cursor; `«` and `»` mark a selection.
function run(command: StateCommand, marked: string, readOnly = false) {
  const anchor = marked.includes('«') ? marked.indexOf('«') : marked.indexOf('|')
  const head = marked.includes('«') ? marked.indexOf('»') - 1 : anchor
  let state = EditorState.create({ doc: marked.replace(/[«»|]/g, ''), selection: EditorSelection.single(anchor, head), extensions: [manuscriptMarkdown('Edit table'), EditorState.readOnly.of(readOnly)] })
  const handled = command({ state, dispatch: transaction => { state = transaction.state } })
  const { from, to } = state.selection.main
  const doc = state.doc.toString()
  return { handled, text: from === to ? doc.slice(0, from) + '|' + doc.slice(from) : doc.slice(0, from) + '«' + doc.slice(from, to) + '»' + doc.slice(to) }
}

describe('emphasis shortcuts', () => {
  it('wraps, unwraps and toggles an empty pair with asterisks', () => {
    expect(run(toggleBold, '清晨的«雾»升起').text).toBe('清晨的**«雾»**升起')
    expect(run(toggleBold, '清晨的**«雾»**升起').text).toBe('清晨的«雾»升起')
    expect(run(toggleBold, '清晨的«**雾**»升起').text).toBe('清晨的«雾»升起')
    expect(run(toggleBold, 'a|b').text).toBe('a**|**b')
    expect(run(toggleBold, 'a**|**b').text).toBe('a|b')
    expect(run(toggleItalic, '«mist»').text).toBe('*«mist»*')
    expect(run(toggleItalic, '*«mist»*').text).toBe('«mist»')
  })
  it('keeps bold and italic apart', () => {
    expect(run(toggleItalic, '**«bold»**').text).toBe('***«bold»***')
    expect(run(toggleItalic, '***«both»***').text).toBe('**«both»**')
    expect(run(toggleBold, '***«both»***').text).toBe('*«both»*')
    expect(run(toggleBold, '*«italic»*').text).toBe('***«italic»***')
    // Two separate bold runs are not one pair: the whole selection is wrapped instead of broken.
    expect(run(toggleBold, '«**a** and **b**»').text).toBe('**«**a** and **b**»**')
    expect(run(toggleBold, '«**a *b* c**»').text).toBe('«a *b* c»')
  })
  it('preserves outer markers belonging to separate runs', () => {
    expect(run(toggleBold, '**«a** and **b»**').text).toBe('****«a** and **b»****')
    expect(run(toggleItalic, '*«a* and *b»*').text).toBe('**«a* and *b»**')
  })
  it('refuses to change a read-only manuscript', () => {
    expect(run(toggleBold, '«locked»', true)).toEqual({ handled: false, text: '«locked»' })
  })
})

describe('list continuation', () => {
  it('continues bullets, numbers and task items with the same indent', () => {
    expect(run(continueList, '- 第一镜|').text).toBe('- 第一镜\n- |')
    expect(run(continueList, '  * nested|').text).toBe('  * nested\n  * |')
    expect(run(continueList, '9. nine|').text).toBe('9. nine\n10. |')
    expect(run(continueList, '1) one|').text).toBe('1) one\n2) |')
    expect(run(continueList, '- [x] done|').text).toBe('- [x] done\n- [ ] |')
  })
  it('splits an item at the cursor and ends the list on an empty item', () => {
    expect(run(continueList, '- 雾中|来信').text).toBe('- 雾中\n- |来信')
    expect(run(continueList, '- one\n- |').text).toBe('- one\n|')
    expect(run(continueList, '- [x] one\n- [ ]|').text).toBe('- [x] one\n|')
  })
  it('leaves ordinary lines, the marker itself and fenced code to the default Enter', () => {
    expect(run(continueList, '清晨|').handled).toBe(false)
    expect(run(continueList, '-| item').handled).toBe(false)
    expect(run(continueList, '**bold**|').handled).toBe(false)
    expect(run(continueList, '* * *|').handled).toBe(false)
    expect(run(continueList, '- - -|').handled).toBe(false)
    expect(run(continueList, '```\n- code|\n```').handled).toBe(false)
  })
})
