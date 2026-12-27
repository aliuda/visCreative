/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

/** The preview with its Details in a real browser, over a host whose replies the test can hold, fail or outdate */
async function mount(locale = 'en', before: Record<string, unknown> = {}) {
  const bundle = await build({
    stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
      import { useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import { Lightbox } from '@vis/canvas-ui'
      import { PreviewAssetMetadata, clearTagDraftScope } from '@vis/library-ui'
      import { LocaleProvider } from '@vis/ui-kit'

      const listeners = new Set()
      const resolvers = new Map()
      const store = new Map([
        ['a1', { assetId: 'a1', kind: 'image', origin: 'import', displayName: 'One', category: null, effectiveCategory: null, tags: ['first'], archived: false, revision: 2, createdAt: 1, labeledBy: 'user', userFields: ['tags'], latest: { assetVersionId: 'v1', assetId: 'a1', version: 1, kind: 'image', mime: 'image/png', url: '' }, versionCount: 2, usage: { count: 1, nodeIds: ['n1'] }, entityIds: [] }],
        ['a2', { assetId: 'a2', kind: 'image', origin: 'import', displayName: 'Two', category: null, effectiveCategory: null, tags: ['second'], archived: false, revision: 1, createdAt: 2, labeledBy: 'user', userFields: ['tags'], latest: { assetVersionId: 'v2', assetId: 'a2', version: 1, kind: 'image', mime: 'image/png', url: '' }, versionCount: 1, usage: { count: 1, nodeIds: ['n2'] }, entityIds: [] }],
      ])
      const versionToAsset = new Map([
        ['v1', 'a1'],
        ['v1_b', 'a1'],
        ['v2', 'a2'],
        ['v_missing', 'a_missing'],
        ['v_fail', 'a2'],
      ])
      window.updates = []
      window.listCalls = 0
      window.closeCount = 0
      window.delayVersion = null
      window.delayListAssetId = null
      window.facetCalls = 0
      window.facets = []
      window.delayFacets = false
      Object.assign(window, window.before)
      window.delayUpdate = false
      window.failNextUpdate = false
      window.failVersion = null
      window.resolveDelayed = key => { resolvers.get(key)?.(); resolvers.delete(key) }
      window.setAsset = (id, patch) => { store.set(id, { ...store.get(id), ...patch }) }
      window.emit = (type, entityId) => listeners.forEach(listener => listener({ type, seq: 1, entityType: 'asset', entityId, payload: {} }))
      window.clearDraftScope = scope => clearTagDraftScope(scope)

      const imgUrl = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="80" height="60"%3E%3Crect width="80" height="60" fill="%23445566"/%3E%3C/svg%3E'

      function Harness() {
        const [nodeId, setNodeId] = useState('n1')
        const [v1Id, setV1Id] = useState('v1')
        const [open, setOpen] = useState(true)
        const [labels, setLabels] = useState(true)
        window.setLabels = value => flushSync(() => setLabels(value))
        window.selectNode = id => flushSync(() => setNodeId(id))
        window.setV1Version = id => flushSync(() => setV1Id(id))
        window.setOpen = value => flushSync(() => setOpen(value))
        const nodes = [
          { nodeId: 'n1', kind: 'image', x: 0, y: 0, w: 120, h: 120, z: 0, layoutRevision: 1, slots: [{ slotId: 's1', slotKey: 'main', contentType: 'image', revision: 1, content: { type: 'asset', assetVersionId: v1Id, mime: 'image/png' } }] },
          { nodeId: 'n2', kind: 'image', x: 200, y: 0, w: 120, h: 120, z: 0, layoutRevision: 1, slots: [{ slotId: 's2', slotKey: 'main', contentType: 'image', revision: 1, content: { type: 'asset', assetVersionId: 'v2', mime: 'image/png' } }] },
        ]
        const host = {
          draftScope: 'test-space',
          labels,
          onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
          async call(method, params) {
            if (method === 'asset.get') {
              if (params.assetVersionId === window.delayVersion) {
                await new Promise(resolve => resolvers.set(params.assetVersionId, resolve))
              }
              if (params.assetVersionId === window.failVersion) {
                throw { code: 'unavailable', message: 'Version lookup failed' }
              }
              const assetId = versionToAsset.get(params.assetVersionId) ?? 'a1'
              return { assetId, assetVersionId: params.assetVersionId, version: 1, kind: 'image', mime: 'image/png', url: '' }
            }
            if (method === 'asset.list') {
              if (!params.assetId) {
                window.facetCalls++
                const tags = window.facets
                if (window.delayFacets) await new Promise(resolve => resolvers.set('facets', resolve))
                return { items: [], facets: { categories: [], tags } }
              }
              window.listCalls++
              // Capture the snapshot BEFORE delaying so releasing it delivers the genuinely stale revision.
              const captured = store.get(params.assetId) ? { ...store.get(params.assetId) } : null
              if (params.assetId === window.delayListAssetId) {
                window.delayListAssetId = null
                await new Promise(resolve => resolvers.set('list:' + params.assetId, resolve))
              }
              return { items: captured ? [captured] : [] }
            }
            if (method === 'asset.update') {
              if (window.delayUpdate) {
                await new Promise(resolve => resolvers.set('update', resolve))
              }
              if (window.failNextUpdate) {
                window.failNextUpdate = false
                throw { code: 'unavailable', message: 'Temporary save failure' }
              }
              window.updates.push(params)
              const prev = store.get(params.assetId)
              if (params.expectedRevision !== prev.revision) throw { code: 'revision_conflict', message: 'Asset revision has changed' }
              const { assetId, expectedRevision, ...fields } = params
              const next = { ...prev, ...fields, userFields: [...new Set([...prev.userFields, ...Object.keys(fields)])], revision: prev.revision + 1 }
              store.set(params.assetId, next)
              return next
            }
          },
        }
        const active = nodes.find(node => node.nodeId === nodeId)
        const assetVersionId = active.slots[0].content.assetVersionId
        return open ? <Lightbox
          nodes={nodes} nodeId={nodeId} assetUrl={() => imgUrl}
          onSelect={setNodeId} onClose={() => { window.closeCount++; setOpen(false) }}
          detailsExtra={<PreviewAssetMetadata host={host} assetVersionId={assetVersionId} kind="image" />}
        /> : null
      }

      const root = createRoot(document.getElementById('root'))
      flushSync(() => root.render(<LocaleProvider locale=${JSON.stringify(locale)} setLocale={() => {}}><Harness /></LocaleProvider>))
    ` },
    bundle: true, write: false, format: 'iife', jsx: 'automatic',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
  })

  const browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  // The caller can close it only once it has it
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setContent('<div id="root" style="height:100vh"></div>')
    await page.evaluate(value => { (window as any).before = value }, before)
    {
      const rootDir = join(import.meta.dirname, '../../../../')
      await page.addStyleTag({
        content: [
          readFileSync(join(rootDir, 'packages/ui-kit/src/theme.css'), 'utf8'),
          readFileSync(join(rootDir, 'packages/canvas/ui/src/lightbox.css'), 'utf8'),
          readFileSync(join(rootDir, 'packages/library/ui/src/library.css'), 'utf8'),
        ].join('\n'),
      })
      await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    }
    return { browser, page, errors }
  } catch (error) {
    await browser.close()
    throw error
  }
}

it.skipIf(!existsSync(chromePath()))('styles preview tags outside .library-panel, preserves drafts across switches/versions, guards cross-asset switches and Lightbox keys', async () => {
  // Details is open from the start, so the held read must be armed before the preview mounts
  const { browser, page, errors } = await mount('en', { delayListAssetId: 'a1' })
  try {
    const dialog = page.getByRole('dialog', { name: 'Media preview', exact: true })
    const detailsToggle = dialog.getByRole('button', { name: 'Details', exact: true })
    const saveButton = dialog.getByRole('button', { name: 'Save changes', exact: true })

    // Event arriving while initial asset.list is in flight triggers a follow-up refresh after the stale snapshot arrives.
    const tagsInput = dialog.getByRole('textbox', { name: 'Tags', exact: true })
    await expect.poll(() => page.evaluate(() => (window as any).listCalls)).toBe(1)
    await page.evaluate(() => {
      (window as any).setAsset('a1', { tags: ['updated-during-load'], revision: 3 })
      ;(window as any).emit('asset.updated', 'a1')
      ;(window as any).resolveDelayed('list:a1')
    })
    await expect.poll(() => tagsInput.inputValue(), { timeout: 10_000 }).toBe('updated-during-load')
    expect(await page.evaluate(() => (window as any).listCalls)).toBeGreaterThanOrEqual(2)

    // Lightbox portals to document.body outside .library-panel; verify .library-preview-tags styles apply.
    const styled = await tagsInput.evaluate(el => {
      const style = getComputedStyle(el)
      return {
        insideLibraryPanel: Boolean(el.closest('.library-panel')),
        insideDetails: Boolean(el.closest('.vis-preview-details')),
        borderRadius: style.borderRadius,
        paddingLeft: style.paddingLeft,
        width: el.getBoundingClientRect().width,
      }
    })
    expect(styled.insideLibraryPanel).toBe(false)
    expect(styled.insideDetails).toBe(true)
    expect(styled.borderRadius).toBe('6px')
    expect(styled.paddingLeft).toBe('10px')
    expect(styled.width).toBeGreaterThan(200)

    // Keyboard safety inside Tags input: Space, ArrowLeft/Right, 0, 1, +, - type normally.
    const zoomBefore = await dialog.locator('output').textContent()
    await tagsInput.focus()
    await tagsInput.fill('first')
    await page.keyboard.press('End')
    await page.keyboard.type(', a 01+-')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowRight')
    expect(await tagsInput.inputValue()).toBe('first, a 01+-')
    expect(await dialog.locator('.vis-preview-count').textContent()).toBe('1 / 2')
    expect(await dialog.locator('output').textContent()).toBe(zoomBefore)

    // Escape during IME composition (isComposing: true or keyCode: 229) must neither blur nor close Lightbox.
    await tagsInput.evaluate(el => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
      const e229 = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      Object.defineProperty(e229, 'keyCode', { value: 229 })
      el.dispatchEvent(e229)
    })
    expect(await dialog.count()).toBe(1)
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Tags')

    // Version hover/arrival on the SAME assetId keeps focus, enabled state, and dirty draft intact.
    await page.evaluate(() => {
      (window as any).setAsset('a1', { tags: ['external'], revision: 4 })
      ;(window as any).setV1Version('v1_b')
    })
    await page.waitForTimeout(100)
    expect(await tagsInput.inputValue()).toBe('first, a 01+-')
    expect(await tagsInput.isEnabled()).toBe(true)
    expect(await tagsInput.getAttribute('readonly')).toBeNull()
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Tags')

    // Cross-asset version switch while resolving blocks Save and Enter (cannot submit asset A while version B is loading).
    await page.evaluate(() => {
      (window as any).delayVersion = 'v2'
      ;(window as any).setV1Version('v2')
    })
    await expect.poll(() => saveButton.isDisabled()).toBe(true)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(80)
    expect(await page.evaluate(() => (window as any).updates.length)).toBe(0)

    // When the cross-asset version (a2) resolves while Tags input still has focus, focus stays on the input
    // (no keys leak to Lightbox shortcuts!) but it locks readOnly so continued typing and Enter cannot edit or save a2.
    await page.evaluate(() => {
      (window as any).delayVersion = null
      ;(window as any).resolveDelayed('v2')
    })
    await expect.poll(() => tagsInput.inputValue()).toBe('second')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Tags')
    expect(await tagsInput.getAttribute('readonly')).not.toBeNull()
    expect(await saveButton.isDisabled()).toBe(true)
    await page.keyboard.type(' leaked')
    await page.keyboard.press('Enter')
    expect(await tagsInput.inputValue()).toBe('second')
    expect(await dialog.count()).toBe(1)
    expect(await page.evaluate(() => (window as any).updates.length)).toBe(0)

    // Clicking the locked input (pointerdown) unlocks it for intentional editing of a2.
    await tagsInput.click()
    await expect.poll(() => tagsInput.getAttribute('readonly')).toBeNull()

    // Returning to v1 (a1) restores a1's unsaved draft.
    await page.evaluate(() => { (window as any).setV1Version('v1') })
    await expect.poll(() => tagsInput.inputValue()).toBe('first, a 01+-')

    // Cross-asset resolve failure shows loadError + Retry instead of asset A's editable field, and clears on return or retry.
    await page.evaluate(() => {
      (window as any).failVersion = 'v_fail'
      ;(window as any).setV1Version('v_fail')
    })
    await dialog.locator('.library-preview-tags [role="alert"]').waitFor()
    const retryButton = dialog.getByRole('button', { name: 'Retry', exact: true })
    await retryButton.waitFor()
    expect(await tagsInput.count()).toBe(0)
    // Fixing the failure and clicking Retry recovers cleanly.
    await page.evaluate(() => { (window as any).failVersion = null })
    await retryButton.click()
    await expect.poll(() => tagsInput.inputValue()).toBe('second')
    expect(await dialog.locator('.library-preview-tags [role="alert"]').count()).toBe(0)
    // Return to v1 (a1).
    await page.evaluate(() => { (window as any).setV1Version('v1') })
    await expect.poll(() => tagsInput.inputValue()).toBe('first, a 01+-')

    // Backdrop click does NOT close Lightbox while a tag draft is dirty.
    await dialog.locator('.vis-preview-stage').click({ position: { x: 20, y: 20 } })
    expect(await dialog.count()).toBe(1)
    expect(await page.evaluate(() => (window as any).closeCount)).toBe(0)

    // Toggling Details off/on preserves the dirty draft.
    await detailsToggle.click()
    await detailsToggle.click()
    await expect.poll(() => tagsInput.inputValue()).toBe('first, a 01+-')

    // Switching to another node and back preserves the dirty draft.
    await page.evaluate(() => { (window as any).selectNode('n2') })
    await expect.poll(() => tagsInput.inputValue()).toBe('second')
    await page.evaluate(() => { (window as any).selectNode('n1') })
    await expect.poll(() => tagsInput.inputValue()).toBe('first, a 01+-')

    // Closing and reopening Lightbox restores the dirty draft.
    await page.evaluate(() => { (window as any).setOpen(false) })
    await page.evaluate(() => { (window as any).setOpen(true) })
    await expect.poll(() => tagsInput.inputValue()).toBe('first, a 01+-')

    // clearTagDraftScope (cloud access_ended / sign-out) wipes stored drafts for the project scope.
    await page.evaluate(() => {
      (window as any).clearDraftScope('test-space')
      ;(window as any).setOpen(false)
      ;(window as any).setOpen(true)
    })
    await expect.poll(() => tagsInput.inputValue()).toBe('external')

    // Re-create a dirty draft to test live editor -> viewer downgrade.
    await tagsInput.fill('first, a 01+-')
    await page.evaluate(() => { (window as any).setLabels(false) })
    await expect.poll(() => tagsInput.getAttribute('readonly')).not.toBeNull()
    expect(await tagsInput.inputValue()).toBe('external')
    expect(await saveButton.count()).toBe(0)
    expect(await dialog.getByText('Separate with commas.', { exact: false }).count()).toBe(0)
    await tagsInput.focus()
    await page.keyboard.press('Enter')
    await page.waitForTimeout(100)
    expect(await page.evaluate(() => (window as any).updates.length)).toBe(0)
    // Restoring editor role brings the unsaved draft back.
    await page.evaluate(() => { (window as any).setLabels(true) })
    await expect.poll(() => tagsInput.inputValue()).toBe('first, a 01+-')

    // In-flight save failure is NOT dropped when shown version changes on the same assetId.
    await page.evaluate(() => {
      (window as any).delayUpdate = true
      ;(window as any).failNextUpdate = true
    })
    await tagsInput.focus()
    await tagsInput.press('Enter')
    await page.evaluate(() => {
      (window as any).setV1Version('v1_b')
      ;(window as any).delayUpdate = false
      ;(window as any).resolveDelayed('update')
    })
    await dialog.locator('.library-preview-tags [role="alert"]').waitFor()
    expect(await tagsInput.inputValue()).toBe('first, a 01+-')

    // Conditional draft clear on save: if a remount writes a newer draft while an earlier save is still in flight,
    // finishing the earlier save must NOT erase the newer draft from the store.
    await page.evaluate(() => { (window as any).delayUpdate = true })
    await tagsInput.fill('older-save')
    await tagsInput.press('Enter')
    // Close and reopen the preview to remount PreviewAssetMetadata and type a newer draft while the older save is still in flight.
    await page.evaluate(() => { (window as any).setOpen(false) })
    await page.evaluate(() => { (window as any).setOpen(true) })
    await expect.poll(() => tagsInput.inputValue()).toBe('older-save')
    await tagsInput.fill('newer-after-remount')
    await page.evaluate(() => {
      (window as any).delayUpdate = false
      ;(window as any).resolveDelayed('update')
    })
    await expect.poll(() => page.evaluate(() => (window as any).updates.length)).toBe(1)
    // Reopen Details to verify the newer draft survived in the store.
    await detailsToggle.click()
    await detailsToggle.click()
    await expect.poll(() => tagsInput.inputValue()).toBe('newer-after-remount')

    // Escape inside Tags input blurs input without closing Lightbox; Tab trap stays inside dialog.
    await tagsInput.focus()
    await page.keyboard.press('Escape')
    expect(await dialog.count()).toBe(1)
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).not.toBe('Tags')
    await tagsInput.focus()
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Save changes')
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.vis-lightbox')))).toBe(true)

    // Saving via Enter submits asset.update and clears dirty flag.
    await tagsInput.fill('first, curated')
    await tagsInput.press('Enter')
    await expect.poll(() => page.evaluate(() => (window as any).updates.length)).toBe(2)
    expect(await page.evaluate(() => (window as any).updates[1])).toEqual({ assetId: 'a1', expectedRevision: 5, tags: ['first', 'curated'] })

    // Clean input follows external asset.updated and ignores stale revisions.
    await page.evaluate(() => {
      (window as any).setAsset('a1', { tags: ['stale'], revision: 2 })
      ;(window as any).emit('asset.updated', 'a1')
    })
    await page.waitForTimeout(200)
    expect(await tagsInput.inputValue()).toBe('first, curated')
    await page.evaluate(() => {
      (window as any).setAsset('a1', { tags: ['synced', 'from-lib'], revision: 7 })
      ;(window as any).emit('asset.updated', 'a1')
    })
    await expect.poll(() => tagsInput.inputValue()).toBe('synced, from-lib')

    // Missing asset in library list displays a localized message instead of an empty disabled field.
    await page.evaluate(() => { (window as any).setV1Version('v_missing') })
    await dialog.getByText('Asset details unavailable', { exact: true }).waitFor()
    await page.evaluate(() => { (window as any).setV1Version('v1') })
    await expect.poll(() => tagsInput.inputValue()).toBe('synced, from-lib')

    // Rapid switching cancels stale async fetch: delayed v1 response must never overwrite v2.
    await page.evaluate(() => {
      (window as any).delayVersion = 'v1'
      ;(window as any).selectNode('n2')
    })
    await expect.poll(() => tagsInput.inputValue()).toBe('second')
    await page.evaluate(() => { (window as any).selectNode('n1') })
    await page.evaluate(() => { (window as any).selectNode('n2') })
    await page.evaluate(() => { (window as any).resolveDelayed('v1') })
    await page.waitForTimeout(100)
    expect(await tagsInput.inputValue()).toBe('second')

    // Clean backdrop click closes Lightbox.
    await dialog.locator('.vis-preview-stage').click({ position: { x: 20, y: 20 } })
    await expect.poll(() => dialog.count()).toBe(0)
    expect(await page.evaluate(() => (window as any).closeCount)).toBe(1)
    expect(errors).toEqual([])
    await page.close()
  } finally { await browser.close() }
}, 45_000)

it.skipIf(!existsSync(chromePath()))('edits name, category and tags with explicit conflicts, guarded keys, suggestions and live permission', async () => {
  const { browser, page, errors } = await mount('zh-CN', { facets: [{ name: 'artist', count: 4 }, { name: 'art', count: 1 }, { name: '保存修改', count: 2 }, { name: 'red,blue', count: 1 }] })
  try {
    const w = <T,>(run: (window: any) => T) => page.evaluate(`(${run.toString()})(window)`) as Promise<T>
    const dialog = page.getByRole('dialog', { name: '媒体预览', exact: true })
    const name = dialog.getByRole('textbox', { name: '名称', exact: true })
    const category = dialog.getByRole('textbox', { name: '类别', exact: true })
    const tags = dialog.getByRole('textbox', { name: '标签', exact: true })
    const save = dialog.getByRole('button', { name: '保存修改', exact: true })
    const details = dialog.getByRole('button', { name: '详情', exact: true })
    const overwrite = dialog.getByRole('button', { name: '用我的修改覆盖', exact: true })
    const loadTheirs = dialog.getByRole('button', { name: '放弃我的修改，载入最新', exact: true })
    const active = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent)
    const updates = () => w(window => window.updates.length)
    await expect.poll(() => name.inputValue()).toBe('One')
    // The editable part comes before the technical list
    expect(await dialog.locator('.vis-preview-details').evaluate(aside => [...aside.children].map(child => child.tagName))).toEqual(['H3', 'SECTION', 'DL'])
    expect(await dialog.getByText('画布上有', { exact: false }).count()).toBe(0)
    expect(await w(window => window.facetCalls)).toBe(0)

    // Enter that picks an input-method candidate neither saves nor loses the text
    await name.fill('黎明')
    await name.evaluate(element => {
      element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      Object.defineProperty(enter, 'keyCode', { value: 229 })
      ;(window as any).prevented = !element.dispatchEvent(enter)
      ;(element as HTMLInputElement).form!.requestSubmit()
      element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    expect(await w(window => window.prevented)).toBe(true)
    expect(await updates()).toBe(0)

    // Another writer renames it: the draft stays, the other value is shown and only the two buttons decide
    const rename = (value: string | undefined, revision: number) => page.evaluate(([value, revision]) => {
      (window as any).setAsset('a1', { displayName: value, revision, usage: { count: 3, nodeIds: ['n1'] } }); (window as any).emit('asset.updated', 'a1')
    }, [value, revision] as const)
    await category.fill('人物')
    await rename('对方的名称', 3)
    await dialog.getByText('名称现在是“对方的名称”', { exact: true }).waitFor()
    await dialog.getByText('画布上有 3 张卡片使用此素材', { exact: false }).waitFor()
    expect(await name.inputValue()).toBe('黎明')
    expect(await save.isDisabled()).toBe(true)
    await name.press('Enter')
    expect(await updates()).toBe(0)
    // The choice survives collapsing Details, and so does the protection against a stray backdrop click
    await details.click()
    expect(await name.isVisible()).toBe(false)
    await dialog.locator('.vis-preview-stage').click({ position: { x: 20, y: 20 } })
    expect(await w(window => window.closeCount)).toBe(0)
    await details.click()
    await dialog.getByText('名称现在是“对方的名称”', { exact: true }).waitFor()
    // A value that arrives after the author read this one brings new buttons
    await overwrite.evaluate(element => { (window as any).oldButton = element })
    await rename(undefined, 4)
    await dialog.getByText('名称现在是空的', { exact: true }).waitFor()
    expect(await w(window => window.oldButton.isConnected)).toBe(false)
    // Preview keys pressed on a conflict button stay there, and discarding keeps the unrelated edit
    await loadTheirs.focus()
    for (const key of ['ArrowRight', '0', '+', '[', ']']) await page.keyboard.press(key)
    expect(await dialog.locator('.vis-preview-count').textContent()).toBe('1 / 2')
    await page.keyboard.press('Enter')
    await expect.poll(() => name.inputValue()).toBe('')
    expect(await category.inputValue()).toBe('人物')
    // The button is gone, and the keyboard is back in a field instead of on the page
    expect(['名称', '类别']).toContain(await active())
    await name.fill('黎明')
    await rename('又改了', 5)
    await overwrite.click()
    await expect.poll(updates).toBe(1)
    expect(await w(window => window.updates[0])).toEqual({ assetId: 'a1', expectedRevision: 5, displayName: '黎明', category: '人物' })
    await expect.poll(() => save.isDisabled()).toBe(true)
    expect(await active()).not.toBeNull()

    // Suggestions load on first use, cannot pass for Save, and never replace a whole tag
    await tags.focus()
    const group = dialog.getByRole('group', { name: '项目中已有的标签', exact: true })
    await group.waitFor()
    expect(await w(window => window.facetCalls)).toBe(1)
    expect(await dialog.getByRole('button', { name: '保存修改', exact: true }).count()).toBe(1)
    await tags.fill('art')
    await group.getByRole('button', { name: '添加标签“artist”', exact: true }).focus()
    for (const key of ['ArrowRight', '0', 'm']) await page.keyboard.press(key)
    expect(await dialog.locator('.vis-preview-count').textContent()).toBe('1 / 2')
    await page.keyboard.press('Enter')
    expect(await tags.inputValue()).toBe('art, artist')
    expect(await active()).toBe('标签')
    await page.keyboard.press('End')
    await page.keyboard.type(', 保')
    await group.getByRole('button', { name: '添加标签“保存修改”', exact: true }).click()
    expect(await tags.inputValue()).toBe('art, artist, 保存修改')
    // A tag with a comma stays one piece
    await group.getByRole('button', { name: '添加标签“red,blue”', exact: true }).click()
    await dialog.getByRole('group', { name: '含逗号的标签', exact: true }).getByRole('button', { name: '移除标签“red,blue”', exact: true }).waitFor()
    expect(await tags.inputValue()).toBe('art, artist, 保存修改')
    expect(await updates()).toBe(1)
    await save.click()
    await expect.poll(updates).toBe(2)
    expect(await w(window => window.updates[1].tags)).toEqual(['art', 'artist', '保存修改', 'red,blue'])
    // Save turned itself off; the keyboard rests on the form, where preview keys do nothing and Escape still closes
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('FORM')
    await page.keyboard.press('ArrowRight')
    expect(await dialog.locator('.vis-preview-count').textContent()).toBe('1 / 2')

    // The limit explains itself where the hint was and blocks Save
    await tags.fill('1,2,3,4,5,6,7,8,9,10')
    await expect.poll(() => tags.getAttribute('aria-invalid')).toBe('true')
    expect(await dialog.locator(`[id="${await tags.getAttribute('aria-describedby')}"]`).textContent()).toContain('最多 10 个')
    expect(await save.isDisabled()).toBe(true)
    await tags.fill('art')

    // A different asset arriving under the keyboard locks every field, and moving between them does not unlock
    await name.focus()
    await page.evaluate(() => { (window as any).setV1Version('v2') })
    await expect.poll(() => name.inputValue()).toBe('Two')
    for (const field of [name, category, tags]) expect(await field.getAttribute('readonly')).not.toBeNull()
    await page.keyboard.type('leak')
    await page.keyboard.press('Tab')
    expect(await active()).toBe('类别')
    expect(await category.getAttribute('readonly')).not.toBeNull()
    await page.keyboard.press('Enter')
    expect(await updates()).toBe(2)
    // Leaving the form and coming back is the keyboard's way in
    await page.keyboard.press('Escape')
    await name.focus()
    await expect.poll(() => name.getAttribute('readonly')).toBeNull()
    await page.evaluate(() => { (window as any).setV1Version('v1') })
    await expect.poll(() => name.inputValue()).toBe('黎明')

    // Edit rights end while a retry is reading: no second request, no draft, no controls, no suggestion query
    await name.click()
    await tags.fill('art, 新标签')
    await page.evaluate(() => {
      (window as any).setAsset('a1', { tags: ['foreign'], revision: 8 })
      ;(window as any).delayListAssetId = 'a1'
    })
    const listed = await w(window => window.listCalls)
    await tags.press('Enter')
    await expect.poll(() => w(window => window.listCalls)).toBe(listed + 1)
    await page.evaluate(() => { (window as any).setLabels(false); (window as any).resolveDelayed('list:a1') })
    await expect.poll(() => save.count()).toBe(0)
    const facetCalls = await w(window => window.facetCalls)
    await page.evaluate(() => { (window as any).emit('library.changed', 'space') })
    await expect.poll(() => tags.inputValue()).toBe('foreign')
    await tags.focus()
    await page.waitForTimeout(200)
    // Only the request that met the conflict; the retry never left
    expect(await updates()).toBe(3)
    expect(await w(window => window.facetCalls)).toBe(facetCalls)
    expect(await dialog.getByRole('group').count()).toBe(0)
    expect(await dialog.locator('[data-unsaved-draft]').count()).toBe(0)
    expect(await dialog.getByRole('alert').count()).toBe(0)
    // The same author's draft is back with the role, merged with what was added meanwhile
    await page.evaluate(() => { (window as any).setLabels(true) })
    await expect.poll(() => tags.inputValue()).toBe('art, 新标签')
    expect(errors).toEqual([])
  } finally { await browser.close() }
}, 60_000)

it.skipIf(!existsSync(chromePath()))('saves on Enter again while the previous save is still out, also after moving to another asset', async () => {
  const { browser, page, errors } = await mount()
  try {
    const dialog = page.getByRole('dialog', { name: 'Media preview', exact: true })
    const tags = dialog.getByRole('textbox', { name: 'Tags', exact: true })
    const save = dialog.getByRole('button', { name: 'Save changes', exact: true })
    const sent = () => page.evaluate(() => (window as any).updates.map((update: any) => [update.assetId, update.tags]))
    const hold = () => page.evaluate(() => { (window as any).delayUpdate = true })
    const release = () => page.evaluate(() => { (window as any).delayUpdate = false; (window as any).resolveDelayed('update') })
    await expect.poll(() => tags.inputValue()).toBe('first')

    await hold()
    await tags.fill('moonlit')
    await tags.press('Enter')
    await expect.poll(() => save.isDisabled()).toBe(true)
    await tags.fill('')
    expect(await save.isEnabled()).toBe(true)
    await tags.press('Enter')
    await expect.poll(() => save.isDisabled()).toBe(true)
    expect(await sent()).toEqual([])
    await release()
    await expect.poll(sent).toEqual([['a1', ['moonlit']], ['a1', []]])
    await expect.poll(() => dialog.locator('[data-unsaved-draft]').count()).toBe(0)
    expect(await tags.inputValue()).toBe('')

    // The waiting save belongs to its asset, whatever the preview shows by then
    await hold()
    await tags.fill('one')
    await tags.press('Enter')
    await tags.fill('one, two')
    await tags.press('Enter')
    await page.evaluate(() => { (window as any).selectNode('n2') })
    await expect.poll(() => tags.inputValue()).toBe('second')
    await release()
    await expect.poll(sent).toEqual([['a1', ['moonlit']], ['a1', []], ['a1', ['one']], ['a1', ['one', 'two']]])
    expect(await tags.inputValue()).toBe('second')
    await page.evaluate(() => { (window as any).selectNode('n1') })
    await expect.poll(() => tags.inputValue()).toBe('one, two')
    expect(await dialog.locator('[data-unsaved-draft]').count()).toBe(0)
    expect(errors).toEqual([])
  } finally { await browser.close() }
}, 45_000)
