/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

/**
 * The editors over one connection whose person and role change underneath them, wired like the cloud workspace: the host
 * object is remade for every render of the view, and rights are read from the connection. Every request records whose
 * connection it went out on.
 */
const source = `
  import { useMemo, useSyncExternalStore, useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import { flushSync } from 'react-dom'
  import { LibraryPanel, PreviewAssetMetadata } from '@vis/library-ui'
  import { LocaleProvider } from '@vis/ui-kit'
  import { DESKTOP_HOST } from './cloud-capabilities'
  import { cloudDraftScope } from './cloud-drafts'
  import { cloudLabelAccess } from './cloud-label-access'
  const roles = { editor: { role: 'editor', write: true, exportReady: true, assetUpload: true }, viewer: { role: 'viewer', write: false, exportReady: false, assetUpload: false } }
  const events = new Set(), watchers = new Set()
  let view = { ready: true, space: { spaceId: 'p' }, userId: 'alice', cloudCapabilities: roles.editor }
  const conn = { getView: () => view, subscribe(listener) { watchers.add(listener); return () => watchers.delete(listener) } }
  const change = patch => { view = { ...view, ...patch }; watchers.forEach(listener => listener()) }
  // Without flushing: several changes can pass before anything renders
  window.role = name => change({ cloudCapabilities: roles[name] })
  window.person = userId => change({ userId })
  const assets = new Map(['a', 'b'].map(id => [id, { assetId: id, kind: 'image', origin: 'import', displayName: 'Saved ' + id, category: null, effectiveCategory: null, tags: [], archived: false, revision: 1, createdAt: 1,
    labeledBy: null, userFields: [], versionCount: 1, usage: { count: 1, nodeIds: [] }, entityIds: [], latest: { assetVersionId: 'v' + id, assetId: id, version: 1, kind: 'image', mime: 'image/png', url: '' } }]))
  window.record = id => assets.get(id)
  window.write = (id, patch, tell = true) => {
    assets.set(id, { ...assets.get(id), ...patch, revision: assets.get(id).revision + 1 })
    if (tell) events.forEach(listener => listener({ type: 'asset.updated', seq: 1, entityType: 'asset', entityId: id, payload: {} }))
  }
  window.calls = []
  window.updates = () => window.calls.filter(call => call.method === 'asset.update')
  // hold('list') keeps the next such answers until release('list'); fail('facets') refuses the next one
  const held = {}, failing = new Set()
  window.hold = kind => { held[kind] = [] }
  window.waiting = kind => held[kind]?.length ?? 0
  window.release = kind => { const waiting = held[kind]; delete held[kind]; waiting.forEach(done => done()) }
  window.fail = kind => failing.add(kind)
  async function call(method, params) {
    const kind = method === 'asset.list' ? params.assetId ? 'list' : params.limit === 1 ? 'facets' : 'page' : method
    window.calls.push({ by: view.userId, method, kind, params })
    const answer = () => {
      if (method === 'asset.get') return { assetId: params.assetVersionId[1], assetVersionId: params.assetVersionId, version: 1, kind: 'image', mime: 'image/png', url: '' }
      if (kind === 'list') return { items: [{ ...assets.get(params.assetId) }] }
      if (method === 'asset.list') return { items: params.kind && params.kind !== 'image' ? [] : [...assets.values()], facets: { categories: [], tags: [{ name: 'artist', count: 1 }] } }
      const { assetId, expectedRevision, confirm, ...fields } = params
      const previous = assets.get(assetId)
      if (previous.revision !== expectedRevision) throw { code: 'revision_conflict', message: 'stale' }
      const next = { ...previous, ...fields, revision: previous.revision + 1, userFields: [...new Set([...previous.userFields, ...Object.keys(fields)])] }
      assets.set(assetId, next)
      return next
    }
    if (failing.delete(kind)) throw { code: 'unavailable', message: 'offline' }
    // Reads answer with what was true when they were asked
    const early = kind === 'asset.update' ? null : answer()
    if (held[kind]) await new Promise(done => held[kind].push(done))
    return early ?? answer()
  }
  const access = cloudLabelAccess(conn, DESKTOP_HOST)
  access.watch()
  function App() {
    const now = useSyncExternalStore(conn.subscribe, conn.getView)
    const [shown, setShown] = useState(window.surface)
    const [version, setVersion] = useState('va')
    window.show = value => flushSync(() => setShown(value))
    window.version = value => flushSync(() => setVersion(value))
    const host = useMemo(() => {
      const draftScope = cloudDraftScope('p', now.userId)
      return { call, draftScope, labels: now.cloudCapabilities === roles.editor, labelsEditable: () => access.editable(draftScope), labelsGeneration: access.generation, settings: false,
        onEvent(listener) { events.add(listener); return () => events.delete(listener) }, sessions: async () => [], versions: async () => [], assetUrl: () => 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E',
        posterUrl: () => '', onClose() {}, focusNode() {}, nodeTitle() {}, showMedia() {}, openSession() {}, sendLibraryTask: async () => {} }
    }, [now])
    return shown === 'preview' ? <PreviewAssetMetadata host={host} assetVersionId={version} kind="image" /> : shown === 'library' ? <LibraryPanel host={host} tab="media" onTabChange={() => {}} /> : null
  }
  createRoot(document.body.appendChild(document.createElement('div'))).render(<LocaleProvider locale="en" setLocale={() => {}}><App /></LocaleProvider>)
`

