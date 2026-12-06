/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// RFC 0057 Phase 3 review: the series memory dialog against a fake host. Update applies only the comparison on screen,
// a publish choice is bound to the series memory it was shown for, and scope tags are visible in every column.
let browser: Browser
let page: Page
let bundle: string
type Call = { method: string; params: Record<string, unknown> }
const calls = () => page.evaluate('window.calls') as Promise<Call[]>
const run = (script: string, arg: unknown = null) => page.evaluate(({ script, arg }) => (window as unknown as Record<string, (arg: unknown) => void>)[script]!(arg), { script, arg })

describe.skipIf(!existsSync(chromePath()))('series memory dialog with a fake host', () => {
  beforeAll(async () => {
    const result = await build({
      stdin: { contents: `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { LocaleProvider } from '@vis/ui-kit'
        import { SeriesMemoryDialog } from '../../../../packages/library/ui/src/memory/SeriesMemory'
        const root = createRoot(document.getElementById('root'))
        const revision = (number, statement, scopeTags) => ({ revision: number, kind: 'visual_directive', title: 'Night palette', statement, rationale: '', rejectedOptions: [], scopeTags, publishedAt: 1 })
        let state
        const entryOf = () => ({ entryId: 'entry', kind: 'visual_directive', title: 'Night palette', statement: state.local, rationale: '', rejectedOptions: [], scopeTags: ['night'],
          status: 'active', locked: false, origin: 'author', revision: state.revision, createdAt: 1, updatedAt: 1, anchors: [], contentDigest: 'd',
          ...(state.seriesMemoryId ? { series: { seriesMemoryId: state.seriesMemoryId, seriesRevision: 1, seriesBaseRevision: 1, latestSeriesRevision: state.latest, modifiedLocally: true } } : {}) })
        const draw = () => flushSync(() => root.render(createElement(LocaleProvider, { locale: 'en', setLocale: () => {} },
          createElement(SeriesMemoryDialog, { host: state.host, entry: entryOf(), action: state.action, seriesName: 'Voyagers',
            onClose: () => { window.dismissed = true }, onDone: message => window.calls.push({ method: 'done', params: { message } }) }))))
        window.mount = options => {
          window.calls = []; window.dismissed = false
          state = { action: options.action, revision: 4, latest: 2, local: 'Cold blue light', seriesMemoryId: 'seriesMemory_a', hold: false, held: [], failUpdate: options.failUpdate ?? 0, conflict: !!options.conflict, lostPin: false }
          state.host = {
            call: (method, params) => {
              window.calls.push({ method, params })
              if (method === 'memory.seriesDiff') {
                const answer = () => ({ entry: entryOf(), pinned: revision(1, 'Cold blue light', []), latest: revision(state.latest, 'Teal light at night', ['night', 'Act 2']) })
                if (!state.hold) return Promise.resolve(answer())
                return new Promise(resolve => state.held.push(() => resolve(answer())))
              }
              if (method === 'memory.updateFromSeries' && state.failUpdate > 0) {
                state.failUpdate--
                return Promise.reject({ code: 'revision_conflict', data: { reason: 'memory.series_moved', params: { seriesRevision: 3 } } })
              }
              if (method === 'memory.publish' && state.lostPin && params.resolve) return Promise.reject({ code: 'revision_conflict', data: { reason: 'memory.series_required' } })
              if (method === 'memory.publish' && state.conflict && !params.resolve) return Promise.reject({ code: 'revision_conflict', data: { reason: 'memory.series_moved', params: { seriesRevision: 3 } } })
              if (method === 'memory.publish') return Promise.resolve({ entry: entryOf(), seriesMemoryId: 'seriesMemory_a', seriesRevision: 3 })
              return Promise.resolve(entryOf())
            },
          }
          draw()
        }
        // Another client edits the entry or publishes a series revision; the tab hands the dialog the live entry
        window.change = next => { Object.assign(state, next); draw() }
        window.release = () => { const held = state.held; state.held = []; state.hold = false; for (const resolve of held) resolve() }
      `, resolveDir: import.meta.dirname, loader: 'ts' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' },
    })
    bundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage()
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  }, 30_000)
  beforeEach(async () => {
    await page.goto('http://localhost/')
    await page.addScriptTag({ content: bundle })
  })
  afterAll(async () => { await browser?.close() }, 30_000)

  const dialog = () => page.getByRole('dialog', { name: 'Compare and update from series', exact: true })
  const update = () => dialog().getByRole('button', { name: 'Update to latest', exact: true })

  it('shows scope tags in all three columns, with an empty state for a side without tags', async () => {
    await run('mount', { action: 'update' })
    const column = (name: string) => dialog().getByRole('region', { name, exact: true }).getByRole('list', { name: 'Scope tags', exact: true })
    expect(await column('This project now').getByRole('listitem').allTextContents()).toEqual(['night'])
    expect(await column('Series version this project uses').getByRole('listitem').allTextContents()).toEqual(['No tags'])
    expect(await column('Latest series version').getByRole('listitem').allTextContents()).toEqual(['night', 'Act 2'])
  })

  it('drops the old comparison while it refreshes and applies only the revisions on screen', async () => {
    await run('mount', { action: 'update' })
    await dialog().getByText('Cold blue light', { exact: true }).first().waitFor()
    expect(await update().isEnabled()).toBe(true)
    // A local edit lands from another client; the refreshed comparison is still on its way
    await run('change', { revision: 5, local: 'Warm amber light', hold: true })
    await dialog().getByRole('status').getByText('Loading memory…', { exact: true }).waitFor()
    expect(await dialog().getByText('Cold blue light', { exact: true }).count()).toBe(0)
    expect(await update().isDisabled()).toBe(true)
    await run('release')
    await dialog().getByText('Warm amber light', { exact: true }).waitFor()
    await update().click()
    await expect.poll(async () => (await calls()).find(call => call.method === 'memory.updateFromSeries')?.params).toMatchObject({ entryId: 'entry', expectedRevision: 5, expectedSeriesRevision: 2 })
  })

  it('reads the comparison again when the series moved before Update, and asks for a fresh decision', async () => {
    await run('mount', { action: 'update', failUpdate: 1 })
    await dialog().getByText('Teal light at night', { exact: true }).waitFor()
    await update().click()
    await dialog().getByText('The comparison just changed and has been reloaded. Review it before updating.', { exact: true }).waitFor()
    await expect.poll(async () => (await calls()).filter(call => call.method === 'memory.seriesDiff').length).toBe(2)
    expect(await page.evaluate('window.dismissed')).toBe(false)
    await update().click()
    await expect.poll(() => page.evaluate('window.dismissed')).toBe(true)
    expect((await calls()).filter(call => call.method === 'memory.updateFromSeries')).toHaveLength(2)
  })

  it('sends a publish choice bound to its series memory and voids it when the pin changes', async () => {
    await run('mount', { action: 'publish', conflict: true })
    await page.getByRole('button', { name: 'Publish to series', exact: true }).click()
    const conflict = page.getByRole('dialog', { name: 'The series has a newer version', exact: true })
    await conflict.getByRole('button', { name: 'Adopt latest series', exact: true }).waitFor()
    // The project moves to another series: the pending choice lapses before it can be sent
    await run('change', { seriesMemoryId: null })
    await page.getByText('This entry no longer points to the same series memory, so that choice was cancelled and nothing was published. Open Publish to series again.', { exact: true }).waitFor()
    expect(await page.getByRole('button', { name: 'Adopt latest series', exact: true }).count()).toBe(0)
    expect((await calls()).filter(call => call.method === 'memory.publish' && call.params.resolve)).toEqual([])
  })

  it.each(['takeSeries', 'overwrite'])('names the series memory with the %s resolution, and a lost pin cancels the choice', async resolve => {
    await run('mount', { action: 'publish', conflict: true })
    await page.getByRole('button', { name: 'Publish to series', exact: true }).click()
    const choice = page.getByRole('button', { name: resolve === 'takeSeries' ? 'Adopt latest series' : 'Overwrite series', exact: true })
    await run('change', { lostPin: true })
    await choice.click()
    await page.getByText('This entry no longer points to the same series memory, so that choice was cancelled and nothing was published. Open Publish to series again.', { exact: true }).waitFor()
    expect((await calls()).filter(call => call.method === 'memory.publish').at(-1)?.params).toMatchObject({ entryId: 'entry', expectedRevision: 4, resolve, seriesMemoryId: 'seriesMemory_a' })
    expect(await page.evaluate('window.dismissed')).toBe(false)
  })
})
