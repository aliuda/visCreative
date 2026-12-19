import { EditorSelection, type EditorState, type StateCommand } from '@codemirror/state'
import type { KeyBinding } from '@codemirror/view'
import { inCodeFence } from './markdown'

// Asterisks rather than underscores: CommonMark lets `*` open and close inside a run of Han characters, `_` cannot.
const runBefore = (state: EditorState, at: number) => {
  let count = 0
  while (at - count > 0 && state.sliceDoc(at - count - 1, at - count) === '*') count++
  return count
}
const runAfter = (state: EditorState, at: number) => {
  let count = 0
  while (at + count < state.doc.length && state.sliceDoc(at + count, at + count + 1) === '*') count++
  return count
}
// Bold owns two asterisks and italic one, so `***both***` counts as both and `**bold**` is not italic.
const marked = (run: number, size: 1 | 2) => size === 2 ? run >= 2 : run % 2 === 1
// Edge markers pair with each other only if no marker of the same kind sits between them: `**a** and **b**` is two runs.
const balanced = (inner: string, size: 1 | 2) => !(inner.match(/\*+/g) ?? []).some(run => marked(run.length, size))

function toggle(size: 1 | 2): StateCommand {
  const marker = '*'.repeat(size)
  return ({ state, dispatch }) => {
    if (state.readOnly) return false
    dispatch(state.update(state.changeByRange(range => {
      const inner = state.sliceDoc(range.from, range.to)
      // Markers inside the selection: `**word**` selected as a whole.
      if (inner.length > size * 2 && marked(Math.min(runAfter(state, range.from), runBefore(state, range.to)), size) && !/^\*+$/.test(inner) && balanced(inner.slice(size, -size), size)) {
        return { changes: [{ from: range.from, to: range.from + size }, { from: range.to - size, to: range.to }], range: EditorSelection.range(range.from, range.to - size * 2) }
      }
      // Markers around the selection or the cursor.
      if (marked(Math.min(runBefore(state, range.from), runAfter(state, range.to)), size) && balanced(inner, size)) {
        return { changes: [{ from: range.from - size, to: range.from }, { from: range.to, to: range.to + size }], range: EditorSelection.range(range.from - size, range.to - size) }
      }
      return { changes: [{ from: range.from, insert: marker }, { from: range.to, insert: marker }], range: EditorSelection.range(range.from + size, range.to + size) }
    }), { scrollIntoView: true, userEvent: 'input.format' }))
    return true
  }
}

export const toggleBold = toggle(2)
export const toggleItalic = toggle(1)

const listItem = /^(\s*)(?:([-*+])|(\d{1,9})([.)]))(\s+)(\[[ xX]\](?:\s+|$))?/
// `* * *` and `- - -` are scene breaks, not list items.
const thematicBreak = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/

/** Enter in a list item starts the next item; Enter on an empty item ends the list. */
export const continueList: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly || state.selection.ranges.length !== 1) return false
  const range = state.selection.main
  const line = state.doc.lineAt(range.from)
  if (state.doc.lineAt(range.to).number !== line.number) return false
  const match = listItem.exec(line.text)
  if (!match || thematicBreak.test(line.text) || range.from < line.from + match[0].length || inCodeFence(state, line.from)) return false
  const [whole, indent = '', bullet, number, delimiter, space = ' ', task] = match
  if (line.text.length === whole.length) {
    // An empty item ends the list instead of piling up markers.
    dispatch(state.update({ changes: { from: line.from, to: line.to }, selection: { anchor: line.from }, scrollIntoView: true, userEvent: 'input' }))
    return true
  }
  const next = bullet ?? `${Number(number) + 1}${delimiter}`
  const insert = `\n${indent}${next}${space}${task ? '[ ] ' : ''}`
  dispatch(state.update(state.replaceSelection(insert), { scrollIntoView: true, userEvent: 'input' }))
  return true
}

export const formattingKeymap: KeyBinding[] = [
  { key: 'Mod-b', run: view => !view.composing && toggleBold(view), preventDefault: true },
  { key: 'Mod-i', run: view => !view.composing && toggleItalic(view), preventDefault: true },
  // CodeMirror already drops key events mid-composition; the explicit check covers IMEs that confirm with Enter.
  { key: 'Enter', run: view => !view.compositionStarted && continueList(view) },
]