let browser: Browser
let script: string
describe.skipIf(!existsSync(chromePath()))('label editors while the person or their rights change', () => {
  beforeAll(async () => {
    const bundle = await build({ stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: source }, bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' } })
    script = bundle.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 60_000)
  afterAll(async () => { await browser?.close() })

  async function open(surface: 'preview' | 'library') {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } })
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    // The harness reads window.surface while it loads
    await page.evaluate(`window.surface = ${JSON.stringify(surface)}`)
    await page.addScriptTag({ content: script })
    const w = <T = any>(code: string) => page.evaluate(code) as Promise<T>
    const field = (name: string) => page.getByRole('textbox', { name, exact: true })
    return { page, w, name: field('Name'), category: field('Category'), tags: field('Tags'), save: page.getByRole('button', { name: 'Save changes', exact: true }), done: async () => { expect(errors).toEqual([]); await page.close() } }
  }
  const settle = (page: Page) => page.waitForTimeout(250)

  it('gives a new person an empty editor for the same version, before the lookup, after typing and during a retry', async () => {
    // Typed, then handed over
    const typed = await open('preview')
    await expect.poll(() => typed.name.inputValue()).toBe('Saved a')
    await typed.name.fill('private')
    await typed.w(`person('bob')`)
    await expect.poll(() => typed.name.inputValue()).toBe('Saved a')
    expect(await typed.page.locator('[data-unsaved-draft]').count()).toBe(0)
    await typed.name.press('Enter')
    await settle(typed.page)
    expect(await typed.w('updates()')).toEqual([])
    // The first person's draft is still theirs
    await typed.w(`person('alice')`)
    await expect.poll(() => typed.name.inputValue()).toBe('private')
    await typed.done()

    // Handed over while the version is still being looked up: the answer is not used for the new person's draft
    const loading = await open('preview')
    await expect.poll(() => loading.name.inputValue()).toBe('Saved a')
    await loading.w(`hold('asset.get'); version('vb')`)
    await expect.poll(() => loading.w(`waiting('asset.get')`)).toBe(1)
    await loading.w(`person('bob')`)
    await expect.poll(() => loading.w(`waiting('asset.get')`)).toBe(2)
    expect(await loading.name.inputValue()).toBe('')
    await loading.w(`release('asset.get')`)
    await expect.poll(() => loading.name.inputValue()).toBe('Saved b')
    await loading.name.fill('from bob')
    await loading.name.press('Enter')
    await expect.poll(() => loading.w('updates().map(call => [call.by, call.params.displayName])')).toEqual([['bob', 'from bob']])
    await loading.done()

    // Handed over between a revision conflict and its retry, also when the first person is back before the read ends
    for (const back of [false, true]) {
      const retry = await open('preview')
      await expect.poll(() => retry.name.inputValue()).toBe('Saved a')
      await retry.w(`write('a', { category: 'theirs' }, false); hold('list')`)
      await retry.name.fill('private')
      await retry.name.press('Enter')
      await expect.poll(() => retry.w(`waiting('list')`)).toBe(1)
      await retry.w(`person('bob')`)
      if (back) await retry.w(`person('alice')`)
      else await expect.poll(() => retry.name.inputValue()).not.toBe('private')
      await retry.w(`release('list')`)
      await settle(retry.page)
      expect(await retry.w('updates().map(call => call.by)'), `back: ${back}`).toEqual(['alice'])
      expect(await retry.name.inputValue()).toBe(back ? 'private' : 'Saved a')
      await retry.done()
    }
  }, 60_000)

  it('hands over the Library without the open asset, its draft or a running bulk edit', async () => {
    const { page, w, name, done } = await open('library')
    await page.getByRole('button', { name: 'Saved a', exact: true }).click()
    await name.fill('private')
    await w(`write('a', { category: 'theirs' }, false); hold('list')`)
    await name.press('Enter')
    await expect.poll(() => w(`waiting('list')`)).toBeGreaterThan(0)
    await w(`person('bob')`)
    await expect.poll(() => page.getByRole('region', { name: 'Media details', exact: true }).count()).toBe(0)
    await w(`release('list')`)
    await page.getByRole('button', { name: 'Saved a', exact: true }).click()
    await expect.poll(() => name.inputValue()).toBe('Saved a')
    await settle(page)
    expect(await w('updates().map(call => call.by)')).toEqual(['alice'])
    await page.getByRole('button', { name: 'Back to media', exact: true }).click()

    for (const id of ['a', 'b']) await page.getByRole('checkbox', { name: `Select Saved ${id}`, exact: true }).check({ force: true })
    await page.getByRole('button', { name: 'Edit selection', exact: true }).click()
    await page.getByRole('checkbox', { name: 'Apply category', exact: true }).check()
    await page.getByRole('dialog').getByRole('textbox', { name: 'Category', exact: true }).fill('Bulk')
    await w(`calls.length = 0; hold('asset.update')`)
    await page.getByRole('dialog').getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect.poll(() => w(`waiting('asset.update')`)).toBe(1)
    await w(`person('carol')`)
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0)
    expect(await page.getByText('selected', { exact: false }).count()).toBe(0)
    await w(`release('asset.update')`)
    await settle(page)
    expect(await w('updates().map(call => call.by)')).toEqual(['bob'])
    await done()
  }, 60_000)

  it('leaves bulk edit usable when rights are lost and restored in one turn', async () => {
    const { page, w, done } = await open('library')
    // By key: the grid is still measuring itself, and a click could land beside the box
    for (const id of ['a', 'b']) await page.getByRole('checkbox', { name: `Select Saved ${id}`, exact: true }).press('Space')
    await page.getByText('2 selected', { exact: true }).waitFor()
    const dialog = page.getByRole('dialog')
    const start = async (category: string) => {
      await page.getByRole('button', { name: 'Edit selection', exact: true }).click()
      await dialog.getByRole('checkbox', { name: 'Apply category', exact: true }).check()
      await dialog.getByRole('textbox', { name: 'Category', exact: true }).fill(category)
    }
    await start('Bulk')
    await w(`hold('asset.update')`)
    await dialog.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect.poll(() => w(`waiting('asset.update')`)).toBe(1)
    // No render sees the viewer, so nothing but the run itself can end the dialog
    await w(`role('viewer'); role('editor')`)
    expect(await dialog.count()).toBe(1)
    await w(`release('asset.update')`)
    await expect.poll(() => dialog.count()).toBe(0)
    await settle(page)
    expect(await w('updates().length')).toBe(1)
    // The selection is still there; a new run starts empty, under the rights of now
    await page.getByRole('button', { name: 'Edit selection', exact: true }).click()
    expect(await dialog.getByRole('textbox', { name: 'Category', exact: true }).inputValue()).toBe('')
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect.poll(() => dialog.count()).toBe(0)
    await done()
  }, 30_000)

  it('is clean again when a lost save was typed back and the newer record already agrees', async () => {
    const { page, w, name, save, done } = await open('preview')
    await expect.poll(() => name.inputValue()).toBe('Saved a')
    await name.fill('X')
    // X arrived at revision 2, its reply was lost, and somebody restored the name at 3
    await w(`write('a', { userFields: ['displayName'], displayName: 'X' }, false); write('a', { displayName: 'Saved a' }, false); hold('list'); fail('asset.update')`)
    await name.press('Enter')
    await expect.poll(() => w(`waiting('list')`)).toBe(1)
    await name.fill('Saved a')
    expect(await page.locator('[data-unsaved-draft]').count()).toBe(1)
    await w(`release('list')`)
    await expect.poll(() => page.locator('[data-unsaved-draft]').count()).toBe(0)
    expect(await name.inputValue()).toBe('Saved a')
    expect(await save.isDisabled()).toBe(true)
    expect(await page.getByRole('alert').count()).toBe(0)
    await name.press('Enter')
    await settle(page)
    expect(await w('updates().map(call => call.params.displayName)')).toEqual(['X'])
    await done()
  }, 30_000)

  it('does not send an old name when the author types while Save checks on the last one', async () => {
    for (const latest of ['Saved a', 'B']) {
      const { page, w, name, save, done } = await open('preview')
      await expect.poll(() => name.inputValue()).toBe('Saved a')
      await name.fill('X')
      await w(`fail('asset.update'); fail('list')`)
      await name.press('Enter')
      await page.getByRole('alert').waitFor()
      await w(`write('a', { userFields: ['displayName'], displayName: 'X' }, false); write('a', { displayName: '${latest}' }, false); hold('list')`)
      await save.click()
      await expect.poll(() => w(`waiting('list')`)).toBe(1)
      await name.fill(latest)
      await w(`release('list')`)
      await expect.poll(() => page.locator('[data-unsaved-draft]').count()).toBe(0)
      await settle(page)
      expect(await name.inputValue()).toBe(latest)
      expect(await w(`record('a').displayName`)).toBe(latest)
      expect(await w('updates().map(call => call.params.displayName)')).toEqual(['X'])
      await done()
    }
  }, 30_000)

  it('asks when somebody renames while the author’s value is being claimed', async () => {
    const { page, w, name, save, done } = await open('preview')
    await expect.poll(() => name.inputValue()).toBe('Saved a')
    await name.fill('X')
    await w(`write('a', { userFields: [], displayName: 'Saved a' }, false); hold('list'); fail('asset.update')`)
    await name.press('Enter')
    await expect.poll(() => w(`waiting('list')`)).toBe(1)
    await name.fill('Saved a')
    await w(`release('list')`)
    await expect.poll(() => save.isEnabled()).toBe(true)
    await w(`hold('asset.update')`)
    await save.click()
    await expect.poll(() => w(`waiting('asset.update')`)).toBe(1)
    await w(`write('a', { displayName: 'B', userFields: ['displayName'] }, false); release('asset.update')`)
    const notice = page.getByText('The name is now “B”', { exact: true })
    await notice.waitFor()
    await name.focus()
    await name.blur()
    await w(`show(null)`)
    await w(`show('preview')`)
    await notice.waitFor()
    expect(await name.inputValue()).toBe('Saved a')
    expect(await w(`record('a').displayName`)).toBe('B')
    await done()
  }, 30_000)

  it('sends one request in all when rights are lost and restored during a retry nobody is looking at', async () => {
    for (const away of ['closed', 'another asset'] as const) {
      const { page, w, name, tags, done } = await open('preview')
      await expect.poll(() => name.inputValue()).toBe('Saved a')
      await w(`write('a', { tags: ['foreign'] }, false); hold('list')`)
      await tags.fill('mine')
      await tags.press('Enter')
      await expect.poll(() => w(`waiting('list')`)).toBe(1)
      if (away === 'closed') await w(`show(null)`)
      else await w(`version('vb')`)
      // Both changes reach the connection before anything renders
      await w(`role('viewer'); role('editor')`)
      await w(`release('list')`)
      await settle(page)
      expect(await w('updates().length'), away).toBe(1)
      expect(await w(`record('a').tags`)).toEqual(['foreign'])
      // The draft is still there, and saving it now merges as usual
      if (away === 'closed') await w(`show('preview')`)
      else await w(`version('va')`)
      await expect.poll(() => tags.inputValue()).toBe('mine')
      // Coming back by version switch leaves the fields locked until the author clicks one
      await tags.click()
      await tags.press('Enter')
      await expect.poll(() => w(`record('a').tags`)).toEqual(['mine', 'foreign'])
      await done()
    }
  }, 60_000)

  it('does not lose a refresh to a role change, whether it was waiting or being read', async () => {
    for (const to of ['viewer', 'editor'] as const) {
      for (const phase of ['timer', 'reading', 'failed'] as const) {
        const { page, w, name, done } = await open('preview')
        await expect.poll(() => name.inputValue()).toBe('Saved a')
        if (to === 'editor') { await w(`role('viewer')`); await expect.poll(() => name.getAttribute('readonly')).not.toBeNull() }
        const before = await w(`calls.filter(call => call.kind === 'list').length`)
        if (phase === 'reading') await w(`hold('list')`)
        if (phase === 'failed') await w(`fail('list')`)
        await w(`write('a', { displayName: 'Latest' })`)
        if (phase === 'reading') await expect.poll(() => w(`waiting('list')`)).toBe(1)
        if (phase === 'failed') await expect.poll(() => w(`calls.filter(call => call.kind === 'list').length`)).toBe(before + 1)
        await w(`role('${to}')`)
        if (phase === 'reading') { await settle(page); expect(await w(`waiting('list')`)).toBe(1); await w(`release('list')`) }
        await expect.poll(() => name.inputValue(), { message: `${to} ${phase}` }).toBe('Latest')
        await settle(page)
        // One read, or the failed one and its replacement
        expect(await w(`calls.filter(call => call.kind === 'list').length`), `${to} ${phase}`).toBe(before + (phase === 'failed' ? 2 : 1))
        await done()
      }
    }
    // Events during a read cause exactly one more, across a role change too
    const { page, w, name, done } = await open('preview')
    await expect.poll(() => name.inputValue()).toBe('Saved a')
    const before = await w(`calls.filter(call => call.kind === 'list').length`)
    await w(`hold('list'); write('a', { displayName: 'One' })`)
    await expect.poll(() => w(`waiting('list')`)).toBe(1)
    await w(`write('a', { displayName: 'Two' }); role('viewer'); write('a', { displayName: 'Three' })`)
    await settle(page)
    expect(await w(`waiting('list')`)).toBe(1)
    await w(`release('list')`)
    await expect.poll(() => name.inputValue()).toBe('Three')
    await settle(page)
    expect(await w(`calls.filter(call => call.kind === 'list').length`)).toBe(before + 2)
    await done()
  }, 90_000)

  it('ignores suggestions that arrive for a viewer and asks again after a failed read', async () => {
    const { page, w, name, tags, done } = await open('preview')
    await expect.poll(() => name.inputValue()).toBe('Saved a')
    const chip = page.getByRole('button', { name: 'Add tag “artist”', exact: true })
    await w(`fail('facets')`)
    await tags.focus()
    await expect.poll(() => w(`calls.filter(call => call.kind === 'facets').length`)).toBe(1)
    await settle(page)
    expect(await chip.count()).toBe(0)
    await name.focus()
    await tags.focus()
    await chip.waitFor()
    await w(`write('b', {}); hold('facets')`)
    await name.focus()
    await tags.focus()
    await expect.poll(() => w(`waiting('facets')`)).toBe(1)
    await w(`role('viewer')`)
    await expect.poll(() => page.getByRole('button').count()).toBe(0)
    await w(`release('facets')`)
    await settle(page)
    expect(await page.getByRole('button').count()).toBe(0)
    await done()
  }, 30_000)

  it('does not carry a composition or a mouse press from one asset into the next', async () => {
    const { page, w, name, save, done } = await open('preview')
    await expect.poll(() => name.inputValue()).toBe('Saved a')
    await name.focus()
    await name.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
    await w(`version('vb')`)
    await expect.poll(() => name.inputValue()).toBe('Saved b')
    await name.evaluate(element => {
      element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '晨' }))
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(element, 'Saved b晨')
      element.dispatchEvent(new InputEvent('input', { bubbles: true }))
      ;(element as HTMLInputElement).form!.requestSubmit()
    })
    await settle(page)
    expect(await name.inputValue()).toBe('Saved b')
    expect(await w('updates()')).toEqual([])

    // Both assets have something to save, so only the press itself can tell them apart
    await page.keyboard.press('Tab')
    await name.click()
    await name.fill('Draft b')
    await w(`version('va')`)
    await expect.poll(() => name.inputValue()).toBe('Saved a')
    await name.click()
    await name.fill('Draft a')
    await expect.poll(() => save.isEnabled()).toBe(true)
    const box = (await save.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await save.evaluate(button => { (window as any).pressed = button })
    await page.mouse.down()
    await w(`version('vb')`)
    await expect.poll(() => name.inputValue()).toBe('Draft b')
    // A new button, not only a locked one: not every browser moves the focus to a pressed button, which the lock goes by
    expect(await w('pressed.isConnected')).toBe(false)
    await page.mouse.up()
    await settle(page)
    expect(await w('updates()')).toEqual([])
    await done()
  }, 30_000)
})
