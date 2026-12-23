/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// RFC 0024 named snapshots (#45) in real Chromium: the Snapshots panel, non-destructive A/B compare (CE1), the
// one-step undoable restore (CE2), and the deleted-source diagnostic and hosts without snapshots (CE3). The real
// editor shell and timeline run against an in-memory host; media panels are probes that expose the draft and clock.
let browser: Browser
let page: Page
let bundle: string
const errors: string[] = []

describe.skipIf(!existsSync(chromePath()))('timeline named snapshots', () => {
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
        window.clip = clip
        const committed = { version: 1, tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('first', 0), clip('second', 1000)] }] }
        let node = { nodeId: 'timeline', kind: 'timeline', title: 'Cut', x: 0, y: 0, w: 100, h: 100, z: 0, layoutRevision: 1,
          slots: [{ slotId: 'timeline', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc: committed } }] }
        const source = { nodeId: 'source', kind: 'video', title: 'Source', x: 0, y: 0, w: 100, h: 100, z: 0, layoutRevision: 1,
          slots: [{ slotId: 'source', slotKey: 'main', revision: 1, contentType: 'asset', content: { type: 'asset', assetVersionId: 'source' } }] }
        const stats = doc => ({ durationMs: Math.max(0, ...doc.tracks.flatMap(t => t.clips.map(c => c.startMs + c.outMs - c.inMs))), clipCount: doc.tracks.reduce((n, t) => n + t.clips.length, 0), textCount: 0 })
        let options
        let revision = 1
        // An in-memory snapshot store with the server's shapes; issues are set per snapshot by the test
        const store = { snapshots: [], issues: {}, listeners: new Set(), next: 0 }
        window.store = store
        const changed = () => store.listeners.forEach(listener => listener())
        const summary = s => ({ snapshotId: s.snapshotId, slotId: 'timeline', name: s.name, note: s.note, sourceRevision: 1, actorKind: s.actorKind ?? 'user', createdAt: s.createdAt, updatedAt: s.createdAt, ...stats(s.doc) })
        const snapshots = {
          list: async () => ({ snapshots: [...store.snapshots].reverse().map(summary), limit: 50 }),
          get: async id => {
            // A held read stands for a slow snapshotGet on the socket
            if (store.hold) await store.hold
            const s = store.snapshots.find(s => s.snapshotId === id)
            if (!s) throw { code: 'not_found', message: 'gone', data: { reason: 'timeline.snapshot_not_found' } }
            const issues = store.issues[id] ?? []
            return { ...summary(s), doc: s.doc, issues, restorable: !issues.some(i => ['source_missing', 'font_missing', 'invalid'].includes(i.kind)) }
          },
          create: async ({ name, note, doc }) => {
            window.calls.push(['create', name, doc])
            const s = { snapshotId: 'snap-' + (++store.next), name, note: note ?? null, doc, createdAt: Date.UTC(2026, 11, 15, 12, store.next) }
            store.snapshots.push(s)
            changed()
            return summary(s)
          },
          rename: async (id, { name, note }) => { const s = store.snapshots.find(s => s.snapshotId === id); s.name = name; if (note !== undefined) s.note = note; changed(); return summary(s) },
          delete: async id => { store.snapshots = store.snapshots.filter(s => s.snapshotId !== id); changed() },
          subscribe: listener => { store.listeners.add(listener); return () => store.listeners.delete(listener) },
        }
        window.seed = (name, doc, extra = {}) => { store.snapshots.push({ snapshotId: 'snap-' + (++store.next), name, note: null, doc, createdAt: Date.UTC(2026, 11, 15, 12, store.next), ...extra }); changed() }
        const host = () => ({
          node, nodes: [node, source],
          assetUrl: () => '', filmstripUrl: () => '',
          preview: async (_id, kind) => kind === 'peaks' ? { kind: 'peaks', peaks: [], binsPerSecond: 10, durationMs: 4000 } : { kind: 'filmstrip', frames: 1, intervalMs: 1000 },
          assetInfo: async () => ({ kind: 'video', durationMs: 4000, width: 320, height: 240, version: 1, fps: 25 }),
          commit: async (next, expected) => { window.calls.push(['commit', next, expected]); revision = expected + 1; return 'ok' },
          ...(options.snapshots ? { snapshots } : {}),
          download() {}, showOnCanvas() {}, onClose() { window.calls.push(['close']) },
        })
        const render = () => flushSync(() => root.render(createElement(LocaleProvider, { locale: 'en', setLocale() {} }, createElement(TimelineEditor, { key: window.generation, host: host() }))))
        window.holdGets = () => { store.hold = new Promise(resolve => { store.release = () => { store.hold = null; resolve() } }) }
        // Another client commits the next revision; the editor receives it as a canvas event would deliver it
        window.remote = doc => {
          const slot = node.slots[0]
          node = { ...node, slots: [{ ...slot, revision: slot.revision + 1, content: { type: 'timeline', doc } }] }
          render()
        }
        const initial = node
        window.mount = next => { window.generation = (window.generation ?? 0) + 1; options = next; window.calls = []; node = initial; render() }
      `, resolveDir: import.meta.dirname, loader: 'ts' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      loader: { '.css': 'empty' },
      plugins: [{ name: 'panel-probes', setup(builder) {
        builder.onLoad({ filter: /[/\\](MediaBin|Inspector|Preview)\.tsx$/ }, args => {
          const name = args.path.match(/([^/\\]+)\.tsx$/)![1]!
          return { contents: `export function ${name}(props) { if ('${name}' === 'Inspector') { window.draft = props.draft; window.clock = props.clock } return null }
            export function OutputSettings() { return null }
            export function VolumeControl() { return null }`, loader: 'js' }
        })
      } }],
    })
    bundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  }, 30_000)
  beforeEach(async () => {
    errors.length = 0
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

  const mount = (options: { snapshots?: boolean }) => page.evaluate(options => (window as any).mount(options), options)
  const calls = () => page.evaluate(() => (window as any).calls as unknown[][])
  const clipIds = () => page.evaluate(() => (window as any).draft.doc.tracks.flatMap((track: { clips: { id: string }[] }) => track.clips.map(clip => clip.id)) as string[])
  const canUndo = () => page.evaluate(() => (window as any).draft.canUndo as boolean)
  const toggle = () => page.getByRole('button', { name: /^Snapshots/ })
  const panel = () => page.getByRole('dialog', { name: 'Snapshots' })
  const row = (name: string) => panel().getByRole('listitem', { name })
  const banner = () => page.getByRole('region', { name: 'A/B compare' })
  // An edit the author has not saved yet: the 500 ms save timer is still pending when the compare starts
  const unsavedEdit = () => page.evaluate(() => {
    const draft = (window as any).draft
    draft.edit({ ...draft.doc, tracks: [{ ...draft.doc.tracks[0], clips: [...draft.doc.tracks[0].clips, (window as any).clip('third', 2000)] }] })
  })
  const seedB = () => page.evaluate(() => {
    const clip = (window as any).clip
    ;(window as any).seed('Short cut', { version: 1, tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('alt', 0, 1500)] }] })
  })

  it('CE3: hides the Snapshots button on a host without snapshots', async () => {
    await mount({})
    await expect.poll(() => page.getByRole('button', { name: 'Close editor' }).count()).toBe(1)
    expect(await toggle().count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('saves the working draft as a named snapshot and lists it newest first with a diff vs current', async () => {
    await mount({ snapshots: true })
    await expect.poll(() => toggle().textContent()).toBe('Snapshots')
    await unsavedEdit()
    await toggle().click()
    await expect.poll(() => panel().getByText('No snapshots yet', { exact: false }).count()).toBe(1)
    await panel().getByLabel('Snapshot name').fill('  Director  ')
    await panel().getByLabel('Note (optional)').first().fill('Before tightening')
    await panel().getByRole('button', { name: 'Save snapshot' }).click()
    // The unsaved draft is what gets saved, trimmed
    await expect.poll(async () => (await calls()).filter(call => call[0] === 'create').map(call => [call[1], (call[2] as any).tracks[0].clips.length])).toEqual([['Director', 3]])
    await expect.poll(() => toggle().textContent()).toBe('Snapshots1')
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Saved snapshot “Director”' }).count()).toBe(1)
    await seedB()
    await expect.poll(() => panel().getByRole('listitem').evaluateAll(items => items.map(item => item.getAttribute('aria-label')))).toEqual(['Short cut', 'Director'])
    await expect.poll(() => row('Director').textContent()).toContain('Same as the current timeline')
    await expect.poll(() => row('Short cut').textContent()).toContain('vs current +1 clips · −3 clips · 00:01.12 shorter')
    // The next default name skips the ones taken
    expect(await panel().getByLabel('Snapshot name').inputValue()).toBe('Snapshot 2')
    // Rename and delete reach the store and the list follows
    await row('Director').getByRole('button', { name: 'Rename' }).click()
    await row('Director').getByLabel('Snapshot name').fill('Final')
    await row('Director').getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => row('Final').count()).toBe(1)
    await row('Final').getByRole('button', { name: 'Delete' }).click()
    await row('Final').getByRole('button', { name: 'Confirm delete' }).click()
    await expect.poll(() => panel().getByRole('listitem').count()).toBe(1)
    await expect.poll(() => toggle().textContent()).toBe('Snapshots1')
    expect(errors).toEqual([])
  })

  it('CE1: compares B without touching draft A, its unsaved edit or its undo stack, and clamps the playhead to B', async () => {
    await mount({ snapshots: true })
    await seedB()
    await unsavedEdit()
    expect(await clipIds()).toEqual(['first', 'second', 'third'])
    await page.evaluate(() => (window as any).clock.seek(2800))
    await toggle().click()
    await row('Short cut').getByRole('button', { name: 'Compare' }).click()
    await expect.poll(() => banner().getByRole('status').textContent()).toBe('Viewing snapshot “Short cut” (B)')
    expect(await panel().count()).toBe(0)
    expect(await clipIds()).toEqual(['alt'])
    expect(await canUndo()).toBe(false)
    expect(await page.evaluate(() => (window as any).clock.now())).toBeLessThanOrEqual(1500)
    // The timeline shows B read-only: its clip is there, and nothing in it takes focus or pointer input
    await expect.poll(() => page.locator('[data-clip-id="alt"]').count()).toBe(1)
    expect(await page.locator('.vis-tl-bottom').evaluate(element => (element as HTMLElement).inert)).toBe(true)
    // Keyboard edits and undo do nothing to either side
    await page.keyboard.press('ControlOrMeta+z')
    await page.keyboard.press('s')
    expect(await clipIds()).toEqual(['alt'])
    // A's pending save still goes out with A's document while B is on screen
    await expect.poll(async () => (await calls()).filter(call => call[0] === 'commit').map(call => (call[1] as any).tracks[0].clips.length)).toEqual([3])
    // Export is A's, so it waits until A is back on screen
    await banner().getByRole('button', { name: 'Current timeline (A)' }).click()
    await expect.poll(() => banner().getByRole('status').textContent()).toBe('Viewing the current timeline (A) · comparing with “Short cut”')
    expect(await clipIds()).toEqual(['first', 'second', 'third'])
    expect(await canUndo()).toBe(true)
    await banner().getByRole('button', { name: 'Snapshot (B)' }).click()
    expect(await clipIds()).toEqual(['alt'])
    await page.keyboard.press('Escape')
    await expect.poll(() => banner().count()).toBe(0)
    expect(await clipIds()).toEqual(['first', 'second', 'third'])
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(clipIds).toEqual(['first', 'second'])
    expect(errors).toEqual([])
  })

  it('CE2: restores B over A in one undoable step on A\'s base revision', async () => {
    await mount({ snapshots: true })
    await seedB()
    await unsavedEdit()
    const commits = async () => (await calls()).filter(call => call[0] === 'commit').map(call => [(call[1] as any).tracks[0].clips.map((clip: { id: string }) => clip.id), call[2]])
    await expect.poll(commits).toEqual([[['first', 'second', 'third'], 1]])
    await toggle().click()
    await row('Short cut').getByRole('button', { name: 'Compare' }).click()
    await banner().getByRole('button', { name: 'Restore as current' }).click()
    await expect.poll(() => banner().count()).toBe(0)
    expect(await clipIds()).toEqual(['alt'])
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Restored snapshot “Short cut”' }).count()).toBe(1)
    // The restore saves on the revision the earlier edit produced, so a newer revision elsewhere would conflict
    await expect.poll(commits).toEqual([[['first', 'second', 'third'], 1], [['alt'], 2]])
    expect(await canUndo()).toBe(true)
    await page.locator('.vis-tl-snapshot-notice').getByRole('button', { name: 'Undo', exact: true }).click()
    await expect.poll(clipIds).toEqual(['first', 'second', 'third'])
    await expect.poll(commits).toEqual([[['first', 'second', 'third'], 1], [['alt'], 2], [['first', 'second', 'third'], 3]])
    // And redo goes forward again, all from the one step
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await expect.poll(clipIds).toEqual(['alt'])
    expect(errors).toEqual([])
  })

  it('P1: refuses a restore when a remote revision arrives while the snapshot is loading, from the panel and the banner', async () => {
    const remoteDoc = () => page.evaluate(() => {
      const clip = (window as any).clip
      ;(window as any).remote({ version: 1, tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('first', 0), clip('remote', 1000), clip('more', 2000)] }] })
    })
    for (const entry of ['panel', 'banner'] as const) {
      // Each round is a fresh editor on revision 1; the snapshot store is the page's
      await mount({ snapshots: true })
      if (entry === 'panel') await seedB()
      await toggle().click()
      if (entry === 'banner') {
        await row('Short cut').getByRole('button', { name: 'Compare' }).click()
        await expect.poll(() => banner().count()).toBe(1)
      }
      await page.evaluate(() => (window as any).holdGets())
      await (entry === 'panel' ? row('Short cut').getByRole('button', { name: 'Restore' }) : banner().getByRole('button', { name: 'Restore as current' })).click()
      // Revision 2 lands from elsewhere and the unedited draft adopts it before the read returns
      await remoteDoc()
      await expect.poll(() => page.evaluate(() => (window as any).store.hold !== null)).toBe(true)
      await page.evaluate(() => (window as any).store.release())
      await expect.poll(() => page.getByRole('alert').filter({ hasText: 'The current timeline changed while the snapshot was loading' }).count()).toBe(1)
      if (entry === 'banner') await page.getByRole('button', { name: 'Exit compare' }).click()
      expect(await clipIds()).toEqual(['first', 'remote', 'more'])
      expect((await calls()).filter(call => call[0] === 'commit')).toEqual([])
      expect(await page.evaluate(() => (window as any).draft.baseRevision)).toBe(2)
    }
    expect(errors).toEqual([])
  })

  it('takes no editing shortcut on B, drops a stale Undo, and names settings-only differences', async () => {
    await mount({ snapshots: true })
    await seedB()
    // Copy a clip of A, then try to paste it while B is on screen
    await page.locator('[data-clip-id="first"]').click()
    await page.keyboard.press('ControlOrMeta+c')
    await toggle().click()
    await row('Short cut').getByRole('button', { name: 'Compare' }).click()
    await expect.poll(() => banner().count()).toBe(1)
    await page.keyboard.press('ControlOrMeta+v')
    await page.keyboard.press('s')
    expect(await page.getByText(/Pasted/).count()).toBe(0)
    expect(await clipIds()).toEqual(['alt'])
    await banner().getByRole('button', { name: 'Current timeline (A)' }).click()
    expect(await page.getByText(/Pasted/).count()).toBe(0)
    expect(await clipIds()).toEqual(['first', 'second'])
    // Restore, then undo it with the keyboard: the notice's Undo would now revert something else, so it goes
    await banner().getByRole('button', { name: 'Restore as current' }).click()
    await expect.poll(() => page.locator('.vis-tl-snapshot-notice').getByRole('button', { name: 'Undo', exact: true }).count()).toBe(1)
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(clipIds).toEqual(['first', 'second'])
    expect(await page.locator('.vis-tl-snapshot-notice').getByRole('button', { name: 'Undo', exact: true }).count()).toBe(0)
    // A snapshot that differs only by a muted track is not "the same"
    await page.evaluate(() => {
      const draft = (window as any).draft
      ;(window as any).seed('Muted', { ...draft.doc, tracks: [{ ...draft.doc.tracks[0], muted: true }] })
    })
    await toggle().click()
    await expect.poll(() => row('Muted').textContent()).toContain('vs current track or output settings differ')
    expect(await row('Muted').textContent()).not.toContain('Same as the current timeline')
    expect(errors).toEqual([])
  })

  it('CE3: refuses to restore a snapshot whose source is gone and says why, leaving the draft alone', async () => {
    await mount({ snapshots: true })
    await seedB()
    await page.evaluate(() => { (window as any).store.issues['snap-1'] = [{ kind: 'source_missing', clipId: 'alt', nodeId: 'source', assetVersionId: 'gone' }] })
    await toggle().click()
    await expect.poll(() => row('Short cut').textContent()).toContain('Media for 1 clips no longer exists')
    expect(await row('Short cut').getByRole('button', { name: 'Restore' }).isDisabled()).toBe(true)
    // Compare still shows it, and the banner explains why it cannot become current
    await row('Short cut').getByRole('button', { name: 'Compare' }).click()
    await expect.poll(() => banner().textContent()).toContain('Media for 1 clips no longer exists')
    expect(await banner().getByRole('button', { name: 'Restore as current' }).isDisabled()).toBe(true)
    await banner().getByRole('button', { name: 'Exit compare' }).click()
    // A source deleted after the panel loaded is caught on restore, not written into the draft
    await page.evaluate(() => { (window as any).store.issues['snap-1'] = [] })
    await mount({ snapshots: true })
    await toggle().click()
    await expect.poll(() => row('Short cut').getByRole('button', { name: 'Restore' }).isEnabled()).toBe(true)
    await page.evaluate(() => { (window as any).store.issues['snap-1'] = [{ kind: 'source_missing', clipId: 'alt' }, { kind: 'source_deleted', clipId: 'other' }] })
    await row('Short cut').getByRole('button', { name: 'Restore' }).click()
    await expect.poll(() => page.getByRole('alert').filter({ hasText: 'This snapshot cannot be restored right now' }).textContent()).toContain('Media for 1 clips no longer exists')
    expect(await clipIds()).toEqual(['first', 'second'])
    expect(await canUndo()).toBe(false)
    expect((await calls()).filter(call => call[0] === 'commit')).toEqual([])
    expect(errors).toEqual([])
  })
})
