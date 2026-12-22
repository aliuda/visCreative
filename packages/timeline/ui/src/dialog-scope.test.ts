import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { LocaleProvider } from '@vis/ui-kit'
import { InterchangeDialog } from './InterchangeDialog'
import { ReviewDialog, type ReviewFlow } from './ReviewPanel'
import { INNER_MODAL, innerModal, tabTarget } from './model/shortcuts'
import type { TimelineInterchangeHost } from './types'

const render = (element: ReactElement) => renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale: () => {}, children: element }))
/** The opening tag of the dialog in the markup */
const dialogTag = (html: string) => html.match(/<div[^>]*role="(?:alert)?dialog"[^>]*>/)?.[0] ?? ''

describe('modal dialogs inside the timeline editor', () => {
  it('looks for a modal below the editor root, never for the editor or a popover', () => {
    const querySelectorAll = vi.fn((_selector: string): string[] => [])
    const closest = vi.fn((_selector: string) => ({ querySelectorAll }))
    expect(innerModal({ closest })).toBeNull()
    querySelectorAll.mockReturnValue(['below', 'on top'])
    expect(innerModal({ closest })).toBe('on top')
    expect(closest).toHaveBeenCalledWith('.vis-tl-editor')
    expect(querySelectorAll).toHaveBeenCalledWith(INNER_MODAL)
    // Popovers are role="dialog" without aria-modal, so every alternative has to ask for it
    for (const part of INNER_MODAL.split(', ')) expect(part).toContain('[aria-modal="true"]')
  })
  it('reports no modal outside an editor', () => {
    expect(innerModal(null)).toBeNull()
    expect(innerModal({ closest: () => null })).toBeNull()
  })
  it('keeps Tab and Shift+Tab inside the open modal', () => {
    type Item = { name: string; contains(other: Item | null): boolean }
    const item = (name: string): Item => ({ name, contains: () => false })
    const [path, checkbox, save, behind] = [item('path'), item('checkbox'), item('save'), item('behind')]
    const stops = [path, checkbox, save]
    const modal: Item = { name: 'modal', contains: other => other === modal || stops.includes(other!) }
    const next = (active: Item | null) => tabTarget(modal, stops, active, false)
    const previous = (active: Item | null) => tabTarget(modal, stops, active, true)
    // The ends wrap; between them the browser moves the focus itself
    expect(next(save)).toBe(path)
    expect(previous(path)).toBe(save)
    expect(next(checkbox)).toBeNull()
    expect(previous(checkbox)).toBeNull()
    // The container holds the focus after a press on the backdrop
    expect(next(modal)).toBe(path)
    expect(previous(modal)).toBe(save)
    // Focus that is behind the modal comes back in
    expect(next(behind)).toBe(path)
    expect(previous(behind)).toBe(save)
    // With every control disabled the modal keeps the focus
    expect(tabTarget(modal, [], modal, false)).toBe(modal)
  })
  it('makes the editable export a modal that can hold the focus itself', () => {
    const host: TimelineInterchangeHost = { pickFolder: vi.fn(), export: vi.fn(), cancel: vi.fn(), tasks: [] }
    const tag = dialogTag(render(createElement(InterchangeDialog, { host, prepare: vi.fn(), onClose: vi.fn() })))
    expect(tag).toContain('aria-modal="true"')
    expect(tag).toContain('tabindex="-1"')
  })
  it('makes the review confirmation a modal that can hold the focus itself', () => {
    const flow = { step: { kind: 'guard', target: { kind: 'proposal', proposalId: 'p1' } }, busy: false } as unknown as ReviewFlow
    const tag = dialogTag(render(createElement(ReviewDialog, { flow })))
    expect(tag).toContain('role="alertdialog"')
    expect(tag).toContain('aria-modal="true"')
    expect(tag).toContain('tabindex="-1"')
  })
})
