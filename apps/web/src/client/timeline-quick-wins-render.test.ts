/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// Timeline quick wins in real Chromium: export options and cancel (I1, I2, F1, F2), clipboard, solo and lock (I3, F3).
// The real editor shell and timeline run against an in-memory host; media panels are probes that expose the parts.
let browser: Browser
let page: Page
let bundle: string
const errors: string[] = []

describe.skipIf(!existsSync(chromePath()))('timeline quick wins', () => {
  beforeAll(async () => {
    const result = await build({
      stdin: { contents: `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { TimelineEditor } from '../../../../packages/timeline/ui/src/TimelineEditor'
        import { LocaleProvider } from '@vis/ui-kit'
        const root = createRoot(document.getElementById('root'))
        const clip = (id, startMs, extra = {}) => ({ id, source: { nodeId: 'source', assetVersionId: 'source' }, startMs, inMs: 0, outMs: 1000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...extra })
        const doc = { version: 1, tracks: [
          { id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('picture', 0)] },
          { id: 'music', kind: 'audio', muted: false, volume: 1, clips: [clip('song', 0)] },
        ], textTracks: [{ id: 'subs', hidden: false, clips: [{ id: 'caption', startMs: 0, durationMs: 1000, text: 'Hello', style: { preset: 'cinema' }, fadeInMs: 0, fadeOutMs: 0 }] }] }
        const node = { nodeId: 'timeline', kind: 'timeline', title: 'Cut', x: 0, y: 0, w: 100, h: 100, z: 0, layoutRevision: 1,
          slots: [{ slotId: 'timeline', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc } }] }
        const source = { nodeId: 'source', kind: 'video', title: 'Source', x: 0, y: 0, w: 100, h: 100, z: 0, layoutRevision: 1,
          slots: [{ slotId: 'source', slotKey: 'main', revision: 1, contentType: 'asset', content: { type: 'asset', assetVersionId: 'source' } }] }
        let options
        window.calls = []
        const host = () => ({
          node, nodes: [node, source], exportTask: window.task, ...(window.tasks ? { exportTasks: window.tasks } : {}),
          assetUrl: () => '', filmstripUrl: () => '',
          preview: async (_id, kind) => kind === 'peaks' ? { kind: 'peaks', peaks: [], binsPerSecond: 10, durationMs: 1000 } : { kind: 'filmstrip', frames: 1, intervalMs: 1000 },
          assetInfo: async () => ({ kind: 'video', durationMs: 1000, width: 320, height: 240, version: 1, fps: 25 }),
          commit: async next => { window.calls.push(['commit', next]); return 'ok' },
          // Records the revision and options only; started(taskId) is how the host reports the submitted task
          ...(options.export ? { export: (revision, exportOptions, started) => { window.calls.push(['export', revision, ...(exportOptions ? [exportOptions] : [])]); window.started = started; return new Promise((resolve, reject) => { window.exporting = { resolve, reject } }) } } : {}),
          ...(options.exportOptions ? { exportOptions: true } : {}),
          ...(options.cancel ? { cancelExport: async taskId => { window.calls.push(['cancel', taskId]) } } : {}),
          download() {}, showOnCanvas() {}, onClose() { window.calls.push(['close']) },
        })
        const render = () => flushSync(() => root.render(createElement(LocaleProvider, { locale: 'en', setLocale() {} }, createElement(TimelineEditor, { key: window.generation, host: host() }))))
        // Each mount is a fresh editor, as reopening it is in the app
        window.mount = (next, task, tasks) => { window.generation = (window.generation ?? 0) + 1; options = next; window.task = task ?? tasks?.[0]; window.tasks = tasks; window.calls = []; render() }
        window.setTask = task => { window.task = task; render() }
        // Every export task of the node, newest first, as the web host passes them
        window.setTasks = tasks => { window.tasks = tasks; window.task = tasks[0]; render() }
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
    page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    page.on('pageerror', error => errors.push(error.message))
  }, 30_000)
  beforeEach(async () => {
    errors.length = 0
    await page.goto('about:blank')
    await page.setContent('<div id="root"></div>')
    // about:blank is not a secure context; the app always is, and new clip IDs come from crypto.randomUUID
    await page.evaluate(() => {
      let next = 0
      if (!crypto.randomUUID) Object.defineProperty(crypto, 'randomUUID', { value: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}` })
    })
    await page.addScriptTag({ content: bundle })
    // Unhandled rejections are page errors too: a cancel race must not leave one behind
    await page.evaluate(() => window.addEventListener('unhandledrejection', event => { throw new Error(`unhandled: ${String(event.reason?.code ?? event.reason)}`) }))
  })
  afterAll(async () => { await browser?.close() }, 30_000)

  const taskView = (task: Record<string, unknown> | undefined) => task && { taskId: 'task', nodeId: 'timeline', slotId: 'timeline', operation: 'timeline.export', createdAt: 1, ...task }
  const mount = (options: { export?: boolean; exportOptions?: boolean; cancel?: boolean }, task?: Record<string, unknown>, tasks?: Record<string, unknown>[]) => page.evaluate(([options, task, tasks]) => (window as any).mount(options, task, tasks), [options, taskView(task), tasks?.map(taskView)] as const)
  const setTasks = (tasks: Record<string, unknown>[]) => page.evaluate(tasks => (window as any).setTasks(tasks), tasks.map(taskView))
  const setTask = (task: Record<string, unknown> | undefined) => page.evaluate(task => (window as any).setTask(task), taskView(task))
  const started = (taskId: string) => page.evaluate(taskId => (window as any).started(taskId), taskId)
  const cancelCalls = async () => (await calls()).filter(call => call[0] === 'cancel')
  const calls = () => page.evaluate(() => (window as any).calls as unknown[][])
  const exportCalls = async () => (await calls()).filter(call => call[0] === 'export')
  const audioClips = () => page.evaluate(() => (window as any).draft.doc.tracks.find((track: { id: string }) => track.id === 'music')?.clips.map((clip: { id: string; startMs: number }) => [clip.id, clip.startMs]))
  const music = () => page.getByRole('group', { name: 'Music', exact: true })

  it('offers neither options nor cancel when the host has none, and still exports {} (F1)', async () => {
    await mount({ export: true })
    await expect.poll(() => page.getByRole('button', { name: 'Export', exact: true }).isEnabled()).toBe(true)
    expect(await page.getByRole('button', { name: 'Export options' }).count()).toBe(0)
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    await expect.poll(exportCalls).toEqual([['export', 1]])
    await setTask({ status: 'running', progress: 0.25 })
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Exporting 25%' }).count()).toBe(1)
    expect(await page.getByRole('button', { name: 'Cancel export' }).count()).toBe(0)
    await setTask({ status: 'succeeded', progress: 1 })
    await page.evaluate(() => (window as any).exporting.resolve())
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Exported' }).count()).toBe(1)
    await mount({})
    expect(await page.getByRole('button', { name: 'Export', exact: true }).count()).toBe(0)
    expect(errors).toEqual([])
  })

  it('sends only changed options, cancels cleanly and exports again at once (I2, F2)', async () => {
    await mount({ export: true, exportOptions: true, cancel: true })
    await page.getByRole('button', { name: 'Export options' }).click()
    const dialog = page.getByRole('dialog', { name: 'Export options' })
    await dialog.getByLabel('Audio only (M4A)').check()
    expect(await dialog.getByLabel('High').isDisabled()).toBe(true)
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    await expect.poll(exportCalls).toEqual([['export', 1, { audioOnly: true }]])
    await setTask({ status: 'queued' })
    await started('task')
    await page.getByRole('button', { name: 'Cancel export' }).click()
    await expect.poll(cancelCalls).toEqual([['cancel', 'task']])
    // The server fails the task as cancelled and the export call rejects the same way
    await setTask({ status: 'failed', error: { code: 'media.cancelled', message: 'Local media processing was cancelled' } })
    await page.evaluate(() => (window as any).exporting.reject({ code: 'media.cancelled', message: 'cancelled' }))
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Export cancelled' }).count()).toBe(1)
    expect(await page.getByRole('alert').count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Cancel export' }).count()).toBe(0)
    // Immediately exportable again, still with the chosen options
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    await expect.poll(exportCalls).toHaveLength(2)
    // Race: the render finishes as the cancel is sent; the server keeps the finished task, so the export reports done
    await setTask({ status: 'running', progress: 0.9 })
    await started('task')
    await page.getByRole('button', { name: 'Cancel export' }).click()
    await setTask({ status: 'succeeded', progress: 1 })
    await page.evaluate(() => (window as any).exporting.resolve())
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Exported' }).count()).toBe(1)
    expect(await page.getByRole('alert').count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Export', exact: true }).isEnabled()).toBe(true)
    expect(errors).toEqual([])
  })

  it('keeps a default export identical to before when options were left alone (I1)', async () => {
    await mount({ export: true, exportOptions: true, cancel: true })
    await page.getByRole('button', { name: 'Export options' }).click()
    await page.getByRole('dialog', { name: 'Export options' }).getByLabel('Draft').check()
    await page.getByRole('dialog', { name: 'Export options' }).getByLabel('Standard').check()
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    await expect.poll(exportCalls).toEqual([['export', 1]])
  })

  it('copies and pastes as one undoable edit, and never takes the keys from a text field', async () => {
    await mount({})
    await expect.poll(audioClips).toEqual([['song', 0]])
    await music().locator('[data-clip-id="song"]').focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Control+c')
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Copied 1 clip' }).count()).toBe(1)
    await page.keyboard.press('Control+v')
    // The playhead is at 0, which the original occupies; the copy goes to the next free time
    await expect.poll(async () => (await audioClips()).length).toBe(2)
    const [, pasted] = await audioClips()
    expect(pasted[1]).toBe(1000)
    expect(await page.evaluate(() => (window as any).draft.doc.tracks[1].clips[1].id)).not.toBe('song')
    expect(await music().locator('[aria-selected="true"]').getAttribute('data-clip-id')).toBe(pasted[0])
    await page.keyboard.press('Control+z')
    await expect.poll(audioClips).toEqual([['song', 0]])
    // In the track name field the keys belong to the browser
    await music().getByLabel('Track name').focus()
    await page.keyboard.press('Control+v')
    await page.waitForTimeout(100)
    expect(await audioClips()).toEqual([['song', 0]])
    expect(errors).toEqual([])
  })

  it('locks a track against paste, delete, drag and its inspector, and prunes solo and lock with the track (I3, F3)', async () => {
    await mount({})
    await music().locator('[data-clip-id="song"]').focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Control+c')
    await music().getByRole('button', { name: 'Lock track' }).click()
    expect(await music().getByRole('button', { name: 'Lock track' }).getAttribute('aria-pressed')).toBe('true')
    await music().locator('[data-clip-id="song"]').focus()
    await page.keyboard.press('Control+v')
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'This track is locked' }).count()).toBe(1)
    await page.keyboard.press('Delete')
    // The refused delete keeps the selection, so the author still sees the clip that stayed
    expect(await music().locator('[aria-selected="true"]').getAttribute('data-clip-id')).toBe('song')
    await page.keyboard.press('s')
    const box = (await music().locator('[data-clip-id="song"]').boundingBox())!
    await page.mouse.move(box.x + 20, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + 220, box.y + box.height / 2, { steps: 5 })
    await page.mouse.up()
    expect(await audioClips()).toEqual([['song', 0]])
    expect((await calls()).filter(call => call[0] === 'commit')).toEqual([])
    expect(await music().getByRole('button', { name: 'Remove audio track' }).isDisabled()).toBe(true)
    // Solo is monitoring only: the document's mute stays untouched and nothing is saved
    await music().getByRole('button', { name: 'Lock track' }).click()
    await music().getByRole('button', { name: 'Solo track (preview only)' }).click()
    expect(await music().getByRole('button', { name: 'Solo track (preview only)' }).getAttribute('aria-pressed')).toBe('true')
    const gains = () => page.evaluate(() => (window as any).draft.doc.tracks.map((track: unknown) => (window as any).clock.trackGain(track)))
    await expect.poll(gains).toEqual([0, 1])
    expect(await page.evaluate(() => (window as any).draft.doc.tracks.map((track: { muted: boolean }) => track.muted))).toEqual([false, false])
    expect((await calls()).filter(call => call[0] === 'commit')).toEqual([])
    // Removing the soloed track drops its ID, so the picture's sound is not held silent by a ghost solo
    await music().getByRole('button', { name: 'Remove audio track' }).click()
    await expect.poll(() => page.evaluate(() => (window as any).draft.doc.tracks.length)).toBe(1)
    await expect.poll(gains).toEqual([1])
    expect(errors).toEqual([])
  })

  it('cancels only the export it submitted, never a newer Agent export of the node (P1)', async () => {
    await mount({ export: true, cancel: true })
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    await expect.poll(exportCalls).toHaveLength(1)
    // An Agent's export of the same node is the newest task; until our own task exists there is nothing to cancel
    await setTask({ taskId: 'agent', sessionId: 'agent-session', status: 'running', createdAt: 5 })
    expect(await page.getByRole('button', { name: 'Cancel export' }).isDisabled()).toBe(true)
    await started('mine')
    await page.getByRole('button', { name: 'Cancel export' }).click()
    await expect.poll(cancelCalls).toEqual([['cancel', 'mine']])
    await page.evaluate(() => (window as any).exporting.reject({ code: 'media.cancelled', message: 'cancelled' }))
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'Export cancelled' }).count()).toBe(1)
    // Reopened while an export runs: the author's own task may be cancelled. An Agent's export is not the author's to
    // follow, so it neither offers Cancel nor holds Export back.
    await mount({ export: true, cancel: true }, { taskId: 'agent', sessionId: 'agent-session', status: 'running' })
    expect(await page.getByRole('button', { name: 'Cancel export' }).count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Export', exact: true }).isEnabled()).toBe(true)
    await mount({ export: true, cancel: true }, { taskId: 'earlier', status: 'running' })
    await page.getByRole('button', { name: 'Cancel export' }).click()
    await expect.poll(cancelCalls).toEqual([['cancel', 'earlier']])
    expect(errors).toEqual([])
  })

  it('closes only the export options on Escape, wherever focus is in them, never the editor', async () => {
    await mount({ export: true, exportOptions: true })
    const toggle = page.getByRole('button', { name: 'Export options' })
    const dialog = page.getByRole('dialog', { name: 'Export options' })
    // Focus on the toggle that opened them
    await toggle.click()
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)
    expect(await toggle.evaluate(element => element === document.activeElement)).toBe(true)
    // Focus on a choice inside them
    await toggle.click()
    await dialog.getByLabel('High').focus()
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)
    // With a clip selected
    await music().locator('[data-clip-id="song"]').focus()
    await page.keyboard.press('Enter')
    await toggle.click()
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)
    expect((await calls()).filter(call => call[0] === 'close')).toEqual([])
    expect(await page.getByRole('button', { name: 'Close editor' }).count()).toBe(1)
    expect(errors).toEqual([])
  })

  it('follows the export the author started, not a concurrent Agent export, for progress, error and Retry (P1)', async () => {
    const status = () => page.getByRole('status').filter({ hasText: /^Exporting / }).textContent()
    const mine = (patch: Record<string, unknown>) => ({ taskId: 'mine', exportOptions: { quality: 'high' }, createdAt: 1, ...patch })
    const agent = (patch: Record<string, unknown>) => ({ taskId: 'agent', sessionId: 'agent-session', exportOptions: { audioOnly: true }, createdAt: 2, ...patch })
    await mount({ export: true, exportOptions: true, cancel: true })
    await page.getByRole('button', { name: 'Export options' }).click()
    await page.getByRole('dialog', { name: 'Export options' }).getByLabel('High').check()
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    await expect.poll(exportCalls).toEqual([['export', 1, { quality: 'high' }]])
    await started('mine')
    await setTasks([mine({ status: 'running', progress: 0.62 })])
    await expect.poll(status).toBe('Exporting 62%')
    // A newer Agent M4A export starts and fails: the author's progress stays, and no failure appears
    await setTasks([agent({ status: 'running', progress: 0.12 }), mine({ status: 'running', progress: 0.62 })])
    await expect.poll(status).toBe('Exporting 62%')
    await setTasks([agent({ status: 'failed', error: { code: 'media.failed', message: 'Agent render failed' } }), mine({ status: 'running', progress: 0.62 })])
    await page.waitForTimeout(100)
    expect(await page.getByRole('alert').count()).toBe(0)
    expect(await status()).toBe('Exporting 62%')
    // Then the author's own export fails: its error shows, and Retry resubmits High MP4, not the Agent's audio only
    await setTasks([agent({ status: 'failed', error: { code: 'media.failed', message: 'Agent render failed' } }), mine({ status: 'failed', error: { code: 'media.failed', message: 'Author render failed' } })])
    await page.evaluate(() => (window as any).exporting.reject({ code: 'media.failed', message: 'Author render failed' }))
    await expect.poll(() => page.getByRole('alert').filter({ hasText: 'Author render failed' }).count()).toBe(1)
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect.poll(exportCalls).toEqual([['export', 1, { quality: 'high' }], ['export', 1, { quality: 'high' }]])
    // Reopened with the same two failures and default choices: Retry still takes the author's task record
    await mount({ export: true, exportOptions: true, cancel: true }, undefined, [agent({ status: 'running' }), mine({ status: 'running' })])
    await setTasks([agent({ status: 'failed', error: { code: 'media.failed', message: 'Agent render failed' } }), mine({ status: 'failed', error: { code: 'media.failed', message: 'Author render failed' } })])
    await expect.poll(() => page.getByRole('alert').filter({ hasText: 'Author render failed' }).count()).toBe(1)
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect.poll(exportCalls).toEqual([['export', 1, { quality: 'high' }]])
    expect(errors).toEqual([])
  })

  it('retries a failed export with the options it was submitted with, also after the editor reopened', async () => {
    await mount({ export: true, exportOptions: true, cancel: true }, { status: 'running', exportOptions: { audioOnly: true } })
    await setTask({ status: 'failed', exportOptions: { audioOnly: true }, error: { code: 'media.failed', message: 'Boom' } })
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect.poll(exportCalls).toEqual([['export', 1, { audioOnly: true }]])
    expect(errors).toEqual([])
  })

  it('locks a text track: its own Lock control, no drag, delete or trim, and unlocking edits again (P1)', async () => {
    await mount({})
    const subs = page.getByRole('group', { name: 'Text 1', exact: true })
    const captions = () => page.evaluate(() => (window as any).draft.doc.textTracks[0].clips.map((clip: { id: string; startMs: number; durationMs: number }) => [clip.id, clip.startMs, clip.durationMs]))
    await subs.getByRole('button', { name: 'Lock track' }).click()
    expect(await subs.getByRole('button', { name: 'Lock track' }).getAttribute('aria-pressed')).toBe('true')
    expect(await subs.evaluate(element => element.classList.contains('is-locked'))).toBe(true)
    expect(await subs.getByRole('button', { name: 'Remove text track' }).isDisabled()).toBe(true)
    const caption = subs.locator('[data-clip-id="caption"]')
    const drag = async () => {
      const box = (await caption.boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width / 2 + 200, box.y + box.height / 2, { steps: 5 })
      await page.mouse.up()
    }
    await drag()
    await expect.poll(() => page.getByRole('status').filter({ hasText: 'This track is locked' }).count()).toBe(1)
    expect(await captions()).toEqual([['caption', 0, 1000]])
    // Selected for inspection, but delete and keyboard trim are refused
    expect(await caption.getAttribute('aria-selected')).toBe('true')
    await page.keyboard.press('Delete')
    await subs.getByRole('slider', { name: 'Trim text end' }).focus()
    await page.keyboard.press('ArrowRight')
    expect(await captions()).toEqual([['caption', 0, 1000]])
    expect((await calls()).filter(call => call[0] === 'commit')).toEqual([])
    await subs.getByRole('button', { name: 'Lock track' }).click()
    await drag()
    await expect.poll(async () => (await captions())[0][1]).toBeGreaterThan(0)
    expect(errors).toEqual([])
  })

  it('drags a media clip again right after its track is unlocked', async () => {
    await mount({})
    await music().getByRole('button', { name: 'Lock track' }).click()
    // Selecting redraws the clip while its track is locked; unlocking must redraw it again
    await music().locator('[data-clip-id="song"]').focus()
    await page.keyboard.press('Enter')
    await music().getByRole('button', { name: 'Lock track' }).click()
    expect(await music().getByRole('button', { name: 'Lock track' }).getAttribute('aria-pressed')).toBe('false')
    const box = (await music().locator('[data-clip-id="song"]').boundingBox())!
    await page.mouse.move(box.x + 20, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + 220, box.y + box.height / 2, { steps: 5 })
    await page.mouse.up()
    await expect.poll(async () => (await audioClips())[0][1]).toBeGreaterThan(0)
    expect(errors).toEqual([])
  })
})
