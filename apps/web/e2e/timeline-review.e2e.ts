import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, NodeView, TimelineDoc, TimelineProposalView } from '@vis/protocol'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0058 1.3 against a real studiod, the vis MCP and a fake Codex (no model, no paid provider): an Agent's direct write
// to the author's cut is refused, its proposal is reviewed with rendered before/after sheets and accepted in one undo
// step, stale proposals and dirty drafts are confirmed explicitly, and Undo Agent edit removes or restores Agent work.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'apps/cli/dist/vis.mjs')
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
// Contact sheets label tiles with the bundled UI font (`pnpm fonts:fetch`)
const ready = hasFfmpeg && existsSync(chromePath()) && existsSync(cli) && existsSync(join(root, 'resources/fonts/files/noto-sans-sc.otf')) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-0058-review')
const rid = () => crypto.randomUUID()

let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let sessionId: string
const errors: string[] = []
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: rid(), ops })
const timeline = async (title: string) => (await nodes()).find(node => node.kind === 'timeline' && node.title === title)
const main = (node: NodeView) => node.slots.find(slot => slot.slotKey === 'main')!
const clipTitles = async (title: string) => {
  const node = await timeline(title)
  if (!node) return null
  const content = main(node).content
  if (content.type !== 'timeline') throw new Error('Expected a timeline document')
  const all = await nodes()
  return content.doc.tracks[0]!.clips.map(clip => all.find(candidate => candidate.nodeId === clip.source.nodeId)?.title)
}
const revision = async (title: string) => main((await timeline(title))!).revision
const openProposals = async (): Promise<TimelineProposalView[]> => (await admin.call('timeline.proposal.list', { open: true })).proposals

/** One fake Codex turn; resolves with its reply once the turn has ended */
async function turn(line: string, prefix: string): Promise<string> {
  const replies = async () => (await admin.call('session.getTranscript', { sessionId })).items
    .filter(item => item.kind === 'assistant_text').map(item => String(item.payload.text))
  // Only a reply this turn adds counts, never an earlier turn's with the same prefix
  const before = (await replies()).length
  await admin.call('session.sendMessage', { requestId: rid(), sessionId, text: line, refs: [] })
  let reply = ''
  await expect.poll(async () => {
    reply = (await replies()).slice(before).find(text => text.startsWith(prefix)) ?? ''
    return reply
  }, { timeout: 30_000 }).not.toBe('')
  await expect.poll(async () => (await admin.call('session.list')).sessions.find(session => session.sessionId === sessionId)?.activeTurnId, { timeout: 15_000 }).toBeNull()
  return reply
}

async function openEditor(title: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
  await page.getByRole('region', { name: new RegExp(`^Timeline ${title},`) }).getByText(/clips? · /).click()
  await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
  const editor = page.getByRole('dialog', { name: title, exact: true })
  await editor.waitFor()
  return editor
}

async function closeEditor(editor: Locator) {
  await editor.getByRole('button', { name: 'Close editor', exact: true }).click()
  await editor.waitFor({ state: 'detached' })
}

/** Author edit inside the editor, then a second client's save: the open draft is now in conflict, so it is dirty */
async function dirtyDraft(editor: Locator, title: string, clip: string) {
  const before = await revision(title)
  await editor.getByRole('group', { name: 'Video', exact: true }).getByRole('button', { name: new RegExp(`^${clip},`) }).click()
  await page.keyboard.press('Delete')
  await expect.poll(() => revision(title)).toBe(before + 1)
  const node = (await timeline(title))!
  const slot = main(node)
  if (slot.content.type !== 'timeline') throw new Error('Expected a timeline document')
  const doc: TimelineDoc = structuredClone(slot.content.doc)
  doc.tracks[0]!.name = 'Second client'
  await apply([{ op: 'timeline.set', slotId: slot.slotId, expectedRevision: slot.revision, doc }])
  await expect.poll(() => editor.getByRole('status').allTextContents()).toContain('Conflict')
}

const imagesLoaded = (scope: Locator) => scope.getByRole('img').evaluateAll(images => images.map(image => {
  const element = image as HTMLImageElement
  return new URL(element.src).pathname.startsWith('/local-images/') && element.complete && element.naturalWidth > 0
}))

