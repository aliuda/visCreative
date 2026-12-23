import type { TimelineDoc } from '@vis/protocol'
import { LocaleProvider } from '@vis/ui-kit'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTimelineDraft } from './draft'
import { HistoryControls, stepHistory, undoRedoState } from './HistoryControls'
import { viewOnlyDraft } from './model/snapshots'
import type { TimelineDraft, TimelineEditorHost } from './types'

const doc = (name: string): TimelineDoc => ({ version: 1, tracks: [{ id: 'video', kind: 'video', name, muted: false, volume: 1, clips: [] }] })
const nameOf = (draft: TimelineDraft) => (draft.doc.tracks[0] as { name?: string }).name

function setup() {
  const host = {
    node: { nodeId: 'timeline', slots: [{ slotKey: 'main', revision: 1, content: { type: 'timeline', doc: doc('first') } }] },
    nodes: [], commit: vi.fn(async () => 'ok'),
  } as unknown as TimelineEditorHost
  const controller = createTimelineDraft(host)
  const onHistory = vi.fn<NonNullable<TimelineEditorHost['onHistory']>>()
  let open = true
  let shown: TimelineDraft | undefined
  const current = () => open ? { draft: shown ?? controller.getSnapshot(), onHistory } : null
  return { controller, onHistory, current, close: () => { open = false }, show: (draft: TimelineDraft) => { shown = draft }, edit: (name: string) => controller.getSnapshot().edit(doc(name)) }
}
const buttons = (draft: TimelineDraft) => {
  const html = renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale: () => {}, children: createElement(HistoryControls, { draft, onHistory: undefined }) }))
  expect(html).not.toMatch(/\sdisabled/)
  return [...html.matchAll(/aria-disabled="(\w+)"/g)].map(match => match[1])
}

describe('timeline undo and redo', () => {
  afterEach(() => { vi.useRealTimers() })

  it('follows the draft stack with aria-disabled, so the last step keeps the focus', () => {
    vi.useFakeTimers()
    const { controller, current, edit } = setup()
    expect(buttons(controller.getSnapshot())).toEqual(['true', 'true'])
    edit('second')
    expect(buttons(controller.getSnapshot())).toEqual(['false', 'true'])
    stepHistory('undo', current)
    expect(buttons(controller.getSnapshot())).toEqual(['true', 'false'])
  })

  it('reports only steps that changed the document, and the reverse goes back', () => {
    vi.useFakeTimers()
    const { controller, onHistory, current, edit } = setup()
    stepHistory('undo', current)
    expect(onHistory).not.toHaveBeenCalled()
    edit('second')
    stepHistory('undo', current)
    expect(onHistory).toHaveBeenLastCalledWith('undo', expect.any(Function))
    onHistory.mock.lastCall![1]()
    expect(nameOf(controller.getSnapshot())).toBe('second')
    expect(onHistory).toHaveBeenLastCalledWith('redo', expect.any(Function))
  })

  it('does not reverse over a later edit or after the editor closed', () => {
    vi.useFakeTimers()
    const { controller, onHistory, current, close, edit } = setup()
    edit('second')
    stepHistory('undo', current)
    stepHistory('redo', current)
    const reverse = onHistory.mock.lastCall![1]
    edit('third')
    reverse()
    expect(nameOf(controller.getSnapshot())).toBe('third')
    stepHistory('undo', current)
    close()
    onHistory.mock.lastCall![1]()
    expect(nameOf(controller.getSnapshot())).toBe('second')
  })

  it('allows neither during a conflict nor while a snapshot is compared, and never reaches the draft underneath', () => {
    vi.useFakeTimers()
    const { controller, onHistory, current, show, edit } = setup()
    edit('second')
    const draft = controller.getSnapshot()
    expect(undoRedoState({ ...draft, canRedo: true, conflict: { theirs: doc('theirs'), revision: 2 } })).toEqual({ canUndo: false, canRedo: false })
    stepHistory('undo', current)
    const reverse = onHistory.mock.lastCall![1]
    show(viewOnlyDraft(controller.getSnapshot(), doc('snapshot')))
    expect(undoRedoState(current()!.draft)).toEqual({ canUndo: false, canRedo: false })
    stepHistory('redo', current)
    reverse()
    expect(nameOf(controller.getSnapshot())).toBe('first')
    expect(onHistory).toHaveBeenCalledTimes(1)
  })
})
