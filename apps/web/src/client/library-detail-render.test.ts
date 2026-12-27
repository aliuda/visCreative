/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

it.skipIf(!existsSync(chromePath()))('keeps Library Detail live outside its filter, keeps drafts across exits, confirms only what was seen and stops writes when rights end', async () => {
  const bundle = await build({
    stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
      import { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import { LibraryPanel } from '@vis/library-ui'
      import { LocaleProvider } from '@vis/ui-kit'
      const listeners = new Set()
      const store = new Map(['One', 'Two', 'Three'].map((name, index) => ['a' + index, {
        assetId: 'a' + index, kind: 'image', origin: 'import', displayName: name, category: null, effectiveCategory: null, tags: ['hero'], archived: false,
        revision: 1, createdAt: index, labeledBy: 'agent', userFields: [], versionCount: 1, usage: { count: 0, nodeIds: [] }, entityIds: [],
        latest: { assetVersionId: 'v' + index, assetId: 'a' + index, version: 1, kind: 'image', url: '', mime: 'image/png' },
      }]))
      window.updates = []
      window.hold = null
      window.live = true
      window.asset = id => store.get(id)
      window.change = (id, patch) => {
        store.set(id, { ...store.get(id), ...patch, revision: store.get(id).revision + 1 })
        listeners.forEach(listener => listener({ type: 'asset.updated', seq: 1, entityType: 'asset', entityId: id, payload: {} }))
      }
      // Changes the record without telling anyone, as when an event is still on its way
      window.changeQuietly = (id, patch) => { store.set(id, { ...store.get(id), ...patch, revision: store.get(id).revision + 1 }) }
      const call = async (method, params) => {
        if (method === 'entity.list') return { items: [] }
        if (method === 'asset.list') {
          const items = params.assetId ? [store.get(params.assetId)] : [...store.values()].filter(asset => (!params.kind || asset.kind === params.kind) && (!params.tag || asset.tags.includes(params.tag)))
          return { items, facets: { categories: [], tags: [{ name: 'hero', count: 3 }] } }
        }
        if (method === 'asset.update') {
          window.updates.push(params)
          if (window.hold) await window.hold
          const { assetId, expectedRevision, confirm, ...fields } = params
          const previous = store.get(assetId)
          if (previous.revision !== expectedRevision) throw { code: 'revision_conflict', message: 'stale' }
          const own = ['displayName', 'category', 'tags'].filter(field => confirm || field in fields)
          const next = { ...previous, ...fields, revision: previous.revision + 1, ...(own.length ? { labeledBy: 'user' } : {}), userFields: [...new Set([...previous.userFields, ...own])] }
          store.set(assetId, next)
          return next
        }
      }
      function App() {
        const [labels, setLabels] = useState(true)
        const [tab, setTab] = useState('media')
        const [open, setOpen] = useState(true)
        window.setLabels = value => flushSync(() => setLabels(value))
        window.setOpen = value => flushSync(() => setOpen(value))
        const [base] = useState({ call, onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) }, draftScope: 'p', settings: false, sessions: async () => [], assetUrl: () => 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E',
          posterUrl: () => '', onClose() {}, focusNode() {}, nodeTitle() {}, versions: async () => [], showMedia() {}, openSession() {}, sendLibraryTask: async () => {}, labelsEditable: () => window.live })
        const [host, setHost] = useState({ ...base, labels })
        if (host.labels !== labels) setHost({ ...base, labels })
        return open ? <LibraryPanel host={host} tab={tab} onTabChange={setTab} /> : null
      }
      flushSync(() => createRoot(document.getElementById('root')).render(<LocaleProvider locale="en" setLocale={() => {}}><App /></LocaleProvider>))
    ` },
    bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
    page.setDefaultTimeout(8000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setContent('<div id="root" style="height:100vh;display:flex"></div>')
    await page.addStyleTag({ content: ['ui-kit/src/theme.css', 'library/ui/src/library.css'].map(file => readFileSync(join(import.meta.dirname, '../../../../packages', file), 'utf8')).join('') })
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    const w = (code: string) => page.evaluate(code) as Promise<any>
    const detail = page.getByRole('region', { name: 'Media details', exact: true })
    const name = detail.getByRole('textbox', { name: 'Name', exact: true })
    const tags = detail.getByRole('textbox', { name: 'Tags', exact: true })
    const back = detail.getByRole('button', { name: 'Back to media', exact: true })
    const confirm = detail.getByRole('button', { name: 'Looks right', exact: true })
    const open = (asset: string) => page.getByRole('button', { name: asset, exact: true }).click()

    // The open asset leaves the active tag filter, and still follows changes
    await page.getByRole('group', { name: 'Tags', exact: true }).getByRole('button', { name: 'hero', exact: true }).click()
    await open('One')
    await w(`change('a0', { tags: ['dusk'], displayName: 'Renamed' })`)
    await expect.poll(() => tags.inputValue()).toBe('dusk')
    await expect.poll(() => page.getByRole('listitem').count()).toBe(2)
    await w(`change('a0', { displayName: 'Renamed twice' })`)
    await expect.poll(() => name.inputValue()).toBe('Renamed twice')
    await w(`change('a0', { tags: ['hero'] })`)
    await expect.poll(() => page.getByRole('listitem').count()).toBe(3)

    // A draft with a pending decision survives Back, and closing the whole Library
    await tags.fill('hero, mine')
    await name.fill('Draft')
    await w(`change('a0', { displayName: 'Theirs' })`)
    const notice = detail.getByText('The name is now “Theirs”', { exact: true })
    await notice.waitFor()
    await back.click()
    await open('Theirs')
    await notice.waitFor()
    await w('setOpen(false)')
    await w('setOpen(true)')
    await open('Theirs')
    await notice.waitFor()
    expect([await name.inputValue(), await tags.inputValue()]).toEqual(['Draft', 'hero, mine'])
    // Composing keeps the drawer open; a plain Escape closes it
    await name.evaluate(element => { const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); Object.defineProperty(event, 'keyCode', { value: 229 }); element.dispatchEvent(event) })
    expect(await detail.count()).toBe(1)
    await detail.getByRole('button', { name: 'Discard mine, load latest', exact: true }).click()
    expect([await name.inputValue(), await tags.inputValue()]).toEqual(['Theirs', 'hero, mine'])
    await detail.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect.poll(() => w('updates')).toEqual([{ assetId: 'a0', expectedRevision: 5, tags: ['hero', 'mine'] }])
    await back.click()

    // Confirming labels that changed in the meantime shows them and asks again
    await open('Two')
    await w(`changeQuietly('a1', { tags: ['Hero'] })`)
    await confirm.click()
    await detail.getByText('The labels just changed.', { exact: false }).waitFor()
    expect(await tags.inputValue()).toBe('Hero')
    expect(await w(`asset('a1').userFields`)).toEqual([])
    await confirm.click()
    await expect.poll(() => confirm.count()).toBe(0)
    expect(await w(`asset('a1').userFields`)).toEqual(['displayName', 'category', 'tags'])
    await back.click()

    // Rights end while the first of three bulk items is on its way: that one lands, the others are never sent
    for (const asset of ['Theirs', 'Two', 'Three']) await page.getByRole('checkbox', { name: `Select ${asset}`, exact: true }).check({ force: true })
    await page.getByRole('button', { name: 'Edit selection', exact: true }).click()
    const bulk = page.getByRole('dialog', { name: 'Edit selected media', exact: true })
    await bulk.getByRole('checkbox', { name: 'Apply category', exact: true }).check()
    await bulk.getByRole('textbox', { name: 'Category', exact: true }).fill('Bulk')
    const sent = await w('updates.length')
    await w('window.hold = new Promise(resolve => { window.release = resolve }); undefined')
    await bulk.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect.poll(() => w('updates.length')).toBe(sent + 1)
    await w('live = false; setLabels(false)')
    expect(await bulk.count()).toBe(0)
    // Restored at once: the stopped run must not come back to life
    await w('live = true; setLabels(true); hold = null; release()')
    await page.waitForTimeout(150)
    expect(await w('updates.length')).toBe(sent + 1)
    expect(await bulk.count()).toBe(0)
    expect(errors).toEqual([])
  } finally { await browser.close() }
}, 60_000)
