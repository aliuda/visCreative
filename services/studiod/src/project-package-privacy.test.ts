import { describe, expect, it } from 'vitest'
import { createAssetStore } from '@vis/assets'
import { createCanvasService, readNodes } from '@vis/canvas-core'
import { eq, openSpaceDb, spaceSchema as s } from '@vis/storage'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExportWarning } from '@vis/protocol'
import { scanProjectForExport, scanText, strings } from './project-package-privacy'
import { createTimelineSnapshotService } from './timeline-snapshots'

// Synthetic credentials are assembled at run time so the repository never holds a key-shaped literal.
const openAiLike = ['sk', 'proj4f7Q9xZ2LmN8vB3kR6tY1wPa'].join('-')
const awsLike = ['AK', 'IA', 'Q7RT2XK4MNB8ZP3W'].join('')
const githubLike = ['ghp', '4fT9xQ2mZ7LkN8vB3jR6tY1wP5sD0aE2cH9u'].join('_')
const randomToken = 'Zq8xL2mN9vB4kR7tY1wP5sD3fG6hJ0aEuC'

describe('export privacy checklist (RFC 0054)', () => {
  it.each([
    ['a Windows path', 'Footage lives in C:\\Users\\alice\\Videos\\take3.mov for now', 'path', 'C:\\Users\\alice\\Videos\\take3.mov'],
    ['a Windows path with forward slashes', 'Footage lives in D:/Footage/take3.mov for now', 'path', 'D:/Footage/take3.mov'],
    ['a UNC share', 'see \\\\nas\\shared\\project\\cut.mp4', 'path', '\\\\nas\\shared\\project\\cut.mp4'],
    ['a POSIX home path', 'render from /home/alice/renders/final.mp4 tomorrow', 'path', '/home/alice/renders/final.mp4'],
    ['a macOS path', 'Exported to /Users/alice/Desktop/board.png', 'path', '/Users/alice/Desktop/board.png'],
    ['a home shorthand', 'notes in ~/drafts/scene-2.txt', 'path', '~/drafts/scene-2.txt'],
    ['an email address', 'Send notes to me@example.com please', 'email', 'm…@example.com'],
  ] as const)('flags %s', (_name, text, kind, excerpt) => {
    expect(scanText(text)).toEqual([{ kind, excerpt }])
  })

  it.each([
    ['an sk- key', openAiLike],
    ['an AKIA access key', awsLike],
    ['a ghp_ token', githubLike],
    ['a long random token', randomToken],
  ])('flags %s without returning it', (_name, secret) => {
    const findings = scanText(`token: ${secret} end`)
    expect(findings).toEqual([{ kind: 'secret_like', excerpt: `${secret.slice(0, 4)}… (${secret.length})` }])
    expect(findings[0]!.excerpt).not.toContain(secret.slice(4, 12))
  })

  it('keeps an address with a very long domain within the excerpt limit', () => {
    const address = `me@${'sub.'.repeat(40)}example.com`
    const [finding] = scanText(`write to ${address}`)
    expect(finding!.kind).toBe('email')
    expect(ExportWarning.shape.excerpt.safeParse(finding!.excerpt).success).toBe(true)
    expect(finding!.excerpt).toMatch(/^m…@sub\./)
    expect(finding!.excerpt).toMatch(/example\.com$/)
  })

  it('walks documents only to a bounded depth', () => {
    let deep: unknown = 'bottom me@example.com'
    for (let i = 0; i < 10_000; i++) deep = [deep]
    expect([...strings(deep)]).toEqual([])
    expect([...strings({ a: [{ b: 'near me@example.com' }] })]).toEqual(['near me@example.com'])
  })

  it('stays quiet on ordinary prose, URLs and digests', () => {
    expect(scanText('The hero walks to the lighthouse at dawn.')).toEqual([])
    expect(scanText('Reference: https://example.com/home/gallery/item and ./assets/a.png')).toEqual([])
    expect(scanText('sha256 4c1c7d3e9a0b5f6e2d8c7b1a3f5e9d0c2b4a6f8e1d3c5b7a9f0e2d4c6b8a0f1e')).toEqual([])
  })

  it('lists warnings per place, marks history-only matches, and counts what moves and stays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-privacy-'))
    const db = openSpaceDb(join(dir, 'space.db'))
    try {
      const assets = createAssetStore({ blobsDir: join(dir, 'blobs') })
      const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
      const font = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('font bytes')), kind: 'font', mime: 'font/ttf', origin: 'import', fontFamily: 'Package Sans' })
      db.update(s.assets).set({ displayName: 'Brand font' }).where(eq(s.assets.id, font.assetId)).run()
      const user = { kind: 'user' } as const
      const { text } = canvas.apply(user, { requestId: 'p1', ops: [{ op: 'node.create', tempId: 'text', kind: 'text', x: 0, y: 0, w: 100, h: 100, title: 'Notes', content: { text: `old key ${openAiLike}` } }] }).idMap
      const slot = readNodes(db, [text!])[0]!.slots[0]!
      canvas.apply(user, { requestId: 'p2', ops: [{ op: 'slot.setText', slotId: slot.slotId, body: 'mail me@example.com', expectedRevision: 1 }] })
      canvas.apply(user, { requestId: 'p3', ops: [{ op: 'node.create', tempId: 'tl', kind: 'timeline', x: 200, y: 0, w: 100, h: 100 }] })
      const timeline = readNodes(db).find(node => node.kind === 'timeline')!.slots[0]!
      canvas.apply(user, { requestId: 'p4', ops: [{ op: 'timeline.set', slotId: timeline.slotId, expectedRevision: timeline.revision, doc: { version: 1, tracks: [], textTracks: [{ id: 't', hidden: false, clips: [{ id: 'c', startMs: 0, durationMs: 1000, text: 'C:\\Users\\alice\\cap.txt', style: { preset: 'subtitle', font: { assetVersionId: font.assetVersionId } }, fadeInMs: 0, fadeOutMs: 0 }] }] } }] })
      const { frame } = canvas.apply(user, { requestId: 'p5', ops: [{ op: 'frame.create', tempId: 'frame', x: 2000, y: 2000, w: 400, h: 300, title: 'From /home/alice/boards' }] }).idMap
      // Generation settings move with the node, so their strings are scanned like content.
      db.update(s.nodes).set({ generation: { provider: 'mock', params: { reference: 'see C:/Users/alice/ref.png' } } }).where(eq(s.nodes.id, text!)).run()
      db.insert(s.entities).values({ id: 'e1', kind: 'character', name: 'Hero', description: 'agent mail me@example.com', createdAt: 1, updatedAt: 1 }).run()

      const preview = scanProjectForExport(db, { projectName: 'Demo', series: false })
      expect(preview.warnings).toEqual(expect.arrayContaining([
        { source: 'node', id: text, label: 'Notes', history: false, kind: 'email', excerpt: 'm…@example.com' },
        { source: 'node', id: text, label: 'Notes', history: true, kind: 'secret_like', excerpt: `${openAiLike.slice(0, 4)}… (${openAiLike.length})` },
        expect.objectContaining({ source: 'node', history: false, kind: 'path', excerpt: 'C:\\Users\\alice\\cap.txt' }),
        { source: 'entity', id: 'e1', label: 'Hero', history: false, kind: 'email', excerpt: 'm…@example.com' },
        { source: 'node', id: frame, label: 'From /home/alice/boards', history: false, kind: 'path', excerpt: '/home/alice/boards' },
        { source: 'node', id: text, label: 'Notes', history: false, kind: 'path', excerpt: 'C:/Users/alice/ref.png' },
      ]))
      expect(JSON.stringify(preview)).not.toContain(openAiLike)
      expect(preview.fonts).toEqual([{ assetId: font.assetId, family: 'Package Sans', label: 'Brand font', usedByTimelines: true }])
      expect(preview.moves).toMatchObject({ nodes: 2, frames: 1, olderVersions: expect.any(Number), assets: 1, entities: 1, fonts: 1 })
      expect(preview.moves.olderVersions).toBeGreaterThanOrEqual(2)
      expect(preview.stays).toMatchObject({ sessions: 0, workItems: 0, generationJobs: 0 })
      expect(preview.stays.events).toBeGreaterThan(0)
      expect(preview.blobBytes).toBe(Buffer.byteLength('font bytes'))
      expect(preview.warningsTruncated).toBe(false)
    } finally {
      db.$client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scans project memory as content, older memory revisions as history, and counts memory proposals as staying (RFC 0057)', () => {
    const db = openSpaceDb(':memory:')
    try {
      const snapshot = (statement: string) => ({ kind: 'do_not' as const, title: 'Paths', statement, rationale: '', authorQuote: null, rejectedOptions: [], scopeTags: [], status: 'pinned' as const, locked: false, supersededBy: null,
        anchors: [{ role: 'reference' as const, optionIndex: null, targetKind: 'node' as const, targetId: 'n', pinnedRevision: null, quote: null, frozen: { label: 'Board in /home/alice/boards' } }] })
      db.insert(s.memoryEntries).values({ id: 'mem_1', kind: 'do_not', title: 'Paths', statement: 'mail me@example.com', status: 'pinned', origin: 'author', revision: 2, createdAt: 1, updatedAt: 1 }).run()
      db.insert(s.memoryAnchors).values({ entryId: 'mem_1', ordinal: 0, role: 'reference', targetKind: 'node', targetId: 'n', frozen: { label: 'Board in /home/alice/boards' } }).run()
      for (const [revision, statement] of [[1, `token ${githubLike}`], [2, 'mail me@example.com']] as const) {
        db.insert(s.operations).values({ id: `op${revision}`, actorKind: 'user', createdAt: 1 }).run()
        db.insert(s.memoryRevisions).values({ entryId: 'mem_1', revision, snapshot: snapshot(statement), operationId: `op${revision}`, createdAt: 1 }).run()
      }
      db.insert(s.sessions).values({ id: 'session-1', agentKind: 'codex', title: 'Writer', createdAt: 1 }).run()
      db.insert(s.memoryProposals).values({ id: 'memprop_1', requestId: 'r', sessionId: 'session-1', action: 'create', payload: {}, reason: 'x', fingerprint: 'f', status: 'pending', createdAt: 1 }).run()

      const preview = scanProjectForExport(db, { projectName: 'Demo', series: false })
      expect(preview.warnings).toEqual(expect.arrayContaining([
        { source: 'memory', id: 'mem_1', label: 'Paths', history: false, kind: 'email', excerpt: 'm…@example.com' },
        { source: 'memory', id: 'mem_1', label: 'Paths', history: false, kind: 'path', excerpt: '/home/alice/boards' },
        { source: 'memory', id: 'mem_1', label: 'Paths', history: true, kind: 'secret_like', excerpt: `${githubLike.slice(0, 4)}… (${githubLike.length})` },
      ]))
      expect(JSON.stringify(preview)).not.toContain(githubLike)
      expect(preview.stays.proposals).toBe(1)
    } finally {
      db.$client.close()
    }
  })

  it('scans the current memory snapshot too and masks a sensitive title used as the label', () => {
    const db = openSpaceDb(':memory:')
    try {
      const title = `Key ${githubLike}`
      db.insert(s.memoryEntries).values({ id: 'mem_1', kind: 'do_not', title, statement: 'Plain', status: 'pinned', origin: 'author', revision: 1, createdAt: 1, updatedAt: 1 }).run()
      db.insert(s.operations).values({ id: 'op1', actorKind: 'user', createdAt: 1 }).run()
      // The current snapshot disagrees with the row; whatever only it holds must still reach the preview
      db.insert(s.memoryRevisions).values({ entryId: 'mem_1', revision: 1, operationId: 'op1', createdAt: 1, snapshot: { kind: 'do_not', title, statement: 'mail me@example.com', rationale: '', authorQuote: null,
        rejectedOptions: [], scopeTags: [], status: 'pinned', locked: false, supersededBy: null, anchors: [] } }).run()
      const preview = scanProjectForExport(db, { projectName: 'Demo', series: false })
      expect(preview.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ source: 'memory', history: false, kind: 'email', excerpt: 'm…@example.com' })]))
      expect(preview.warnings.every(warning => warning.label.startsWith(`Key ${githubLike.slice(0, 4)}…`))).toBe(true)
      expect(JSON.stringify(preview)).not.toContain(githubLike)
    } finally {
      db.$client.close()
    }
  })

  it('scans the file names of sources, which travel so they can be relinked (RFC 0058 2.4)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-privacy-'))
    const db = openSpaceDb(join(dir, 'space.db'))
    try {
      const assets = createAssetStore({ blobsDir: join(dir, 'blobs') })
      const { assetId } = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('clip')), kind: 'video', mime: 'video/mp4', origin: 'import', displayName: 'Pier take', sourceFilename: 'me@example.com interview.mov' })
      assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('other')), kind: 'video', mime: 'video/mp4', origin: 'import', displayName: 'Gulls', sourceFilename: 'A001_C002.mov' })
      expect(scanProjectForExport(db, { projectName: 'Demo', series: false }).warnings).toEqual([
        expect.objectContaining({ source: 'asset', id: assetId, label: 'Pier take', history: false, kind: 'email' }),
      ])
    } finally {
      db.$client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scans review notes of live timelines (RFC 0058 2.6)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-privacy-'))
    const db = openSpaceDb(join(dir, 'space.db'))
    try {
      for (const [id, deletedAt] of [['cut', null], ['gone', 5]] as const) {
        db.insert(s.nodes).values({ id, kind: 'timeline', title: 'Rough cut', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 1, deletedAt }).run()
        db.insert(s.slots).values({ id: `slot-${id}`, nodeId: id, slotKey: 'main', contentType: 'timeline' }).run()
        db.insert(s.timelineComments).values({ id: `note-${id}`, slotId: `slot-${id}`, startMs: 0, body: `Ask me@example.com about ${githubLike}`, contentRevision: 0, revision: 1, createdAt: 1, updatedAt: 1 }).run()
      }
      const { warnings } = scanProjectForExport(db, { projectName: 'Demo', series: false })
      const place = { source: 'node', id: 'cut', label: 'Rough cut', history: false }
      expect(warnings).toEqual([expect.objectContaining({ ...place, kind: 'secret_like' }), expect.objectContaining({ ...place, kind: 'email' })])
      expect(JSON.stringify(warnings)).not.toContain(githubLike)
    } finally {
      db.$client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scans shot labels, which travel with their video, without returning a secret (RFC 0058 2.2)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-privacy-'))
    const db = openSpaceDb(join(dir, 'space.db'))
    try {
      const assets = createAssetStore({ blobsDir: join(dir, 'blobs') })
      const { assetId, assetVersionId } = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('clip')), kind: 'video', mime: 'video/mp4', origin: 'import' })
      db.update(s.assets).set({ displayName: 'Pier take' }).where(eq(s.assets.id, assetId)).run()
      const texts = ['Slate reads me@example.com', 'Screen shows /home/alice/renders/final.mp4', `Sticker says ${githubLike}`, 'Gulls over the pier']
      db.insert(s.mediaShotLabels).values(texts.map((text, i) => ({ id: `label-${i}`, assetVersionId, startMs: i * 1000, endMs: (i + 1) * 1000, text, editedBy: i % 2 ? 'user' as const : 'agent' as const, revision: 1, createdAt: 1, updatedAt: 1 }))).run()
      const preview = scanProjectForExport(db, { projectName: 'Demo', series: false })
      const place = { source: 'asset', id: assetId, label: 'Pier take', history: false }
      expect(preview.warnings).toEqual([
        { ...place, kind: 'email', excerpt: 'm…@example.com' },
        { ...place, kind: 'path', excerpt: '/home/alice/renders/final.mp4' },
        { ...place, kind: 'secret_like', excerpt: `${githubLike.slice(0, 4)}… (${githubLike.length})` },
      ])
      expect(JSON.stringify(preview)).not.toContain(githubLike)
    } finally {
      db.$client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scans named timeline snapshots as history and counts the ones that move (RFC 0024 #45)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vis-privacy-'))
    const db = openSpaceDb(join(dir, 'space.db'))
    try {
      const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
      canvas.apply({ kind: 'user' }, { requestId: 's1', ops: [{ op: 'node.create', tempId: 'tl', kind: 'timeline', x: 0, y: 0, w: 100, h: 100, title: 'Cut' }] })
      const timeline = readNodes(db).find(node => node.kind === 'timeline')!
      createTimelineSnapshotService(db).create({ requestId: 's2', slotId: timeline.slots[0]!.slotId, name: 'Rough', note: 'from /home/alice/cuts' }, { kind: 'user' })
      const preview = scanProjectForExport(db, { projectName: 'Demo', series: false })
      expect(preview.warnings).toEqual([{ source: 'node', id: timeline.nodeId, label: 'Cut', history: true, kind: 'path', excerpt: '/home/alice/cuts' }])
      expect(preview.moves.timelineSnapshots).toBe(1)
    } finally {
      db.$client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
