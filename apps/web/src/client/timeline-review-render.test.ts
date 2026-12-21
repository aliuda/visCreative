/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// RFC 0058 1.3 in real Chromium: the editor's Review panel, the proposal A/B compare, the draft guard before Accept and
// Undo Agent edit, the explicit stale overwrite, and the localized refusals. The real editor shell and draft run against
// an in-memory host with the server's shapes; media panels are probes that expose the shown draft.
let browser: Browser
let page: Page
let bundle: string
const errors: string[] = []

describe.skipIf(!existsSync(chromePath()))('timeline review in the editor', () => {
  beforeAll(async () => {
    const result = await build({
      stdin: { contents: `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { TimelineEditor } from '../../../../packages/timeline/ui/src/TimelineEditor'
        import { LocaleProvider } from '@vis/ui-kit'
        const root = createRoot(document.getElementById('root'))
        const clip = (id, startMs, outMs = 1000) => ({ id, source: { nodeId: 'source', assetVersionId: 'source' }, startMs, inMs: 0, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0 })
        const cut = (...ids) => ({ version: 1, tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: ids.map((id, i) => clip(id, i * 1000)) }] })
        window.cut = cut
        const initial = { nodeId: 'timeline', kind: 'timeline', title: 'Cut', x: 0, y: 0, w: 100, h: 100, z: 0, layoutRevision: 1,
          slots: [{ slotId: 'timeline', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc: cut('first', 'second') } }] }
        const source = { nodeId: 'source', kind: 'video', title: 'Source', x: 0, y: 0, w: 100, h: 100, z: 0, layoutRevision: 1,
          slots: [{ slotId: 'source', slotKey: 'main', revision: 1, contentType: 'asset', content: { type: 'asset', assetVersionId: 'source' } }] }
        let node = initial
        let options = {}
        // The server: its revision moves with every commit, accept and revert; canvas events echo writes to the editor
        const server = { revision: 1, proposals: [], docs: {}, edits: [], failures: [], listeners: new Set() }
        window.server = server
        const echo = doc => setTimeout(() => {
          const slot = node.slots[0]
          node = { ...node, slots: [{ ...slot, revision: server.revision, content: { type: 'timeline', doc } }] }
          render()
          server.listeners.forEach(listener => listener())
        }, 0)
        window.remote = doc => { server.revision++; echo(doc) }
        const fail = () => { const failure = server.failures.shift(); if (failure) throw failure }
        const view = p => ({ ...p, status: p.baseRevision === server.revision ? 'pending' : 'stale' })
        const review = {
          list: async () => ({ proposals: server.proposals.map(view), edits: server.edits }),
          proposal: async id => { const p = server.proposals.find(p => p.id === id); return { proposal: view(p), doc: server.docs[id], currentRevision: server.revision } },
          accept: async (id, input) => {
            window.calls.push(['accept', id, input])
            fail()
            server.revision++
            server.proposals = server.proposals.filter(p => p.id !== id)
            echo(server.docs[id])
            return { revision: server.revision }
          },
          reject: async id => { window.calls.push(['reject', id]); server.proposals = server.proposals.filter(p => p.id !== id); server.listeners.forEach(listener => listener()) },
          revert: async (operationId, input) => {
            window.calls.push(['revert', operationId, input])
            fail()
            const edit = server.edits.find(edit => edit.operationId === operationId)
            if (edit.revert.removesTimeline) return { removedNodeId: 'timeline' }
            server.revision++
            echo(cut('first', 'second'))
            return { revision: server.revision }
          },
          sessionTitle: id => id === 'session' ? 'Editing Agent' : undefined,
          subscribe: listener => { server.listeners.add(listener); return () => server.listeners.delete(listener) },
        }
        const host = () => ({
          node, nodes: [node, source],
          assetUrl: () => '', filmstripUrl: () => '',
          preview: async (_id, kind) => kind === 'peaks' ? { kind: 'peaks', peaks: [], binsPerSecond: 10, durationMs: 4000 } : { kind: 'filmstrip', frames: 1, intervalMs: 1000 },
          assetInfo: async () => ({ kind: 'video', durationMs: 4000, width: 320, height: 240, version: 1, fps: 25 }),
          commit: async (next, expected) => { window.calls.push(['commit', next, expected]); server.revision = expected + 1; echo(next); return 'ok' },
          review, ...(options.request ? { reviewRequest: options.request } : {}),
          download() {}, showOnCanvas() {}, onClose() { window.calls.push(['close']) },
        })
        const render = () => flushSync(() => root.render(createElement(LocaleProvider, { locale: 'en', setLocale() {} }, createElement(TimelineEditor, { key: window.generation, host: host() }))))
        window.mount = next => { window.generation = (window.generation ?? 0) + 1; options = next; window.calls = []; node = initial; render() }
      `, resolveDir: import.meta.dirname, loader: 'ts' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      loader: { '.css': 'empty' },
      plugins: [{ name: 'panel-probes', setup(builder) {
        builder.onLoad({ filter: /[/\\](MediaBin|Inspector|Preview)\.tsx$/ }, args => {
          const name = args.path.match(/([^/\\]+)\.tsx$/)![1]!
          return { contents: `export function ${name}(props) { if ('${name}' === 'Inspector') window.draft = props.draft; return null }
            export function OutputSettings() { return null }
            export function VolumeControl() { return null }`, loader: 'js' }
        })
      } }],
    })
    bundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    // The draft autosaves 500 ms after an edit. Tests that need an unsaved draft pause the page clock around it, since
    // on a loaded runner a few clicks can take longer than that, and a saved draft never shows the guard.
    await page.clock.install()
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  }, 30_000)
  beforeEach(async () => {
    errors.length = 0
    await page.clock.resume()
    await page.goto('about:blank')
    await page.setContent('<div id="root"></div>')
    await page.evaluate(() => {
      let next = 0
      if (!crypto.randomUUID) Object.defineProperty(crypto, 'randomUUID', { value: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}` })
    })
    await page.addScriptTag({ content: bundle })
    await page.evaluate(() => window.addEventListener('unhandledrejection', event => { throw new Error(`unhandled: ${String(event.reason?.code ?? event.reason)}`) }))
  })
  afterAll(async () => { await browser?.close() }, 30_000)

  const proposal = { id: 'proposal', slotId: 'timeline', nodeId: 'timeline', sessionId: 'session', baseRevision: 1, summary: 'Tighten the opening', createdAt: Date.UTC(2026, 11, 20, 9), resolvedAt: null, operationId: null }
  const edit = (revert: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ operationId: 'agent-op', sessionId: 'session', slotId: 'timeline', nodeId: 'timeline', firstRevision: 2, lastRevision: 2, createdAt: Date.UTC(2026, 11, 20, 8),
    revert: { status: 'available', removesTimeline: false, laterRevisions: 0, ...revert }, ...extra })
  const seed = (data: { proposals?: unknown[]; edits?: unknown[] }) => page.evaluate(data => {
    const server = (window as any).server
    server.proposals = data.proposals ?? []
    server.edits = data.edits ?? []
    server.docs = { proposal: (window as any).cut('first') }
  }, data)
  const mount = (options: { request?: unknown } = {}) => page.evaluate(options => (window as any).mount(options), options)
  const calls = () => page.evaluate(() => (window as any).calls as unknown[][])
  const clipIds = () => page.evaluate(() => (window as any).draft.doc.tracks[0].clips.map((clip: { id: string }) => clip.id) as string[])
  const draftState = () => page.evaluate(() => ({ saveState: (window as any).draft.saveState as string, conflict: !!(window as any).draft.conflict }))
  const unsavedEdit = () => page.evaluate(() => (window as any).draft.edit((window as any).cut('first', 'second', 'mine')))
  /** Stops page timers, the autosave among them, so an unsaved edit stays unsaved until the author decides */
  const holdAutosave = async () => {
    // The page clock keeps running while its time travels back to us, and pauseAt refuses a time in the past. Aim a
    // minute ahead, beyond the test timeout, so no stall can overtake it; the jump only fires timers that were already
    // due, and the edit comes after the pause, so the autosave is not among them.
    const now = await page.evaluate(() => Date.now())
    await page.clock.pauseAt(now + 60_000)
  }
  const toggle = () => page.getByRole('button', { name: 'Review', exact: true })
  const panel = () => page.getByRole('dialog', { name: 'Agent proposals and edits to this timeline' })
  const banner = () => page.getByRole('region', { name: 'Review', exact: true })
  const dialog = (name: string) => page.getByRole('alertdialog', { name })

  it('lists proposals and edits, compares the candidate read-only, and accepts in one adopted step', async () => {
    await seed({ proposals: [proposal], edits: [edit({ status: 'unavailable', reason: 'changed_since' })] })
    await mount()
    await expect.poll(() => toggle().textContent()).toBe('Review1')
    await toggle().click()
    const item = panel().getByRole('listitem', { name: 'Tighten the opening' })
    expect(await item.getByText('Pending', { exact: true }).isVisible()).toBe(true)
    expect(await item.getByText(/^From Editing Agent/).isVisible()).toBe(true)
    expect(await panel().getByRole('note').textContent()).toBe('Changed since the Agent’s edit (renamed, moved, rewired or used by another node)')
    await item.getByRole('button', { name: 'Review…' }).click()
    expect(await banner().getByRole('status').textContent()).toBe('Viewing the proposal (B): Tighten the opening')
    expect(await clipIds()).toEqual(['first'])
    await banner().getByRole('button', { name: 'Current timeline (A)' }).click()
    expect(await clipIds()).toEqual(['first', 'second'])
    await banner().getByRole('button', { name: 'Accept', exact: true }).click()
    await expect.poll(() => page.getByText('Proposal accepted. Press Ctrl+Z on the canvas to undo it.').isVisible()).toBe(true)
    expect(await calls()).toEqual([['accept', 'proposal', { expectedRevision: 1 }]])
    // The editor adopts the accepted revision as a clean load, never as a conflict and never as a local edit to save
    await expect.poll(clipIds).toEqual(['first'])
    expect(await draftState()).toEqual({ saveState: 'saved', conflict: false })
    expect(await banner().count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('guards a dirty draft: discard drops it, save first makes the proposal stale and asks before replacing', async () => {
    await seed({ proposals: [proposal] })
    await mount({ request: { proposalId: 'proposal', seq: 1 } })
    await expect.poll(() => banner().count()).toBe(1)
    await banner().getByRole('button', { name: 'Exit review' }).click()
    await holdAutosave()
    await unsavedEdit()
    await toggle().click()
    await panel().getByRole('button', { name: 'Review…' }).click()
    const guard = dialog('You have unsaved changes')
    await guard.getByRole('button', { name: 'Discard my changes' }).click()
    await expect.poll(() => banner().count()).toBe(1)
    await banner().getByRole('button', { name: 'Exit review' }).click()
    expect(await clipIds()).toEqual(['first', 'second'])
    expect((await calls()).filter(call => call[0] === 'commit')).toEqual([])

    await unsavedEdit()
    await toggle().click()
    await panel().getByRole('button', { name: 'Review…' }).click()
    await dialog('You have unsaved changes').getByRole('button', { name: 'Save my changes first' }).click()
    // The save's canvas echo is a timer
    await page.clock.resume()
    // Saving moved the slot to revision 2, so the proposal made from revision 1 is now stale
    await expect.poll(() => banner().getByText('Stale', { exact: true }).isVisible()).toBe(true)
    expect(await banner().getByText('Made from revision 1; the timeline is now at revision 2').isVisible()).toBe(true)
    await banner().getByRole('button', { name: 'Accept and replace the current cut…' }).click()
    const stale = dialog('Replace the current cut?')
    expect(await stale.getByText(/This proposal was made from revision 1; the timeline is now at revision 2/).isVisible()).toBe(true)
    await stale.getByRole('button', { name: 'Cancel' }).click()
    expect((await calls()).filter(call => call[0] === 'accept')).toEqual([])
    await banner().getByRole('button', { name: 'Accept and replace the current cut…' }).click()
    await dialog('Replace the current cut?').getByRole('button', { name: 'Replace current cut' }).click()
    await expect.poll(() => page.getByText('Proposal accepted. Press Ctrl+Z on the canvas to undo it.').isVisible()).toBe(true)
    expect((await calls()).filter(call => call[0] === 'accept')).toEqual([['accept', 'proposal', { expectedRevision: 2, overwrite: true }]])
    await expect.poll(clipIds).toEqual(['first'])
    expect(errors).toEqual([])
  })

  it('rereads and asks again on revision_conflict, and says so when a proposal was already resolved', async () => {
    await seed({ proposals: [proposal] })
    await page.evaluate(() => (window as any).server.failures.push({ code: 'revision_conflict', message: 'changed', data: { reason: 'revision_conflict' } }))
    await mount({ request: { proposalId: 'proposal', seq: 1 } })
    await expect.poll(() => banner().count()).toBe(1)
    // Another client saved between the author's look and the click
    await page.evaluate(() => { (window as any).server.revision++ })
    await banner().getByRole('button', { name: 'Accept', exact: true }).click()
    await expect.poll(() => page.getByRole('alert').textContent()).toContain('The timeline changed while you were reviewing. Check again, then confirm.')
    expect(await banner().getByRole('button', { name: 'Accept and replace the current cut…' }).isVisible()).toBe(true)
    expect(await calls()).toEqual([['accept', 'proposal', { expectedRevision: 1 }]])

    await page.evaluate(() => (window as any).server.failures.push({ code: 'revision_conflict', message: 'resolved', data: { reason: 'timeline.proposal_resolved', params: { status: 'accepted' } } }))
    await banner().getByRole('button', { name: 'Accept and replace the current cut…' }).click()
    await dialog('Replace the current cut?').getByRole('button', { name: 'Replace current cut' }).click()
    await expect.poll(() => page.getByRole('alert').textContent()).toContain('This proposal has already been resolved')
    expect(await banner().count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('undoes an Agent edit with an explicit overwrite, and reports a changed node instead of failing silently', async () => {
    await seed({ edits: [edit({ status: 'overwrite', laterRevisions: 1 })] })
    await page.evaluate(() => { (window as any).server.revision = 3 })
    await mount({ request: { operationId: 'agent-op', seq: 1 } })
    const confirm = dialog('Undo the Agent edit?')
    await expect.poll(() => confirm.count()).toBe(1)
    expect(await confirm.getByText('The timeline goes back to revision 1, as it was before this Agent edit.').isVisible()).toBe(true)
    expect(await confirm.getByText('1 later revision exists after this edit; undoing discards it too.').isVisible()).toBe(true)
    await page.evaluate(() => (window as any).server.failures.push({ code: 'revision_conflict', message: 'guard', data: { reason: 'canvas.history_conflict', params: { reason: 'node_changed' } } }))
    await confirm.getByRole('button', { name: 'Undo Agent edit' }).click()
    await expect.poll(() => page.getByRole('alert').textContent()).toContain('Changed since the Agent’s edit')
    expect(await calls()).toEqual([['revert', 'agent-op', { expectedRevision: 3, overwrite: true }]])

    await toggle().click()
    await panel().getByRole('button', { name: 'Undo Agent edit…' }).click()
    await dialog('Undo the Agent edit?').getByRole('button', { name: 'Undo Agent edit' }).click()
    await expect.poll(() => page.getByText('Agent edit undone. Press Ctrl+Z on the canvas to bring it back.').isVisible()).toBe(true)
    await expect.poll(() => page.evaluate(() => (window as any).draft.baseRevision)).toBe(4)
    expect(await draftState()).toEqual({ saveState: 'saved', conflict: false })
    expect(errors).toEqual([])
  })

  it('guards a dirty draft before Undo Agent edit and removes an Agent-created timeline after confirmation', async () => {
    await seed({ edits: [edit({ removesTimeline: true }, { firstRevision: 1, lastRevision: 1 })] })
    await mount()
    await holdAutosave()
    await unsavedEdit()
    await toggle().click()
    await panel().getByRole('button', { name: 'Remove Agent timeline…' }).click()
    await dialog('You have unsaved changes').getByRole('button', { name: 'Cancel' }).click()
    expect(await calls()).toEqual([])
    await toggle().click()
    await panel().getByRole('button', { name: 'Remove Agent timeline…' }).click()
    await dialog('You have unsaved changes').getByRole('button', { name: 'Discard my changes' }).click()
    const confirm = dialog('Remove the Agent timeline?')
    expect(await confirm.getByText('An Agent created this timeline and you have not edited it. Undoing removes it from the canvas.').isVisible()).toBe(true)
    await confirm.getByRole('button', { name: 'Remove timeline' }).click()
    await expect.poll(calls).toEqual([['revert', 'agent-op', { expectedRevision: 1 }], ['close']])
    expect(errors).toEqual([])
  })
})
