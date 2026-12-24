/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// RFC 0058 1.3 session card in real Chromium: before/after contact sheets by handle URL with loading, pending and dead
// handle states, the stale "current" sheet, Reject on the card, and Review / Undo Agent edit handed to the editor.
let browser: Browser
let page: Page
let bundle: string
const errors: string[] = []
const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

describe.skipIf(!existsSync(chromePath()))('timeline review session card', () => {
  beforeAll(async () => {
    const result = await build({
      stdin: { contents: `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { TimelineReviewStrip } from '../../../../packages/workbench/ui/src/TimelineReviewCard'
        import { LocaleProvider } from '@vis/ui-kit'
        const root = createRoot(document.getElementById('root'))
        const state = { proposals: [], edits: [], answers: {}, calls: [], revisions: { slot: 1 } }
        window.state = state
        const host = {
          proposals: () => state.proposals,
          edits: () => state.edits,
          nodeTitle: id => id === 'timeline' ? 'Opening cut' : undefined,
          slotRevision: id => state.revisions[id],
          images: async (source, fresh) => {
            const key = source.proposalId ? 'proposal:' + source.proposalId : 'slot:' + source.revision
            state.calls.push(['images', key, !!fresh])
            const queue = state.answers[key] ?? [{ status: 'ready', urls: ['/local-images/space/' + key.replace(/[^a-z0-9]/g, '') + 'handle'] }]
            return queue.length > 1 ? queue.shift() : queue[0]
          },
          reject: async id => { state.calls.push(['reject', id]); if (state.rejectFails) throw { code: 'revision_conflict', message: 'resolved', data: { reason: 'timeline.proposal_resolved', params: { status: 'accepted' } } } },
          review: proposal => state.calls.push(['review', proposal.id]),
          undo: edit => state.calls.push(['undo', edit.operationId]),
          hide: async edit => { state.calls.push(['hide', edit.operationId]); if (state.hideFails) throw new Error('offline'); state.edits = state.edits.map(other => other === edit ? { ...edit, hidden: true } : other); window.render() },
        }
        window.render = () => flushSync(() => root.render(createElement(LocaleProvider, { locale: 'en', setLocale() {} }, createElement(TimelineReviewStrip, { key: window.generation = (window.generation ?? 0) + 1, sessionId: 'session', host }))))
      `, resolveDir: import.meta.dirname, loader: 'ts' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      loader: { '.css': 'empty' },
    })
    bundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ viewport: { width: 420, height: 900 } })
    page.on('pageerror', error => errors.push(error.message))
    // The page and its sheet URLs are served here: a sheet is a 1x1 GIF unless the test kills its handle
    await page.route('http://review.test/**', route => {
      const url = route.request().url()
      if (!url.includes('/local-images/')) return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><div id="root"></div>' })
      return url.includes('dead') ? route.fulfill({ status: 404, body: '' }) : route.fulfill({ status: 200, contentType: 'image/gif', body: Buffer.from(pixel.split(',')[1]!, 'base64') })
    })
  }, 30_000)
  beforeEach(async () => {
    errors.length = 0
    await page.goto('http://review.test/')
    await page.addScriptTag({ content: bundle })
  })
  afterAll(async () => { await browser?.close() }, 30_000)

  const proposal = (extra: Record<string, unknown> = {}) => ({ id: 'proposal', slotId: 'slot', nodeId: 'timeline', sessionId: 'session', baseRevision: 1, summary: 'Tighten the opening', status: 'pending', createdAt: 1, resolvedAt: null, operationId: null, ...extra })
  const edit = (revert: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ operationId: 'agent-op', sessionId: 'session', slotId: 'slot', nodeId: 'timeline', firstRevision: 2, lastRevision: 3, createdAt: 2,
    revert: { status: 'available', removesTimeline: false, laterRevisions: 0, ...revert }, ...extra })
  const show = (data: Record<string, unknown>) => page.evaluate(data => { Object.assign((window as any).state, data); (window as any).render() }, data)
  const calls = () => page.evaluate(() => (window as any).state.calls as unknown[][])
  const card = (name: string) => page.getByRole('article', { name })
  const sources = (name: string) => card(name).getByRole('img').evaluateAll(images => images.map(image => [image.getAttribute('alt'), new URL((image as HTMLImageElement).src).pathname]))

  it('shows before and proposed sheets by handle URL, rejects on the card and hands Review to the editor', async () => {
    await show({ proposals: [proposal()], answers: { 'proposal:proposal': [{ status: 'pending', retryAfterMs: 10 }, { status: 'ready', urls: ['/local-images/space/afterhandle'] }] } })
    const name = 'Timeline proposal: Tighten the opening'
    expect(await page.getByRole('region', { name: 'Timeline review' }).isVisible()).toBe(true)
    expect(await card(name).getByText('Pending', { exact: true }).isVisible()).toBe(true)
    await expect.poll(() => sources(name)).toEqual([['Before frames', '/local-images/space/slot1handle'], ['Proposed frames', '/local-images/space/afterhandle']])
    // A pending render is polled again rather than shown as a failure
    expect((await calls()).filter(call => call[1] === 'proposal:proposal')).toEqual([['images', 'proposal:proposal', false], ['images', 'proposal:proposal', true]])
    await card(name).getByRole('button', { name: 'Review…' }).click()
    await page.evaluate(() => { (window as any).state.rejectFails = true })
    await card(name).getByRole('button', { name: 'Reject' }).click()
    await expect.poll(() => card(name).getByRole('alert').textContent()).toBe('This timeline proposal has already been resolved')
    expect((await calls()).filter(call => call[0] !== 'images')).toEqual([['review', 'proposal'], ['reject', 'proposal']])
    expect(errors).toEqual([])
  })

  it('adds the current sheet to a stale proposal and reissues a dead handle once', async () => {
    await show({ proposals: [proposal({ status: 'stale' })], revisions: { slot: 2 }, answers: { 'slot:1': [{ status: 'ready', urls: ['/local-images/space/dead'] }, { status: 'ready', urls: ['/local-images/space/fresh'] }] } })
    const name = 'Timeline proposal: Tighten the opening'
    expect(await card(name).getByText('Stale', { exact: true }).isVisible()).toBe(true)
    await expect.poll(() => sources(name)).toEqual([['Before frames', '/local-images/space/fresh'], ['Current frames', '/local-images/space/slot2handle'], ['Proposed frames', '/local-images/space/proposalproposalhandle']])
    expect((await calls()).filter(call => call[1] === 'slot:1')).toEqual([['images', 'slot:1', false], ['images', 'slot:1', true]])
    expect(errors).toEqual([])
  })

  it('offers Undo Agent edit, Remove Agent timeline or the reason it is unavailable', async () => {
    await show({ edits: [edit({ status: 'overwrite', laterRevisions: 2 })] })
    const name = 'Agent timeline edit: Opening cut'
    expect(await card(name).getByText('Revisions 2–3 · 2 later revisions').isVisible()).toBe(true)
    await expect.poll(() => sources(name)).toEqual([['Before frames', '/local-images/space/slot1handle'], ['After frames', '/local-images/space/slot3handle']])
    await card(name).getByRole('button', { name: 'Undo Agent edit…' }).click()
    expect((await calls()).filter(call => call[0] === 'undo')).toEqual([['undo', 'agent-op']])

    await show({ edits: [edit({ removesTimeline: true }, { firstRevision: 1, lastRevision: 1 })] })
    expect(await card(name).getByText('New', { exact: true }).isVisible()).toBe(true)
    expect(await card(name).getByRole('button', { name: 'Remove Agent timeline…' }).isVisible()).toBe(true)

    await show({ edits: [edit({ status: 'unavailable', reason: 'history_missing' })] })
    expect(await card(name).getByRole('note').textContent()).toBe('Earlier history isn’t in this copy of the project')
    expect(await card(name).getByRole('button').count()).toBe(1)
    // Without the predecessor there is no honest "before"; only the Agent's result is shown
    await expect.poll(() => sources(name)).toEqual([['After frames', '/local-images/space/slot3handle']])

    // Only the newest edit of each timeline is offered on the card
    await show({ edits: [edit({}, { operationId: 'older', createdAt: 1, firstRevision: 2, lastRevision: 2 }), edit({ status: 'unavailable', reason: 'already_reverted' }, { createdAt: 5 })] })
    expect(await page.getByRole('article').count()).toBe(1)
    expect(await card(name).getByRole('note').textContent()).toBe('Already undone')
    expect(errors).toEqual([])
  })

  it('closes an edit card without bringing an older edit forward, and keeps it when closing fails', async () => {
    const name = 'Agent timeline edit: Opening cut'
    await show({ hideFails: true, proposals: [proposal()], edits: [edit({}, { operationId: 'older', createdAt: 1 }), edit({}, { createdAt: 5 })] })
    const hide = page.getByRole('button', { name: 'Hide card (keeps the edit)' })
    // A proposal waits for a decision, so only the edit card can be closed
    expect(await hide.count()).toBe(1)
    await hide.click()
    await card(name).getByRole('alert').waitFor()
    await page.evaluate(() => { (window as any).state.hideFails = false })
    await hide.click()
    await card(name).waitFor({ state: 'detached' })
    expect(await page.getByRole('article').count()).toBe(1)
    expect((await calls()).filter(call => call[0] === 'hide' || call[0] === 'undo')).toEqual([['hide', 'agent-op'], ['hide', 'agent-op']])
    // The Agent's next edit of the same timeline shows a card again
    await page.evaluate(next => { const state = (window as any).state; state.edits = [...state.edits, next]; (window as any).render() }, edit({}, { operationId: 'newer', createdAt: 9 }))
    expect(await card(name).count()).toBe(1)
    expect(errors).toEqual([])
  })
})
