import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TranscriptSegment } from '@vis/protocol'
import { openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { findCovering, getById, pageTranscript, upsert, type StoredTranscript } from './transcript-store'

let db: SpaceDb
beforeEach(() => {
  db = openSpaceDb(':memory:')
  db.insert(s.blobs).values({ hash: 'hash', byteSize: 1, createdAt: 1 }).run()
  db.insert(s.assets).values({ id: 'audio', kind: 'audio', origin: 'import', createdAt: 1 }).run()
  db.insert(s.assetVersions).values({ id: 'v', assetId: 'audio', version: 1, blobHash: 'hash', mime: 'audio/wav', createdAt: 1 }).run()
})
afterEach(() => {
  vi.restoreAllMocks()
  db.$client.close()
})

const query = { assetVersionId: 'v', startMs: 100, endMs: 5000 }
const segment = { startMs: 100, endMs: 5000, text: 'line' }
function save(segments: TranscriptSegment[] = [segment], options: Partial<Omit<StoredTranscript, 'id' | 'transcript'>> = {}) {
  const row = { ...query, languageHint: '', engine: 'local' as const, truncated: false, ...options }
  return upsert(db, { ...row, transcript: {
    engine: row.engine, language: row.language, durationMs: row.endMs - row.startMs, segments,
  } })
}

it('allows exactly 50 ms of slack at either edge of the same version', () => {
  const id = save()
  expect(findCovering(db, { ...query, startMs: 50, endMs: 5050 })?.id).toBe(id)
  expect(findCovering(db, { ...query, startMs: 49 })).toBeUndefined()
  expect(findCovering(db, { ...query, endMs: 5051 })).toBeUndefined()
  expect(findCovering(db, { ...query, assetVersionId: 'other' })).toBeUndefined()
})

it('matches a hint or a detected language and leaves auto unrestricted', () => {
  const id = save(undefined, { languageHint: 'de', language: 'en', engine: 'openai' })
  for (const language of ['de', 'en']) expect(findCovering(db, { ...query, language })?.id).toBe(id)
  expect(findCovering(db, { ...query, language: 'es' })).toBeUndefined()
  expect(findCovering(db, query)).toMatchObject({ id, engine: 'openai', language: 'en' })
})

it('prefers complete results, then the latest write even in the same millisecond', () => {
  vi.spyOn(Date, 'now').mockReturnValue(100)
  save()
  const second = save(undefined, { engine: 'openai' })
  expect(findCovering(db, query)?.id).toBe(second)
  const latest = save()
  save(undefined, { languageHint: 'en', truncated: true })
  expect(findCovering(db, query)?.id).toBe(latest)
})

it('replaces a matching row with a fresh identity and payload', () => {
  const before = save()
  const after = save([{ ...segment, text: 'replacement' }])
  expect(after).not.toBe(before)
  expect(getById(db, before)).toBeUndefined()
  expect(getById(db, after)?.transcript.segments[0]?.text).toBe('replacement')
})

it('keeps whole overlapping segments in stored order and excludes both touching edges', () => {
  const first = { ...segment, text: 'first' }
  const second = { ...segment, endMs: 2000, text: 'second' }
  save([{ ...segment, endMs: 500 }, first, second, { ...segment, startMs: 3000 }])
  expect(pageTranscript(db, { ...query, startMs: 500, endMs: 3000 })?.segments).toEqual([first, second])
})

it.each([
  { cap: 'segments', count: 300, text: 'line', words: 0 },
  { cap: 'characters', count: 12, text: 'x'.repeat(4000), words: 0 },
  { cap: 'words', count: 3, text: 'line', words: 1000 },
])('pages equal timestamps by stored index at the exact $cap limit', ({ count, text, words }) => {
  const lines = Array.from({ length: count + 1 }, (_, i) => ({
    ...segment, text: i === count ? '!' : String(i).padStart(text.length, 'x'),
    ...(words ? { words: Array.from({ length: i === count ? 1 : words }, (_, j) => ({ startMs: j + 100, endMs: j + 101, word: 'x' })) } : {}),
  }))
  const id = save([{ ...segment, endMs: 200 }, ...lines])
  const range = { ...query, startMs: 300 }
  const page = pageTranscript(db, range)!
  expect(page.row).not.toHaveProperty('transcript')
  expect(page.segments).toEqual(lines.slice(0, count))
  expect(page.nextCursor).toBe(`${id}.${count + 1}`)
  const tail = pageTranscript(db, { ...range, cursor: page.nextCursor! })!
  expect(tail.segments).toEqual(lines.slice(count))
  expect(tail.nextCursor).toBeUndefined()
})

it('pins a continuation to the original row and refuses stale or unrelated cursors', () => {
  expect(pageTranscript(db, query)).toBeUndefined()
  const id = save(Array(301).fill(segment))
  const cursor = pageTranscript(db, query)!.nextCursor!
  save(undefined, { engine: 'openai' })
  expect(pageTranscript(db, { ...query, cursor })?.row.id).toBe(id)
  const stale = { code: 'invalid_params', details: { reason: 'media.cursor_stale', params: {} } }
  for (const invalid of [{ assetVersionId: 'other' }, { language: 'fr' }, { cursor: 'bad' }, { cursor: `${id}.301` }]) {
    expect(() => pageTranscript(db, { ...query, cursor, ...invalid })).toThrowError(expect.objectContaining(stale))
  }
  save()
  expect(() => pageTranscript(db, { ...query, cursor })).toThrowError(expect.objectContaining(stale))
})

it('requires overlap even when an adjacent request fits within the slack', () => {
  save([], { startMs: 0, endMs: 500 })
  expect(findCovering(db, { ...query, startMs: 500, endMs: 550 })).toBeUndefined()
})