describe.skipIf(!ready)('Timeline review of Agent edits (RFC 0058 1.3)', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-timeline-review-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'timeline-review-e2e', secretStore: createMemorySecretStore(), providers: [], defaults: {},
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-timeline-review-agent.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) } })
    const spaceId = daemon.spaces.create('Timeline review').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const space = daemon.spaces.get(spaceId)!
    const ops: CanvasOp[] = []
    for (const [index, color] of ['Red', 'Blue', 'Green'].entries()) {
      const file = join(dir, `${color}.webm`)
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color.toLowerCase()}:size=160x90:rate=30:duration=2`, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p', file], { shell: false, windowsHide: true })
      const assetVersionId = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(file), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 2000, fps: 30 }).assetVersionId
      ops.push({ op: 'node.create', tempId: color, kind: 'video', title: `${color} shot`, x: 40, y: 40 + index * 180, content: { assetVersionId } })
    }
    await apply(ops)
    sessionId = (await admin.call('session.create', { requestId: rid(), title: 'Timeline partner', agentKind: 'codex' })).sessionId
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('listitem', { name: /^Timeline partner,/ }).click()
  }, 60_000)
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await page.screenshot({ path: join(screenshots, `failure-${task.name.replaceAll(/[^a-z0-9]+/gi, '-')}.png`), animations: 'disabled' })
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    if (dir) removeTempDir(dir)
  })

  it('refuses a direct write to the author cut, shows before/after sheets and accepts the proposal in one undo step', async () => {
    await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Review cut', x: 900, y: 500, content: { timelineFrom: (await nodes()).filter(node => node.kind === 'video').sort((a, b) => a.y - b.y).map(node => node.nodeId) } }])
    const base = await revision('Review cut')
    const reply = await turn('timeline-review propose {"title":"Review cut","summary":"Drop the green shot"}', 'Proposed ')
    expect(reply).toContain('after timeline.review_required with reviewRequired author_edited')
    expect(await clipTitles('Review cut')).toEqual(['Red shot', 'Blue shot', 'Green shot'])
    expect(await revision('Review cut')).toBe(base)

    const card = page.getByRole('article', { name: 'Timeline proposal: Drop the green shot', exact: true })
    await card.getByText('Pending', { exact: true }).waitFor()
    // The sheets are real renders behind opaque handles, never paths
    await expect.poll(() => imagesLoaded(card), { timeout: 45_000 }).toEqual([true, true])
    expect(await card.getByRole('img').evaluateAll(images => images.map(image => image.getAttribute('alt')))).toEqual(['Before frames', 'Proposed frames'])
    await page.screenshot({ path: join(screenshots, 'session-card.png'), animations: 'disabled' })

    await card.getByRole('button', { name: 'Review…', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Review cut', exact: true })
    const banner = editor.getByRole('region', { name: 'Review', exact: true })
    const lane = editor.getByRole('group', { name: 'Video', exact: true })
    await expect.poll(() => banner.getByRole('status').textContent()).toBe('Viewing the proposal (B): Drop the green shot')
    await expect.poll(() => lane.getByRole('button', { name: / shot,/ }).count()).toBe(2)
    await banner.getByRole('button', { name: 'Current timeline (A)', exact: true }).click()
    await expect.poll(() => lane.getByRole('button', { name: / shot,/ }).count()).toBe(3)
    await page.screenshot({ path: join(screenshots, 'editor-compare.png'), animations: 'disabled' })
    await banner.getByRole('button', { name: 'Accept', exact: true }).click()
    await editor.getByText('Proposal accepted. Press Ctrl+Z on the canvas to undo it.', { exact: true }).waitFor()
    await expect.poll(() => clipTitles('Review cut')).toEqual(['Red shot', 'Blue shot'])
    expect(await revision('Review cut')).toBe(base + 1)
    expect(await openProposals()).toEqual([])
    await expect.poll(() => editor.getByRole('status').allTextContents()).toContain('Saved')
    await closeEditor(editor)
    await card.waitFor({ state: 'detached' })

    // Accept was one author write: one Ctrl+Z brings the base cut back
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => clipTitles('Review cut')).toEqual(['Red shot', 'Blue shot', 'Green shot'])
    expect(errors).toEqual([])
  }, 120_000)

  it('guards a dirty draft, confirms a stale overwrite and asks again when the timeline moves before the write', async () => {
    await turn('timeline-review propose {"title":"Review cut","summary":"Drop the last shot again"}', 'Proposed ')
    const editor = await openEditor('Review cut')
    await dirtyDraft(editor, 'Review cut', 'Blue shot')
    const toggle = editor.getByRole('button', { name: 'Review', exact: true })
    const panel = editor.getByRole('dialog', { name: 'Agent proposals and edits to this timeline', exact: true })
    const row = panel.getByRole('listitem', { name: 'Drop the last shot again', exact: true })
    const guard = editor.getByRole('alertdialog', { name: 'You have unsaved changes', exact: true })
    const banner = editor.getByRole('region', { name: 'Review', exact: true })
    await toggle.click()
    await row.getByText('Stale', { exact: true }).waitFor()
    await row.getByRole('button', { name: 'Review…', exact: true }).click()
    // Saving cannot settle a conflict, so the review pauses and the draft's own conflict choice stays with the author
    await guard.getByRole('button', { name: 'Save my changes first', exact: true }).click()
    await editor.getByText('Saving your changes hit a conflict, so the review is paused. Resolve the conflict first.', { exact: true }).waitFor()
    expect(await banner.count()).toBe(0)

    await toggle.click()
    await row.getByRole('button', { name: 'Review…', exact: true }).click()
    await guard.getByRole('button', { name: 'Discard my changes', exact: true }).click()
    await banner.getByText('Stale', { exact: true }).waitFor()
    const current = await revision('Review cut')
    await banner.getByText(`the timeline is now at revision ${current}`, { exact: false }).waitFor()
    await banner.getByRole('button', { name: 'Accept and replace the current cut…', exact: true }).click()
    const confirm = editor.getByRole('alertdialog', { name: 'Replace the current cut?', exact: true })
    await confirm.waitFor()
    await page.screenshot({ path: join(screenshots, 'stale-confirm.png'), animations: 'disabled' })
    // A second client saves after the author confirmed what they saw: the write is refused and the author asked again
    const node = (await timeline('Review cut'))!
    const slot = main(node)
    if (slot.content.type !== 'timeline') throw new Error('Expected a timeline document')
    await apply([{ op: 'timeline.set', slotId: slot.slotId, expectedRevision: slot.revision, doc: { ...slot.content.doc, tracks: [{ ...slot.content.doc.tracks[0]!, name: 'Third client' }, ...slot.content.doc.tracks.slice(1)] } }])
    await confirm.getByRole('button', { name: 'Replace current cut', exact: true }).click()
    await editor.getByText('The timeline changed while you were reviewing. Check again, then confirm.', { exact: true }).waitFor()
    await banner.getByText(`the timeline is now at revision ${current + 1}`, { exact: false }).waitFor()
    expect(await clipTitles('Review cut')).toEqual(['Red shot', 'Green shot'])

    await banner.getByRole('button', { name: 'Accept and replace the current cut…', exact: true }).click()
    await confirm.getByRole('button', { name: 'Replace current cut', exact: true }).click()
    await editor.getByText('Proposal accepted. Press Ctrl+Z on the canvas to undo it.', { exact: true }).waitFor()
    await expect.poll(() => clipTitles('Review cut')).toEqual(['Red shot', 'Blue shot'])
    expect(await revision('Review cut')).toBe(current + 2)
    await expect.poll(() => editor.getByRole('status').allTextContents()).toContain('Saved')
    await closeEditor(editor)
    expect(errors).toEqual([])
  }, 120_000)

  it('rejects a proposal from the session card without changing the timeline', async () => {
    const before = await revision('Review cut')
    await turn('timeline-review propose {"title":"Review cut","summary":"Try a shorter cut"}', 'Proposed ')
    const card = page.getByRole('article', { name: 'Timeline proposal: Try a shorter cut', exact: true })
    await card.getByRole('button', { name: 'Reject', exact: true }).click()
    await card.waitFor({ state: 'detached' })
    expect(await openProposals()).toEqual([])
    expect(await revision('Review cut')).toBe(before)
    expect(errors).toEqual([])
  }, 60_000)

  it('removes an Agent-created timeline from the session card and restores it with one Ctrl+Z', async () => {
    const reply = await turn('timeline-review create {"title":"Agent draft","sources":["Red shot","Blue shot"]}', 'Created ')
    const nodeId = reply.slice('Created '.length)
    const card = page.getByRole('article', { name: 'Agent timeline edit: Agent draft', exact: true })
    await card.getByText('New', { exact: true }).waitFor()
    await card.getByRole('button', { name: 'Remove Agent timeline…', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Agent draft', exact: true })
    const confirm = editor.getByRole('alertdialog', { name: 'Remove the Agent timeline?', exact: true })
    await confirm.getByText('An Agent created this timeline and you have not edited it. Undoing removes it from the canvas.', { exact: true }).waitFor()
    await confirm.getByRole('button', { name: 'Remove timeline', exact: true }).click()
    await editor.waitFor({ state: 'detached' })
    await expect.poll(async () => (await nodes()).some(node => node.nodeId === nodeId)).toBe(false)
    await card.waitFor({ state: 'detached' })
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(async () => (await nodes()).some(node => node.nodeId === nodeId)).toBe(true)
    expect(await clipTitles('Agent draft')).toEqual(['Red shot', 'Blue shot'])
    expect(errors).toEqual([])
  }, 90_000)

  it('undoes a direct Agent edit from slot history behind the draft guard, discarding later revisions explicitly', async () => {
    await turn('timeline-review create {"title":"Agent cut","sources":["Red shot","Blue shot","Green shot"]}', 'Created ')
    await turn('timeline-review direct {"title":"Agent cut"}', 'Edited ')
    expect(await clipTitles('Agent cut')).toEqual(['Red shot', 'Blue shot'])
    const card = page.getByRole('article', { name: 'Agent timeline edit: Agent cut', exact: true })
    await card.getByText('Revision 2', { exact: true }).waitFor()
    await expect.poll(() => imagesLoaded(card), { timeout: 45_000 }).toEqual([true, true])

    const editor = await openEditor('Agent cut')
    await dirtyDraft(editor, 'Agent cut', 'Blue shot')
    await editor.getByRole('button', { name: 'Review', exact: true }).click()
    const panel = editor.getByRole('dialog', { name: 'Agent proposals and edits to this timeline', exact: true })
    // The creation crossed an author cut once the author saved, so only the later edit can be undone
    await panel.getByRole('listitem', { name: 'Revision 1', exact: true }).getByText('Edited by you, so it can’t be removed', { exact: true }).waitFor()
    const row = panel.getByRole('listitem', { name: 'Revision 2', exact: true })
    await row.getByText('From Timeline partner · 2 later revisions', { exact: true }).waitFor()
    await row.getByRole('button', { name: 'Undo Agent edit…', exact: true }).click()
    await editor.getByRole('alertdialog', { name: 'You have unsaved changes', exact: true }).getByRole('button', { name: 'Discard my changes', exact: true }).click()
    const confirm = editor.getByRole('alertdialog', { name: 'Undo the Agent edit?', exact: true })
    await confirm.getByText('2 later revisions exist after this edit; undoing discards them too.', { exact: true }).waitFor()
    const before = await revision('Agent cut')
    await confirm.getByRole('button', { name: 'Undo Agent edit', exact: true }).click()
    await editor.getByText('Agent edit undone. Press Ctrl+Z on the canvas to bring it back.', { exact: true }).waitFor()
    await expect.poll(() => clipTitles('Agent cut')).toEqual(['Red shot', 'Blue shot', 'Green shot'])
    expect(await revision('Agent cut')).toBe(before + 1)
    await expect.poll(() => editor.getByRole('status').allTextContents()).toContain('Saved')
    await editor.getByRole('button', { name: 'Review', exact: true }).click()
    await panel.getByRole('listitem', { name: 'Revision 2', exact: true }).getByText('Already undone', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await closeEditor(editor)
    await card.getByText('Already undone', { exact: true }).waitFor()
    // The backend remembers the closed card, because browser storage is lost when the web port changes
    await card.getByRole('button', { name: 'Hide card (keeps the edit)', exact: true }).hover()
    await page.screenshot({ path: join(screenshots, 'edit-card-hide.png'), animations: 'disabled' })
    await card.getByRole('button', { name: 'Hide card (keeps the edit)', exact: true }).click()
    await card.waitFor({ state: 'detached' })
    expect(await admin.call('timeline.agentEdits', {})).toMatchObject({ edits: expect.arrayContaining([expect.objectContaining({ hidden: true })]) })

    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => clipTitles('Agent cut')).toEqual(['Red shot'])
    expect(errors).toEqual([])
  }, 150_000)
})
