/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// RFC 0053 collaboration UI in real Chromium: the canvas layer (presence, pins, attribution) and the comments panel
// wired through the same store and glue App uses, against an in-memory collaboration host. Local mode renders none of it.
let browser: Browser
let page: Page
let js: string
let css: string
const pageErrors: string[] = []
const XSS = '<img src=x onerror=alert(1)><script>alert(1)</script>'
type Call = [string, Record<string, any>]
const calls = () => page.evaluate(() => (window as any).calls as Call[])
const viewport = () => page.locator('.react-flow__viewport').evaluate(element => new DOMMatrixReadOnly(getComputedStyle(element).transform))
  .then(matrix => ({ x: matrix.e, y: matrix.f, zoom: matrix.a }))
// Every rectangle compared against another comes from one evaluate: the viewport can move between two round trips,
// and React Flow's opening fit moved it by hundreds of pixels on a loaded macOS runner.
const rects = <const S extends readonly string[]>(...selectors: S) => page.evaluate(list => list.map(selector => [...document.querySelectorAll(selector)]
  .map(element => element.getBoundingClientRect().toJSON())), [...selectors]) as Promise<{ [K in keyof S]: ReturnType<DOMRect['toJSON']>[] }>

describe.skipIf(!existsSync(chromePath()))('collaboration UI', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import React, { useMemo, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { LocaleProvider } from '@vis/ui-kit'
        import '@vis/ui-kit/theme.css'
        import './app.css'
        import { CanvasView } from '@vis/canvas-ui'
        import { createCollaborationStore } from './collab-store'
        import { useCollaborationUI } from './CollaborationUI'
        import { createMockCollaborationHost } from '../../e2e/mock-collaboration-host'
        const root = createRoot(document.getElementById('root'))
        const people = { alice: { name: 'Alice' }, bob: { name: 'Bob' }, carol: { name: 'Carol', color: '#4dd0e1' } }
        const card = (nodeId, title, x, y, writer) => ({ nodeId, kind: 'text', format: 'plain', title, x, y, w: 260, h: 160, z: 1, layoutRevision: 1,
          slots: [{ slotId: nodeId + '-main', slotKey: 'main', contentType: 'text', revision: 1, content: { type: 'text', body: title + ' body' }, ...(writer ? { writer } : {}) }] })
        let host
        let store
        function Harness({ collaboration, options }) {
          // W4 deep links and hosted permissions, driven the way the browser child drives them.
          const [target, setTarget] = useState(options.target)
          const [permissions, setPermissions] = useState(options.permissions)
          window.setTarget = next => setTarget(previous => ({ ...next, seq: (previous?.seq ?? 0) + 1 }))
          window.setPermissions = setPermissions
          const [nodes, setNodes] = useState([card('n1', 'Opening', 100, 120, { actor: 'user', userId: 'bob' }), card('n2', 'Closing', 520, 120), card('n3', 'Agent card', 100, 420, { actor: 'agent', sessionId: 's1' })])
          const [selected, setSelected] = useState([])
          const [focus, setFocus] = useState()
          window.setNodes = setNodes
          const nodeMap = useMemo(() => new Map(nodes.map(node => [node.nodeId, node])), [nodes])
          const view = { space: { spaceId: 'space', name: 'p', rootPath: '/p' }, state: { nodes: nodeMap, histories: new Map(), sessions: new Map() },
            ...(collaboration ? { collaboration: true, people, userId: 'alice' } : {}) }
          const ui = useCollaborationUI({ conn: { collaboration: store }, view, selected, editing: null, nodeLabel: node => node.title ?? node.nodeId,
            onFocusNode: nodeId => setFocus(previous => ({ nodeId, seq: (previous?.seq ?? 0) + 1 })), onError: text => window.errors.push(text),
            ...(options.openTimeline ? { onOpenTimeline: (nodeId, ms) => window.opened.push([nodeId, ms]) } : {}),
            target, onTargetChange: next => window.reports.push(next), ...(permissions ? { permissions, refused: () => new Error('read only') } : {}) })
          const actions = { onLayout: async () => {}, onMove: async () => {}, onDelete() {}, onCreateText() {}, onCreateGenNode() {}, onSetInputs: async () => {},
            onExtend: async () => '', onGenerate: async () => {}, onDownload() {}, onTextCommit: async () => 'ok', onSelectionChange: ids => setSelected(ids) }
          return <div style={{ display: 'flex', width: '100%', height: '100vh' }}>
            <div style={{ position: 'relative', display: 'flex', flex: 1, minWidth: 0 }}>
              <CanvasView nodes={nodes} {...actions} focusRequest={focus} assetUrl={() => ''} posterUrl={() => ''} collaboration={ui.canvas} versionAuthor={ui.versionAuthor} />
            </div>
            {ui.panel}
          </div>
        }
        window.mount = (collaboration, locale = 'en', options = {}) => {
          window.calls = []
          window.errors = []
          window.reports = []
          window.opened = []
          let releaseList
          const listGate = options.delayList ? new Promise(resolve => { releaseList = resolve }) : undefined
          window.releaseList = () => releaseList?.()
          let failFirstAgentRead = options.failFirstAgentRead
          host = createMockCollaborationHost({ now: () => 1_700_000_000_000 })
          window.host = host
          store = createCollaborationStore({ call: async (method, params) => {
            window.calls.push([method, params])
            if (method === 'comment.list' && listGate) await listGate
            // C019 agent changes: a canned list; a revert removes its row, a second revert of the same one is nothing
            if (method === 'canvas.agentOperations') {
              if (failFirstAgentRead) {
                failFirstAgentRead = false
                throw new Error('Agent history unavailable')
              }
              return { items: window.agentOps ?? [] }
            }
            if (method === 'canvas.revertOperation') {
              if (window.revertConflict) throw Object.assign(new Error('changed'), { code: 'revision_conflict' })
              const before = (window.agentOps ?? []).length
              window.agentOps = (window.agentOps ?? []).filter(item => item.operationId !== params.operationId)
              return window.agentOps.length < before ? { operationId: params.requestId } : { nothing: true }
            }
            try { return host.handle(method, params, 'alice') }
            catch (error) { throw Object.assign(new Error(error.message), { code: error.code, data: error.data }) }
          } }, { intervalMs: 100 })
          window.store = store
          store.reset(collaboration ? 'space' : undefined)
          if (collaboration) store.loadThreads()
          // As in the app, the locale provider sits above everything that reads messages.
          root.render(<LocaleProvider locale={locale} setLocale={() => {}}><Harness collaboration={collaboration} options={options} /></LocaleProvider>)
        }
        window.unmount = () => root.render(<></>)
        // Another person's activity, as the host would push it.
        window.presence = (userId, state) => store.onPresenceChanged({ spaceId: 'space', userId, state }, 'alice')
        window.hostWrite = (method, params, userId) => { const { thread } = host.handle(method, { requestId: crypto.randomUUID(), ...params }, userId); store.onCommentChanged({ spaceId: 'space', threadId: thread.threadId, thread }); return thread.threadId }
      ` }, bundle: true, write: false, outdir: '/tmp/vis-collaboration-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => pageErrors.push(error.message))
    page.on('dialog', dialog => { pageErrors.push(`dialog: ${dialog.message()}`); void dialog.dismiss() })
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  }, 60_000)
  beforeEach(async () => {
    pageErrors.length = 0
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
  })
  afterEach(() => { expect(pageErrors).toEqual([]) })
  afterAll(async () => { await browser?.close() }, 30_000)

  const mount = async (collaboration: boolean, locale: 'en' | 'zh-CN' = 'en', options: Record<string, unknown> = {}) => {
    await page.evaluate(([on, lang, opts]) => (window as any).mount(on, lang, opts), [collaboration, locale, options] as const)
    await page.getByText('Opening', { exact: true }).waitFor()
    // Nodes show before React Flow's opening fitView lands: it waits for their measured sizes and then pans through
    // d3-zoom. Wait until the viewport has left the identity transform (these cards never fit at the origin) and held
    // still across two poll ticks, so no test measures or clicks a layout that is about to move. Each tick reads
    // synchronously: awaiting requestAnimationFrame inside the poll stalls on a loaded runner and blows its budget.
    let last = ''
    await expect.poll(async () => {
      const now = await page.evaluate(() => { const element = document.querySelector('.react-flow__viewport'); return element ? getComputedStyle(element).transform : '' })
      const settled = now !== '' && now !== 'none' && now !== 'matrix(1, 0, 0, 1, 0, 0)' && now === last
      last = now
      return settled
    }, { timeout: 10_000, interval: 50 }).toBe(true)
  }
  const comments = () => page.getByRole('complementary', { name: 'Comments' })

  it('renders nothing new in a local project', async () => {
    await mount(false)
    await page.mouse.move(400, 300)
    await page.getByText('Opening', { exact: true }).hover()
    await page.waitForTimeout(250)
    expect(await page.locator('[class*="vis-collab"], .vis-comments-panel').count()).toBe(0)
    expect(await page.getByRole('toolbar', { name: 'Collaborators' }).count()).toBe(0)
    expect(await page.getByText(/Last changed by/).count()).toBe(0)
    expect(await calls()).toEqual([])
  })

  it('shows collaborators, their selection, editing and cursors, and removes them when they leave', async () => {
    await mount(true)
    await page.evaluate(() => {
      const w = window as any
      w.presence('bob', { cursor: { x: 300, y: 330 }, selection: ['n2'], viewport: { x: 650, y: 200, zoom: 1.5 } })
      w.presence('carol', { editing: { nodeId: 'n1' } })
    })
    const strip = page.getByRole('toolbar', { name: 'Collaborators' })
    await strip.getByRole('img', { name: 'You (Alice)' }).waitFor()
    await strip.getByRole('button', { name: "Jump to Bob's view" }).waitFor()
    expect(await strip.getByRole('button', { name: "Carol's location isn't available yet" }).isDisabled()).toBe(true)
    await page.getByText('Carol is editing', { exact: true }).waitFor()
    await page.locator('.vis-collab-tags .vis-collab-tag').filter({ hasText: /^Bob$/ }).waitFor()
    // Bob selects n2, Carol edits n1: one ring each.
    const outline = page.locator('.vis-collab-outline:not(.is-editing)')
    expect(await outline.count()).toBe(1)
    expect(await outline.evaluate(element => getComputedStyle(element).borderTopColor)).not.toBe('')
    // A valid host color wins over the palette.
    expect(await page.locator('.vis-collab-outline.is-editing').evaluate(element => getComputedStyle(element).borderTopColor)).toBe('rgb(77, 208, 225)')
    const cursor = page.locator('.vis-collab-cursor').filter({ hasText: 'Bob' })
    await cursor.waitFor()

    // Bob's outline sits on his selected node.
    const [[nodeBox], [outlineBox]] = await rects('.react-flow__node[data-id="n2"]', '.vis-collab-outline:not(.is-editing)')
    // The ring's inside edge sits 3px outside the node, its 2px border beyond that, on every side.
    expect(outlineBox.x).toBeCloseTo(nodeBox.x - 5, 0)
    expect(outlineBox.y).toBeCloseTo(nodeBox.y - 5, 0)
    expect(outlineBox.width).toBeCloseTo(nodeBox.width + 10, 0)
    expect(outlineBox.height).toBeCloseTo(nodeBox.height + 10, 0)

    // Cursor toggle hides cursors and is remembered per user.
    const toggle = strip.getByRole('button', { name: 'Show collaborator cursors' })
    expect(await toggle.getAttribute('aria-pressed')).toBe('true')
    await toggle.click()
    await cursor.waitFor({ state: 'detached' })
    expect(await page.evaluate(() => localStorage.getItem('vis.collab.cursors.alice'))).toBe('hidden')
    await mount(true)
    expect(await page.getByRole('button', { name: 'Show collaborator cursors' }).getAttribute('aria-pressed')).toBe('false')
    await page.getByRole('button', { name: 'Show collaborator cursors' }).click()
    await page.evaluate(() => (window as any).presence('bob', { cursor: { x: 300, y: 330 }, selection: ['n2'], viewport: { x: 650, y: 200, zoom: 1.5 } }))
    await page.locator('.vis-collab-cursor').filter({ hasText: 'Bob' }).waitFor()

    // Jump: Bob's viewport center lands at the center of ours, at his zoom.
    await page.getByRole('button', { name: "Jump to Bob's view" }).click()
    const pane = (await page.locator('.react-flow').boundingBox())!
    await expect.poll(viewport, { timeout: 3000 }).toEqual({ x: expect.closeTo(pane.width / 2 - 650 * 1.5, 0), y: expect.closeTo(pane.height / 2 - 200 * 1.5, 0), zoom: 1.5 })

    await page.evaluate(() => (window as any).presence('bob', null))
    await page.locator('.vis-collab-cursor').waitFor({ state: 'detached' })
    expect(await page.locator('.vis-collab-tags .vis-collab-tag').filter({ hasText: /^Bob$/ }).count()).toBe(0)
    expect(await page.locator('.vis-collab-outline:not(.is-editing)').count()).toBe(0)
    expect(await strip.getByRole('button', { name: /Bob/ }).count()).toBe(0)
  })

  it('nests rings and lines up name tags when two people select the same node', async () => {
    await mount(true)
    await page.evaluate(() => {
      const w = window as any
      w.presence('bob', { selection: ['n1'] })
      w.presence('carol', { selection: ['n1'] })
    })
    await page.locator('.vis-collab-tag').filter({ hasText: /^Carol$/ }).waitFor()
    const [rings, tags] = await rects('.vis-collab-outline', '.vis-collab-tags .vis-collab-tag')
    expect(rings).toHaveLength(2)
    expect(rings[1].x).toBeCloseTo(rings[0].x - 4, 0)
    expect(rings[1].width).toBeCloseTo(rings[0].width + 8, 0)
    expect(tags).toHaveLength(2)
    expect(tags[1].y).toBeCloseTo(tags[0].y, 0)
    expect(tags[1].x).toBeGreaterThanOrEqual(tags[0].x + tags[0].width)
    // Tags sit above the outer ring, not over the node.
    expect(tags[0].y + tags[0].height).toBeLessThanOrEqual(rings[1].y + 1)
  })

  it('keeps name tags above the card title as the title grows on a zoomed-out canvas', async () => {
    await mount(true)
    await page.evaluate(() => (window as any).presence('bob', { selection: ['n1'] }))
    await page.locator('.vis-collab-tag').filter({ hasText: /^Bob$/ }).waitFor()
    const read = () => page.evaluate(() => {
      const tag = document.querySelector('.vis-collab-tags .vis-collab-tag')!.getBoundingClientRect()
      const label = document.querySelector('.react-flow__node[data-id="n1"] .vis-node-label')!.getBoundingClientRect()
      return { zoom: new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.react-flow__viewport')!).transform).a, gap: label.top - tag.bottom }
    })
    const zooms: number[] = []
    for (let step = 0; step < 12; step++) {
      const { zoom, gap } = await read()
      zooms.push(zoom)
      expect(gap, `zoom ${zoom}`).toBeGreaterThanOrEqual(0)
      expect(gap, `zoom ${zoom}`).toBeLessThanOrEqual(8)
      await page.getByRole('button', { name: 'Zoom out on canvas', exact: true }).click()
      await expect.poll(async () => { const first = (await read()).zoom; await page.waitForTimeout(60); return first < zoom && (await read()).zoom === first }).toBe(true)
    }
    expect(zooms.at(-1)).toBeLessThan(0.2)
  })

  it('paints the collaboration layer above nodes, including a selected one', async () => {
    await mount(true)
    // Select n1 so React Flow elevates it.
    await page.getByText('Opening', { exact: true }).click()
    await expect.poll(() => page.locator('.react-flow__node[data-id="n1"]').getAttribute('class')).toContain('selected')
    // A comment on an open canvas point that happens to lie inside the node.
    await page.evaluate(() => (window as any).hostWrite('comment.create', { anchor: { kind: 'canvas', x: 230, y: 250 }, body: 'Over the card' }, 'bob'))
    const pin = page.getByRole('button', { name: 'Comment thread by Bob (1)' })
    await pin.waitFor()
    const [[box], [node]] = await rects('.vis-collab-pin', '.react-flow__node[data-id="n1"]')
    expect(box.x).toBeGreaterThan(node.x)
    expect(box.y).toBeGreaterThan(node.y)
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest('.vis-collab-pin, .react-flow__node')?.className ?? '', [box.x + box.width / 2, box.y + box.height / 2])
    expect(hit).toContain('vis-collab-pin')
    // The rest of the layer never takes a click from the node under it.
    expect(await page.locator('.vis-collab-layer').evaluate(element => getComputedStyle(element).pointerEvents)).toBe('none')
  })

  it('shares inline editing as presence and clears it when the editor loses focus', async () => {
    await mount(true)
    const editing = async () => (await calls()).filter(([method]) => method === 'presence.update').at(-1)?.[1].editing
    await page.getByText('Opening body', { exact: true }).dblclick()
    const editor = page.getByRole('textbox', { name: 'Text content' })
    await editor.waitFor()
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Text content')
    await expect.poll(editing).toEqual({ nodeId: 'n1' })
    await page.mouse.click(1300, 880)
    await editor.waitFor({ state: 'detached' })
    await expect.poll(editing).toBeNull()
    // Escape removes the focused editor without a focusout; the mark still clears.
    await page.getByText('Opening body', { exact: true }).dblclick()
    await expect.poll(editing).toEqual({ nodeId: 'n1' })
    await page.keyboard.press('Escape')
    await expect.poll(editing).toBeNull()
  })

  it('throttles our own presence to ten updates a second and clears the cursor on leaving the canvas', async () => {
    await mount(true)
    await page.evaluate(() => { (window as any).calls.length = 0 })
    const started = Date.now()
    for (let index = 0; index < 60; index++) await page.mouse.move(300 + index * 5, 300 + (index % 7))
    const elapsed = Date.now() - started
    await page.waitForTimeout(250)
    const updates = (await calls()).filter(([method]) => method === 'presence.update')
    expect(updates.length).toBeGreaterThan(0)
    expect(updates.length).toBeLessThanOrEqual(Math.ceil((elapsed + 250) / 100) + 1)
    expect(updates.at(-1)![1].cursor).toEqual({ x: expect.any(Number), y: expect.any(Number) })
    expect(updates.at(-1)![1].viewport).toEqual({ x: expect.any(Number), y: expect.any(Number), zoom: expect.any(Number) })
    // Leave the canvas for the comments panel area.
    await page.mouse.move(1595, 500)
    await page.locator('.react-flow').dispatchEvent('pointerleave')
    await expect.poll(async () => (await calls()).filter(([method]) => method === 'presence.update').at(-1)![1].cursor).toBeNull()
    // Selecting a node shares the selection.
    await page.getByText('Closing', { exact: true }).click()
    await expect.poll(async () => (await calls()).filter(([method]) => method === 'presence.update').at(-1)![1].selection).toEqual(['n2'])
  })

  it('shows attribution only for host-user writes', async () => {
    await mount(true)
    await page.getByText('Opening', { exact: true }).hover()
    await page.getByText('Last changed by Bob', { exact: true }).waitFor()
    await page.getByText('Agent card', { exact: true }).hover()
    await expect.poll(() => page.getByText(/Last changed by/).count()).toBe(0)
  })

  it('attributes a delegated agent write to the member it acts for, via agent (C019)', async () => {
    await mount(true)
    await page.evaluate(() => (window as any).setNodes((nodes: any[]) => nodes.map(node => node.nodeId === 'n2'
      ? { ...node, slots: [{ ...node.slots[0], writer: { actor: 'agent', userId: 'bob' } }] } : node)))
    await page.getByText('Closing', { exact: true }).hover()
    await page.getByText('Last changed by Bob (via agent)', { exact: true }).waitFor()
  })

  it('marks a comment an agent sent for a member as via agent (C019)', async () => {
    await mount(true)
    await page.evaluate(() => {
      const w = window as any
      const { thread } = w.host.handle('comment.create', { requestId: crypto.randomUUID(), anchor: { kind: 'node', nodeId: 'n1' }, body: 'Drafted by my agent' }, 'bob')
      const marked = { ...thread, comments: thread.comments.map((comment: any) => ({ ...comment, via: 'agent' })) }
      w.store.onCommentChanged({ spaceId: 'space', threadId: thread.threadId, thread: marked })
    })
    await page.getByRole('button', { name: /Comments \(1 open\)/ }).click()
    const meta = comments().locator('.vis-comment-meta')
    await meta.getByText('via agent', { exact: true }).waitFor()
    expect(await meta.getByText('Bob', { exact: true }).count()).toBe(1)
  })

  it('lists agent changes by grant for editors only and reverts one in a click (C019)', async () => {
    const op = (operationId: string, grantId: string, createdAt: number, extra: Record<string, unknown> = {}) => ({ operationId, grantId, ownerUserId: 'bob', createdAt, nodeIds: ['n1'], ...extra })
    await page.evaluate(ops => { (window as any).agentOps = ops }, [
      op('op_3', `mg_${'a'.repeat(22)}aaa1`, 1_700_000_000_000, { description: 'Draft shot list' }),
      op('op_2', `mg_${'b'.repeat(22)}bbb2`, 1_699_999_990_000),
      op('op_1', `mg_${'a'.repeat(22)}aaa1`, 1_699_999_980_000, { nodeIds: ['n1', 'n2'] }),
    ])
    await mount(true, 'en', { permissions: { comment: true, reviewRequest: true, revert: true } })
    await page.getByRole('button', { name: /Comments/ }).first().click()
    await comments().getByText('Agent changes', { exact: true }).click()
    const first = comments().getByRole('region', { name: "Bob's agent · aaa1" })
    await first.getByText('Draft shot list', { exact: true }).waitFor()
    expect(await first.getByText('2 nodes', { exact: true }).count()).toBe(1)
    expect(await comments().getByRole('region', { name: "Bob's agent · bbb2" }).getByText('Opening', { exact: true }).count()).toBe(1)
    await first.getByRole('button', { name: 'Revert Draft shot list' }).click()
    await comments().getByText('Change reverted. Use Undo to bring it back.').waitFor()
    await expect.poll(() => first.getByText('Draft shot list', { exact: true }).count()).toBe(0)
    expect((await calls()).find(([method]) => method === 'canvas.revertOperation')![1]).toEqual({ requestId: expect.stringMatching(/^web-/), operationId: 'op_3' })

    // A conflict explains itself and keeps the row
    await page.evaluate(() => { (window as any).revertConflict = true })
    await first.getByRole('button', { name: 'Revert 2 nodes' }).click()
    await expect.poll(() => page.evaluate(() => (window as any).errors.at(-1))).toMatch(/cannot be reverted automatically/)
    expect(await first.getByText('2 nodes', { exact: true }).count()).toBe(1)
    await page.evaluate(() => { (window as any).revertConflict = false })

    // Viewers and commenters never see the list
    await page.evaluate(() => (window as any).setPermissions({ comment: true, reviewRequest: false, revert: false }))
    await expect.poll(() => comments().getByText('Agent changes', { exact: true }).count()).toBe(0)
  })

  it('shows the first agent history read error and replaces it with the list on Refresh', async () => {
    await page.evaluate(() => {
      const w = window as any
      w.agentOps = [{
        operationId: 'op_1', grantId: 'mg_' + 'a'.repeat(26), ownerUserId: 'bob',
        createdAt: 1_700_000_000_000, nodeIds: ['deleted'],
      }]
    })
    await mount(true, 'en', { permissions: { comment: true, reviewRequest: true, revert: true }, failFirstAgentRead: true })
    await page.getByRole('button', { name: /Comments/ }).first().click()
    await comments().getByText('Agent changes', { exact: true }).click()
    const error = comments().getByText('Action failed: Agent history unavailable', { exact: true })
    await error.waitFor()
    expect(await comments().getByText('Loading agent changes…').count()).toBe(0)
    await comments().getByRole('button', { name: 'Refresh' }).click()
    await comments().getByRole('button', { name: 'Revert 1 node', exact: true }).waitFor()
    expect(await error.count()).toBe(0)
  })

  it('renders comment bodies as plain text, never as HTML', async () => {
    await mount(true)
    await page.evaluate(body => (window as any).hostWrite('comment.create', { anchor: { kind: 'node', nodeId: 'n1' }, body }, 'bob'), XSS)
    await page.getByRole('button', { name: /Comments \(1 open\)/ }).click()
    const body = comments().locator('.vis-comment-body')
    await body.waitFor()
    expect(await body.textContent()).toBe(XSS)
    expect(await comments().locator('img, script').count()).toBe(0)
    expect(await page.locator('#root img[src="x"], #root script').count()).toBe(0)
    expect(await body.evaluate(element => element.childNodes.length === 1 && element.firstChild!.nodeType === Node.TEXT_NODE)).toBe(true)
  })

  it('tints a mention as a text-only span and keeps the rest of a hostile body literal', async () => {
    await mount(true)
    const hostile = `@Alice look ${XSS}`
    await page.evaluate(body => (window as any).hostWrite('comment.create', { anchor: { kind: 'node', nodeId: 'n1' }, body, mentions: ['alice'] }, 'bob'), hostile)
    await page.getByRole('button', { name: /Comments \(1 open\)/ }).click()
    const body = comments().locator('.vis-comment-body')
    await body.waitFor()
    expect(await body.textContent()).toBe(hostile)
    expect(await body.locator('.vis-comment-mention').allTextContents()).toEqual(['@Alice'])
    expect(await page.locator('#root img[src="x"], #root script').count()).toBe(0)
    // Every child is a text node or a span holding only text: nothing was parsed as markup.
    expect(await body.evaluate(element => [...element.childNodes].every(child => child.nodeType === Node.TEXT_NODE
      || (child instanceof HTMLSpanElement && child.childNodes.length === 1 && child.firstChild!.nodeType === Node.TEXT_NODE)))).toBe(true)
  })

  it('places a comment on a node, follows the node, survives deletion and returns on restore', async () => {
    await mount(true)
    await page.getByRole('button', { name: 'Add comment', exact: true }).click()
    await page.getByRole('status').filter({ hasText: 'Click a node' }).waitFor()
    // The placement layer takes the click (that is its job), so click where the node is.
    const target = (await page.getByText('Closing', { exact: true }).boundingBox())!
    await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2)
    const composer = comments().getByRole('combobox', { name: 'Comment' })
    await composer.fill('Tighten this @bo')
    await comments().getByRole('listbox', { name: 'Mention someone' }).getByRole('option', { name: 'Bob' }).click()
    expect(await composer.inputValue()).toBe('Tighten this @Bob ')
    await composer.press('End')
    await composer.pressSequentially('please')
    await comments().getByRole('button', { name: 'Send', exact: true }).click()
    await comments().getByText('Tighten this @Bob please', { exact: true }).waitFor()
    const create = (await calls()).find(([method]) => method === 'comment.create')!
    expect(create[1]).toEqual({ requestId: expect.stringMatching(/^web-/), anchor: { kind: 'node', nodeId: 'n2' }, body: 'Tighten this @Bob please', mentions: ['bob'] })

    const pin = page.getByRole('button', { name: 'Comment thread by Alice (1)' })
    await pin.waitFor()
    const before = (await pin.boundingBox())!
    await page.evaluate(() => (window as any).setNodes((nodes: any[]) => nodes.map(node => node.nodeId === 'n2' ? { ...node, x: node.x + 200, y: node.y + 100, layoutRevision: 2 } : node)))
    await expect.poll(async () => Math.round((await pin.boundingBox())!.x - before.x)).toBeGreaterThan(100)

    await page.evaluate(() => (window as any).setNodes((nodes: any[]) => nodes.filter(node => node.nodeId !== 'n2')))
    await pin.waitFor({ state: 'detached' })
    await comments().getByRole('button', { name: 'Jump to Deleted node' }).waitFor()
    await page.evaluate(() => (window as any).setNodes((nodes: any[]) => [...nodes, { nodeId: 'n2', kind: 'text', format: 'plain', title: 'Closing', x: 520, y: 120, w: 260, h: 160, z: 1, layoutRevision: 3, slots: [] }]))
    await pin.waitFor()
    await comments().getByRole('button', { name: 'Jump to Closing' }).waitFor()
  })

  it('places a comment on an open canvas point and jumps back to it', async () => {
    await mount(true)
    await page.getByRole('button', { name: 'Add comment', exact: true }).click()
    await page.mouse.click(1100, 700)
    await comments().getByRole('combobox', { name: 'Comment' }).fill('Room for a title card')
    await comments().getByRole('button', { name: 'Send', exact: true }).click()
    await comments().getByText('Room for a title card').waitFor()
    const anchor = (await calls()).find(([method]) => method === 'comment.create')![1].anchor
    expect(anchor).toEqual({ kind: 'canvas', x: expect.any(Number), y: expect.any(Number) })
    await page.getByRole('button', { name: 'Comment thread by Alice (1)' }).waitFor()
    await comments().getByRole('button', { name: 'Jump to Canvas location' }).click()
    const pane = (await page.locator('.react-flow').boundingBox())!
    await expect.poll(async () => {
      const v = await viewport()
      return [Math.round(anchor.x * v.zoom + v.x - pane.width / 2), Math.round(anchor.y * v.zoom + v.y - pane.height / 2)]
    }, { timeout: 3000 }).toEqual([0, 0])
  })

  it('replies, edits, deletes with a tombstone, resolves and reopens, keeping drafts on a conflict', async () => {
    await mount(true)
    const threadId = await page.evaluate(() => (window as any).hostWrite('comment.create', { anchor: { kind: 'node', nodeId: 'n1' }, body: 'First pass' }, 'bob'))
    await page.getByRole('button', { name: /Comments \(1 open\)/ }).click()
    const thread = comments().getByRole('article', { name: 'Comments on Opening' })
    await thread.getByRole('button', { name: 'Reply', exact: true }).click()
    await thread.getByRole('combobox', { name: 'Reply' }).fill('Mine')
    await thread.getByRole('button', { name: 'Reply', exact: true }).click()
    await thread.getByText('Mine', { exact: true }).waitFor()
    // Only our own comment offers edit and delete.
    expect(await thread.getByRole('button', { name: 'Edit', exact: true }).count()).toBe(1)

    // Someone else changed the thread: the edit hits a conflict, the draft stays, and a retry succeeds.
    await page.evaluate(() => (window as any).host.refuseOnce('comment.edit', Object.assign(new Error('Revision conflict'), { code: 'revision_conflict', data: { code: 'revision_conflict' } })))
    await thread.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = thread.getByRole('combobox', { name: 'Comment' })
    await editor.fill('Mine, revised')
    await thread.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).errors as string[])).toEqual(['Someone else updated this comment. Your draft is safe. Review the latest version, then save again.'])
    expect(await editor.inputValue()).toBe('Mine, revised')
    const ids = (await calls()).filter(([method]) => method === 'comment.edit').map(([, params]) => params.requestId)
    await thread.getByRole('button', { name: 'Save', exact: true }).click()
    await thread.getByText('Mine, revised', { exact: true }).waitFor()
    const edits = (await calls()).filter(([method]) => method === 'comment.edit')
    expect(edits).toHaveLength(2)
    expect(edits[1]![1].requestId).not.toBe(ids[0])
    expect(edits[1]![1].expectedRevision).toBe(1)
    await thread.getByText('edited', { exact: true }).waitFor()

    // Deleting asks in place first; Cancel keeps the comment and sends nothing.
    await thread.getByRole('button', { name: 'Delete', exact: true }).click()
    const confirmDelete = thread.getByRole('group', { name: 'Delete this comment?' })
    await confirmDelete.getByRole('button', { name: 'Cancel', exact: true }).click()
    await confirmDelete.waitFor({ state: 'detached' })
    expect((await calls()).some(([method]) => method === 'comment.delete')).toBe(false)
    await thread.getByRole('button', { name: 'Delete', exact: true }).click()
    await confirmDelete.getByRole('button', { name: 'Delete', exact: true }).click()
    await thread.getByText('This comment was deleted', { exact: true }).waitFor()
    expect(await thread.locator('.vis-comment').count()).toBe(2)

    // The host refuses another person's comment in the user's language.
    await page.evaluate(() => (window as any).host.refuseOnce('comment.resolve', Object.assign(new Error('x'), { code: 'forbidden', data: { code: 'forbidden', reason: 'cloud.role_forbidden' } })))
    await thread.getByRole('button', { name: 'Resolve', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).errors.at(-1))).toBe('Action failed: Your role in this cloud project does not allow this action')
    await thread.getByRole('button', { name: 'Resolve', exact: true }).click()
    // Resolved threads leave the canvas and move to the Resolved tab.
    await page.getByRole('button', { name: /Comment thread by Bob/ }).waitFor({ state: 'detached' })
    // Resolving keeps the author on the tab they were reading.
    expect(await comments().getByRole('tab', { name: 'Open' }).getAttribute('aria-selected')).toBe('true')
    await comments().getByRole('tab', { name: 'Resolved' }).click()
    const resolved = comments().getByRole('article', { name: 'Comments on Opening' })
    await resolved.getByRole('button', { name: 'Reopen', exact: true }).click()
    await page.getByRole('button', { name: /Comment thread by Bob/ }).waitFor()
    await expect.poll(() => comments().getByRole('article').count()).toBe(0)
    // Opening a thread from its pin shows the tab that holds it.
    await page.getByRole('button', { name: /Comment thread by Bob/ }).click()
    await expect.poll(() => comments().getByRole('tab', { name: 'Open' }).getAttribute('aria-selected')).toBe('true')
    await comments().getByRole('article', { name: 'Comments on Opening' }).waitFor()
    expect(await page.evaluate(id => (window as any).host.threads.get(id).resolvedAt, threadId)).toBeUndefined()
  })

  it('keeps reply and edit drafts across a live resolve and a tab switch', async () => {
    await mount(true)
    const threadId = await page.evaluate(() => (window as any).hostWrite('comment.create', { anchor: { kind: 'node', nodeId: 'n1' }, body: 'First pass' }, 'bob'))
    await page.evaluate(id => (window as any).hostWrite('comment.reply', { threadId: id, body: 'My note' }, 'alice'), threadId)
    await page.getByRole('button', { name: /Comments \(1 open\)/ }).click()
    const thread = comments().getByRole('article', { name: 'Comments on Opening' })
    await thread.getByRole('button', { name: 'Edit', exact: true }).click()
    await thread.getByRole('combobox', { name: 'Comment' }).fill('My note, half rewritten')
    await thread.getByRole('button', { name: 'Reply', exact: true }).click()
    await thread.getByRole('combobox', { name: 'Reply' }).fill('Half a thought')

    // A tab switch unmounts the thread; both drafts come back.
    await comments().getByRole('tab', { name: 'Resolved' }).click()
    await expect.poll(() => comments().getByRole('article').count()).toBe(0)
    await comments().getByRole('tab', { name: 'Open' }).click()
    expect(await thread.getByRole('combobox', { name: 'Reply' }).inputValue()).toBe('Half a thought')
    expect(await thread.getByRole('combobox', { name: 'Comment' }).inputValue()).toBe('My note, half rewritten')

    // Bob resolves the thread while we type: it leaves the Open tab, and the drafts wait on the Resolved one.
    await page.evaluate(id => (window as any).hostWrite('comment.resolve', { threadId: id, expectedRevision: (window as any).host.threads.get(id).revision }, 'bob'), threadId)
    await expect.poll(() => comments().getByRole('article').count()).toBe(0)
    await comments().getByRole('tab', { name: 'Resolved' }).click()
    const resolved = comments().getByRole('article', { name: 'Comments on Opening' })
    expect(await resolved.getByRole('combobox', { name: 'Reply' }).inputValue()).toBe('Half a thought')
    expect(await resolved.getByRole('combobox', { name: 'Comment' }).inputValue()).toBe('My note, half rewritten')
    await resolved.getByRole('button', { name: 'Cancel' }).first().click()
    expect(await page.evaluate(() => (window as any).calls.filter(([method]: [string]) => method === 'comment.reply' || method === 'comment.edit').length)).toBe(0)
  })

  it('shows the latest version next to an edit draft and saves over it only when the author says so', async () => {
    await mount(true)
    const threadId = await page.evaluate(() => (window as any).hostWrite('comment.create', { anchor: { kind: 'node', nodeId: 'n1' }, body: 'Mine' }, 'alice'))
    await page.getByRole('button', { name: /Comments \(1 open\)/ }).click()
    const thread = comments().getByRole('article', { name: 'Comments on Opening' })
    await thread.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = thread.getByRole('combobox', { name: 'Comment' })
    await editor.fill('Mine, my way')
    // The same author saves from another window first.
    const commentId = await page.evaluate(id => (window as any).host.threads.get(id).comments[0].commentId, threadId)
    await page.evaluate(id => (window as any).hostWrite('comment.edit', { commentId: id, body: 'Mine, their way', mentions: [], expectedRevision: 1 }, 'alice'), commentId)
    const latest = thread.getByRole('note', { name: 'Updated by someone else' })
    await latest.getByText('Mine, their way', { exact: true }).waitFor()
    expect(await editor.inputValue()).toBe('Mine, my way')
    // Saving still carries the revision the draft started from, so the host refuses it.
    await thread.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).errors.at(-1))).toBe('Someone else updated this comment. Your draft is safe. Review the latest version, then save again.')
    expect(await editor.inputValue()).toBe('Mine, my way')
    await latest.waitFor()
    await latest.getByRole('button', { name: 'Continue editing (overwrite on save)' }).click()
    await latest.waitFor({ state: 'detached' })
    await thread.getByRole('button', { name: 'Save', exact: true }).click()
    await thread.getByText('Mine, my way', { exact: true }).waitFor()
    const edits = (await calls()).filter(([method]) => method === 'comment.edit').map(([, params]) => params)
    expect(edits.map(params => params.expectedRevision)).toEqual([1, 2])
    expect(edits[1]!.requestId).not.toBe(edits[0]!.requestId)
    expect(edits[1]!.mentions).toEqual([])
  })

  it('filters by mentions and assignments, and runs a review request through answer and withdraw', async () => {
    await mount(true)
    await page.evaluate(() => {
      const w = window as any
      w.hostWrite('comment.create', { anchor: { kind: 'node', nodeId: 'n2' }, body: '@Alice can you check', mentions: ['alice'] }, 'bob')
      w.hostWrite('review.request', { nodeId: 'n1', reviewerIds: ['alice', 'carol'], message: 'Ready for review' }, 'bob')
    })
    await page.getByRole('button', { name: /Comments \(2 open\)/ }).click()
    await comments().getByRole('button', { name: 'Mentions me' }).click()
    await expect.poll(() => comments().getByRole('article').count()).toBe(1)
    await comments().getByText('@Alice can you check').waitFor()
    await comments().getByRole('button', { name: 'Mentions me' }).click()
    await comments().getByRole('button', { name: 'Needs my review' }).click()
    await expect.poll(() => comments().getByRole('article').count()).toBe(1)
    const review = comments().getByRole('article', { name: 'Comments on Opening' })
    await review.getByText('Bob requested a review').waitFor()
    // Status on the canvas pin and in the panel.
    await page.getByRole('button', { name: 'Review request by Bob: Open' }).waitFor()
    await review.locator('.vis-comment-badge.is-open').filter({ hasText: 'Open' }).waitFor()
    const reviewers = review.getByRole('list', { name: 'Reviewers' })
    await expect.poll(() => reviewers.getByText('Pending').count()).toBe(2)
    await review.getByRole('textbox', { name: 'Review note (optional)' }).fill('Looks right')
    await review.getByRole('button', { name: 'Approve', exact: true }).click()
    await reviewers.getByText('Approved').waitFor()
    expect((await calls()).find(([method]) => method === 'review.answer')![1]).toMatchObject({ answer: 'approved', message: 'Looks right' })
    // Carol answers too; the review completes and so leaves "Needs my review".
    await comments().getByRole('button', { name: 'Needs my review' }).click()
    const threadId = await page.evaluate(() => [...(window as any).host.threads.values()].find((thread: any) => thread.review).threadId)
    await page.evaluate(id => (window as any).hostWrite('review.answer', { threadId: id, answer: 'changes_requested' }, 'carol'), threadId)
    await reviewers.getByText('Changes requested').waitFor()
    await page.getByRole('button', { name: 'Review request by Bob: Complete' }).waitFor()
    await review.locator('.vis-comment-badge.is-complete').waitFor()
    await comments().getByRole('button', { name: 'Needs my review' }).click()
    await expect.poll(() => comments().getByRole('article').count()).toBe(0)
    await comments().getByRole('button', { name: 'Needs my review' }).click()

    // Our own request: pick reviewers, send, then withdraw.
    await page.locator('.react-flow__node[data-id="n2"]').getByText('Closing', { exact: true }).click()
    await comments().getByRole('button', { name: 'Request review', exact: true }).click()
    const form = comments().getByRole('region', { name: 'Request review' })
    expect(await form.getByRole('button', { name: 'Request review' }).isDisabled()).toBe(true)
    await form.getByRole('checkbox', { name: 'Bob' }).check()
    await form.getByRole('textbox', { name: 'Message (optional)' }).fill('Second opinion')
    await form.getByRole('button', { name: 'Request review' }).click()
    const request = (await calls()).find(([method]) => method === 'review.request')![1]
    expect(request).toEqual({ requestId: expect.stringMatching(/^web-/), nodeId: 'n2', reviewerIds: ['bob'], message: 'Second opinion' })
    const mine = comments().getByRole('article', { name: 'Comments on Closing' }).filter({ hasText: 'Alice requested a review' })
    await mine.getByRole('button', { name: 'Withdraw request' }).click()
    expect((await calls()).some(([method]) => method === 'review.withdraw')).toBe(false)
    await mine.getByRole('group', { name: 'Withdraw this review request?' }).getByRole('button', { name: 'Withdraw request' }).click()
    await mine.locator('.vis-comment-badge.is-withdrawn').waitFor()
    expect((await calls()).find(([method]) => method === 'review.withdraw')![1]).toMatchObject({ expectedRevision: 1 })
  })

  it('speaks Chinese, including former members and deleted nodes', async () => {
    await mount(true, 'zh-CN')
    await page.evaluate(() => (window as any).hostWrite('comment.create', { anchor: { kind: 'node', nodeId: 'gone' }, body: '旧节点上的评论' }, 'ghost'))
    await page.getByRole('button', { name: /评论（1 条未解决）/ }).click()
    const panel = page.getByRole('complementary', { name: '评论' })
    await panel.getByText('前成员', { exact: true }).waitFor()
    await panel.getByRole('button', { name: '跳到 已删除节点' }).waitFor()
    expect(await panel.getByText('ghost').count()).toBe(0)
  })

  describe('hosted deep links and permissions (W4)', () => {
    const reports = () => page.evaluate(() => (window as any).reports as { threadId: string | null; review: boolean }[])
    const create = (body: string, nodeId = 'n1') => page.evaluate(([text, id]) => (window as any).hostWrite('comment.create', { anchor: { kind: 'node', nodeId: id }, body: text }, 'bob'), [body, nodeId] as const)

    it('keeps an unsent comment when the page switches to the review list', async () => {
      await mount(true)
      await create('First pass')
      await page.getByRole('button', { name: /Comments \(1 open\)/ }).click()
      await comments().getByRole('button', { name: 'New comment' }).click()
      await comments().getByRole('combobox', { name: 'Comment' }).fill('Not sent yet')
      await page.evaluate(() => (window as any).setTarget({ threadId: null, review: true }))
      await expect.poll(() => comments().getByRole('button', { name: 'Needs my review' }).getAttribute('aria-pressed')).toBe('true')
      expect(await comments().getByRole('combobox', { name: 'Comment' }).inputValue()).toBe('Not sent yet')
    })

    it('opens a thread link with its review flag and reports only that, never the flag dropped', async () => {
      await mount(true)
      const threadId = await create('First pass')
      await page.evaluate(() => { (window as any).reports.length = 0 })
      await page.evaluate(id => (window as any).setTarget({ threadId: id, review: true }), threadId)
      await comments().getByRole('article', { name: 'Comments on Opening' }).waitFor()
      await page.waitForTimeout(200)
      // Applying the link may echo it (the child drops echoes); it never reports the thread without its review flag.
      expect(await reports()).toEqual([{ threadId, review: true }])
    })

    it('switches a cold-loaded link to a resolved thread to the Resolved tab once the list arrives, then leaves the tabs alone', async () => {
      await mount(true, 'en', { delayList: true })
      const threadId = await page.evaluate(() => {
        const w = window as any
        const { thread } = w.host.handle('comment.create', { requestId: crypto.randomUUID(), anchor: { kind: 'node', nodeId: 'n1' }, body: 'Settled already' }, 'bob')
        w.host.handle('comment.resolve', { requestId: crypto.randomUUID(), threadId: thread.threadId, expectedRevision: thread.revision }, 'bob')
        return thread.threadId as string
      })
      await page.evaluate(id => (window as any).setTarget({ threadId: id, review: false }), threadId)
      await comments().waitFor()
      expect(await comments().getByText('Settled already').count()).toBe(0)
      await page.evaluate(() => (window as any).releaseList())
      await comments().getByText('Settled already').waitFor()
      expect(await comments().getByRole('tab', { name: 'Resolved' }).getAttribute('aria-selected')).toBe('true')
      await comments().getByRole('tab', { name: 'Open' }).click()
      await page.waitForTimeout(200)
      expect(await comments().getByRole('tab', { name: 'Open' }).getAttribute('aria-selected')).toBe('true')
    })

    it('shows read-only roles no composers, and takes them away on a live downgrade', async () => {
      await mount(true, 'en', { permissions: { comment: true, reviewRequest: true } })
      await create('First pass')
      await page.getByRole('button', { name: /Comments \(1 open\)/ }).click()
      const thread = comments().getByRole('article', { name: 'Comments on Opening' })
      await thread.getByRole('button', { name: 'Reply', exact: true }).waitFor()
      expect(await comments().getByRole('button', { name: 'New comment' }).count()).toBe(1)
      await page.evaluate(() => (window as any).setPermissions({ comment: false, reviewRequest: false }))
      await expect.poll(() => comments().getByRole('button', { name: 'New comment' }).count()).toBe(0)
      expect(await comments().getByRole('button', { name: 'Request review' }).count()).toBe(0)
      expect(await thread.getByRole('button', { name: 'Reply', exact: true }).count()).toBe(0)
      expect(await thread.getByRole('button', { name: 'Resolve' }).count()).toBe(0)
      // The thread itself stays readable.
      await thread.getByText('First pass').waitFor()
    })

    it('closes an edit in progress on a live downgrade, and brings its draft back with the right', async () => {
      await mount(true, 'en', { permissions: { comment: true, reviewRequest: true } })
      await create('First pass')
      await page.getByRole('button', { name: /Comments \(1 open\)/ }).click()
      const thread = comments().getByRole('article', { name: 'Comments on Opening' })
      await thread.getByRole('button', { name: 'Reply', exact: true }).click()
      await thread.getByRole('combobox', { name: 'Reply' }).fill('Mine')
      await thread.getByRole('button', { name: 'Reply', exact: true }).click()
      await thread.getByText('Mine', { exact: true }).waitFor()
      await thread.getByRole('button', { name: 'Edit', exact: true }).click()
      await thread.getByRole('combobox', { name: 'Comment' }).fill('Mine, half revised')
      await page.evaluate(() => (window as any).setPermissions({ comment: false, reviewRequest: false }))
      await expect.poll(() => thread.getByRole('button', { name: 'Save', exact: true }).count()).toBe(0)
      expect(await thread.getByRole('combobox', { name: 'Comment' }).count()).toBe(0)
      await thread.getByText('Mine', { exact: true }).waitFor()
      await page.evaluate(() => (window as any).setPermissions({ comment: true, reviewRequest: true }))
      await expect.poll(() => thread.getByRole('combobox', { name: 'Comment' }).inputValue()).toBe('Mine, half revised')
    })

    it('reopens the same resolved thread after a detour through the review list', async () => {
      await mount(true)
      const threadId = await create('Settled already')
      await page.evaluate(id => (window as any).hostWrite('comment.resolve', { threadId: id, expectedRevision: 1 }, 'bob'), threadId)
      await page.evaluate(id => (window as any).setTarget({ threadId: id, review: false }), threadId)
      await comments().getByText('Settled already').waitFor()
      await page.evaluate(() => (window as any).setTarget({ threadId: null, review: true }))
      await expect.poll(() => comments().getByRole('button', { name: 'Needs my review' }).getAttribute('aria-pressed')).toBe('true')
      await comments().getByRole('tab', { name: 'Open' }).click()
      await page.evaluate(id => (window as any).setTarget({ threadId: id, review: false }), threadId)
      await expect.poll(() => comments().getByRole('tab', { name: 'Resolved' }).getAttribute('aria-selected')).toBe('true')
      await comments().getByText('Settled already').waitFor()
    })

    const timed = async (options: Record<string, unknown>) => {
      await mount(true, 'en', options)
      await page.evaluate(() => {
        const cut = { nodeId: 'cut', kind: 'timeline', title: 'Rough cut', x: 520, y: 420, w: 260, h: 160, z: 1, layoutRevision: 1,
          slots: [{ slotId: 'cut-main', slotKey: 'main', contentType: 'timeline', revision: 1, content: { type: 'timeline', doc: { version: 1, tracks: [] } } }] }
        ;(window as any).setNodes((nodes: unknown[]) => [...nodes, cut])
        const write = (window as any).hostWrite
        write('comment.create', { anchor: { kind: 'node', nodeId: 'cut', slotId: 'cut-main', timeMs: 4070 }, body: 'Hold here' }, 'bob')
        write('comment.create', { anchor: { kind: 'node', nodeId: 'cut', slotId: 'cut-main', range: { startMs: 1000, endMs: 2500 } }, body: 'Too fast' }, 'bob')
        write('comment.create', { anchor: { kind: 'node', nodeId: 'cut' }, body: 'Whole cut' }, 'bob')
      })
      await page.getByRole('button', { name: /Comments \(3 open\)/ }).click()
    }

    it('shows the time of a timed comment and opens the timeline there, with no way to make one', async () => {
      const opened = () => page.evaluate(() => (window as any).opened)
      await timed({ openTimeline: true })
      await comments().getByRole('article', { name: 'Comments on Rough cut · 00:04.070' }).getByText('Hold here').waitFor()
      await comments().getByRole('button', { name: 'Jump to Rough cut · 00:04.070' }).click()
      await comments().getByRole('button', { name: 'Jump to Rough cut · 00:01.000 – 00:02.500' }).click()
      expect(await opened()).toEqual([['cut', 4070], ['cut', 1000]])
      // An untimed comment still goes to the canvas
      await comments().getByRole('button', { name: 'Jump to Rough cut', exact: true }).click()
      expect(await opened()).toHaveLength(2)
      // New comments carry no time: a host that predates timed anchors would refuse them
      await page.locator('.react-flow__node[data-id="cut"]').click()
      await comments().getByRole('button', { name: 'New comment' }).click()
      await comments().getByRole('combobox', { name: 'Comment' }).fill('Plain')
      await comments().getByRole('button', { name: 'Send', exact: true }).click()
      await comments().getByText('Plain', { exact: true }).waitFor()
      const anchor = (await calls()).find(([method]) => method === 'comment.create')![1].anchor
      expect(Object.keys(anchor).filter(key => key === 'timeMs' || key === 'range')).toEqual([])
    })

    it('jumps to the node of a timed comment where no editor can open', async () => {
      await timed({})
      await comments().getByRole('button', { name: 'Jump to Rough cut · 00:04.070' }).click()
      expect(await page.evaluate(() => (window as any).opened)).toEqual([])
    })
  })
})
