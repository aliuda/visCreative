import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { artifactKey, createInspectCache } from './inspect-cache'

const HOUR = 3600_000
const reason = (r: string) => expect.objectContaining({ details: expect.objectContaining({ reason: r }) })

describe('inspection cache', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vis-inspect-cache-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const frame = (bytes: number, extra: Record<string, unknown> = {}) => async (target: string) => {
    await writeFile(join(target, 'frame.jpg'), Buffer.alloc(bytes, 1))
    return { files: ['frame.jpg'], frameIndex: 3, ...extra }
  }
  /** Make an entry look last used ms ago */
  const age = (key: string, ms: number) => {
    const at = new Date(Date.now() - ms)
    utimesSync(join(dir, key, 'meta.json'), at, at)
  }

  it('removes expired entries before either read path can renew them', async () => {
    const key = artifactKey('expired')
    const cache = createInspectCache({ dir })
    await cache.publish(key, frame(10))
    age(key, 8 * 24 * HOUR)
    expect(await createInspectCache({ dir }).lookup(key)).toBeUndefined()
    expect(existsSync(join(dir, key))).toBe(false)
    await cache.publish(key, frame(10))
    age(key, 8 * 24 * HOUR)
    expect((await cache.publish(key, frame(10, { fresh: true }))).meta).toMatchObject({ fresh: true })
  })

  it('credits the damaged target before admitting its replacement', async () => {
    const cache = createInspectCache({ dir, maxBytes: 1040 })
    const key = artifactKey('broken')
    await cache.publish(key, frame(1000))
    writeFileSync(join(dir, key, 'meta.json'), '{')
    await cache.publish(key, frame(1000))
    expect(await cache.lookup(key)).toBeDefined()
  })

  it('does not rescan the cache directory on each publish', async () => {
    const cache = createInspectCache({ dir })
    await cache.publish(artifactKey('first'), frame(10))
    const stale = join(dir, 'leftover.tmp')
    mkdirSync(stale)
    const at = new Date(Date.now() - 2 * HOUR)
    utimesSync(stale, at, at)
    await cache.publish(artifactKey('second'), frame(10))
    expect(existsSync(stale)).toBe(true)
  })

  it('publishes complete entries only and finds them again', async () => {
    const cache = createInspectCache({ dir })
    const key = artifactKey('doc', 'frame', 3)
    expect(key).toMatch(/^[a-f0-9]{64}$/)
    expect(artifactKey('doc', 'frame', 4)).not.toBe(key)
    expect(await cache.lookup(key)).toBeUndefined()
    const published = await cache.publish(key, frame(10))
    expect(published).toEqual({ dir: join(dir, key), meta: { files: ['frame.jpg'], frameIndex: 3 } })
    expect(await cache.lookup(key)).toEqual(published)
    // A writer that fails, or names a file it never wrote, leaves nothing behind.
    const other = artifactKey('doc', 'frame', 5)
    await expect(cache.publish(other, async () => { throw new Error('ffmpeg failed') })).rejects.toThrow('ffmpeg failed')
    await expect(cache.publish(other, async () => ({ files: ['missing.jpg'] }))).rejects.toThrow('names a file')
    expect(readdirSync(dir)).toEqual([key])
  })

  it('misses and replaces an entry with truncated metadata', async () => {
    const cache = createInspectCache({ dir })
    const key = artifactKey('doc', 'frame', 3)
    await cache.publish(key, frame(10))
    writeFileSync(join(dir, key, 'meta.json'), '{"files":[')
    expect(await cache.lookup(key)).toBeUndefined()
    await cache.publish(key, frame(10, { repaired: true }))
    expect(await cache.lookup(key)).toMatchObject({ meta: { repaired: true } })
  })

  it('keeps the entry a concurrent flight published first', async () => {
    const cache = createInspectCache({ dir })
    const key = artifactKey('doc', 'frame', 3)
    await cache.publish(key, frame(10, { winner: 'first' }))
    expect((await cache.publish(key, frame(10, { winner: 'second' }))).meta).toMatchObject({ winner: 'first' })
    expect(readdirSync(dir)).toEqual([key])
  })

  it('treats metadata without its payload, or no metadata, as broken and replaces it', async () => {
    const cache = createInspectCache({ dir })
    const key = artifactKey('doc', 'frame', 3)
    await cache.publish(key, frame(10, { winner: 'old' }))
    rmSync(join(dir, key, 'frame.jpg'))
    expect(await cache.lookup(key)).toBeUndefined()
    expect((await cache.publish(key, frame(10, { winner: 'new' }))).meta).toMatchObject({ winner: 'new' })
    rmSync(join(dir, key, 'meta.json'))
    expect(await cache.lookup(key)).toBeUndefined()
    expect((await cache.publish(key, frame(10, { winner: 'newer' }))).meta).toMatchObject({ winner: 'newer' })
    expect(await cache.lookup(key)).toMatchObject({ meta: { winner: 'newer' } })
  })

  it('evicts the oldest entries past an hour to admit a new one, and refuses when only recent entries remain', async () => {
    // Three entries of about 1 KB each fit, a fourth does not.
    let cache = createInspectCache({ dir, maxBytes: 3500 })
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(name => artifactKey(name))
    await cache.publish(a!, frame(1000))
    await cache.publish(b!, frame(1000))
    age(a!, 3 * HOUR)
    age(b!, 2 * HOUR)
    // Reopen after changing timestamps on disk so the initial scan reads the simulated ages.
    cache = createInspectCache({ dir, maxBytes: 3500 })
    await cache.publish(c!, frame(1000))
    // a is the oldest: it goes first, b stays.
    await cache.publish(d!, frame(1000))
    expect(existsSync(join(dir, a!))).toBe(false)
    expect(existsSync(join(dir, b!))).toBe(true)
    // A hit counts as a use, so b is now as recent as c and d: nothing can be evicted.
    expect(await cache.lookup(b!)).toBeDefined()
    await expect(cache.publish(artifactKey('e'), frame(1000))).rejects.toEqual(reason('media.inspect_cache_full'))
    expect(readdirSync(dir).sort()).toEqual([b, c, d].sort())
  })

  it('drops entries older than a week and temporaries a crashed run left', async () => {
    const cache = createInspectCache({ dir })
    const old = artifactKey('old')
    await cache.publish(old, frame(10))
    age(old, 8 * 24 * HOUR)
    const stale = join(dir, `${old}.tmp-crashed`)
    mkdirSync(stale)
    utimesSync(stale, new Date(Date.now() - 2 * HOUR), new Date(Date.now() - 2 * HOUR))
    const young = join(dir, `${old}.tmp-running`)
    mkdirSync(young)
    await createInspectCache({ dir }).publish(artifactKey('new'), frame(10))
    expect(readdirSync(dir).sort()).toEqual([artifactKey('new'), `${old}.tmp-running`].sort())
  })

  it('clears every entry when FFmpeg changes and keeps them when it does not', async () => {
    const cache = createInspectCache({ dir })
    await cache.useFfmpeg('8.0')
    const key = artifactKey('doc')
    await cache.publish(key, frame(10))
    await cache.useFfmpeg('8.0')
    expect(await cache.lookup(key)).toBeDefined()
    await createInspectCache({ dir }).useFfmpeg('9.0.2')
    expect(await cache.lookup(key)).toBeUndefined()
    expect(readdirSync(dir)).toEqual(['ffmpeg.txt'])
  })

  it('refuses keys that are not content keys', async () => {
    const cache = createInspectCache({ dir })
    writeFileSync(join(dir, 'meta.json'), '{"files":[]}')
    await expect(cache.lookup('..')).rejects.toThrow('Invalid')
    await expect(cache.publish('../escape', frame(1))).rejects.toThrow('Invalid')
    // Artifact files sit directly in their entry.
    await expect(cache.publish(artifactKey('nested'), async target => {
      // Even when that file exists, an entry must not name it.
      await writeFile(join(target, '..', 'outside.jpg'), 'x')
      return { files: ['../outside.jpg'] }
    })).rejects.toThrow('names a file')
  })
})
