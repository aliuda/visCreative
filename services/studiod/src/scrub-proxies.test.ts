import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { detectVideoEncoder, scrubEstimateBytes, type VideoEncoder } from '@vis/assets'
import { METHODS } from '@vis/protocol'
import { openSpaceHost, type SpaceHost } from './space-host'
import { createScrubProxyService, type ScrubProxyService } from './scrub-proxies'

/** Lets a test fail (EBUSY) or act during a removal; every other call is the real rm */
const fsHooks = vi.hoisted(() => ({ rm: undefined as undefined | ((path: string) => Promise<void> | void) }))
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return { ...real, rm: async (...args: Parameters<typeof real.rm>) => { await fsHooks.rm?.(String(args[0])); return real.rm(...args) } }
})

const ffmpegAvailable = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false } })()
const defaults = { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }

describe.skipIf(!ffmpegAvailable)('scrub proxies', () => {
  const root = mkdtempSync(join(tmpdir(), 'vis scrub 测试-'))
  let host: SpaceHost
  let slow: string
  let long: string
  let fast: string
  let small: string
  let clock = 1_000_000
  const services: ScrubProxyService[] = []
  const now = () => clock
  const make = (name: string, gop: number, seconds = 12, size = '320x240') => {
    const path = join(root, name)
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30:duration=${seconds}`, '-c:v', 'libx264', '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0', '-b:v', '300k', '-pix_fmt', 'yuv420p', '-y', path])
    return path
  }
  const register = async (path: string) => host.assets.registerVersion(host.db, {
    staged: await host.assets.stageFile(path), kind: 'video', mime: 'video/mp4', origin: 'import', durationMs: 12_000, width: 320, height: 240,
  }).assetVersionId

  beforeAll(async () => {
    host = openSpaceHost('scrub-space', join(root, 'space'), { kind: 'project', runtimes: {}, providers: [], defaults }, join(root, 'project'))
    slow = await register(make('slow.mp4', 150))
    long = await register(make('long.mp4', 150, 30))
    fast = await register(make('fast.mp4', 15))
    // A second slow source whose proxies are 120 rows high, so an encoder call tells which job it serves
    small = await register(make('small.mp4', 150, 12, '160x120'))
  })
  afterEach(async () => { fsHooks.rm = undefined; for (const service of services.splice(0)) await service.close() })
  afterAll(async () => { await host.close(); rmSync(root, { recursive: true, force: true }) })

  /** A service whose first encode holds the one global slot until `release`; `heights` lists encoder calls in order */
  async function occupied(name: string) {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const heights: number[] = []
    const real = await detectVideoEncoder({ intra: true, output: { width: 320, height: 240, fps: 30 } })
    const s = service(name, { encoder: async output => { heights.push(output.height); if (heights.length === 1) await gate; return real } })
    await s.request({ clips: [clip(slow, 0, 1000)] })
    await expect.poll(() => heights.length).toBe(1)
    return { s, heights, release }
  }
  function service(name: string, extra: Partial<Parameters<typeof createScrubProxyService>[0]> = {}) {
    const created = createScrubProxyService({ db: host.db, assets: host.assets, dir: join(root, name), now, freeBytes: async () => 100e9, ...extra })
    services.push(created)
    return created
  }
  const clip = (assetVersionId: string, fromMs: number, toMs: number, height = 240) => ({ assetVersionId, fromMs, toMs, height })
  const ready = async (s: ScrubProxyService, c: ReturnType<typeof clip>) => {
    let proxy
    await expect.poll(async () => (proxy = (await s.request({ clips: [c] })).clips[0]!.proxy), { timeout: 20_000, interval: 100 }).toBeDefined()
    return proxy!
  }

  it('leaves fast media and non-video versions on the original', async () => {
    const s = service('fast')
    expect(await s.request({ clips: [clip(fast, 2000, 5000)] })).toEqual({ clips: [{ state: 'fast' }] })
    expect(await s.request({ clips: [clip('missing', 0, 1000)] })).toEqual({ clips: [{ state: 'excluded' }] })
    expect(existsSync(join(root, 'fast'))).toBe(false)
  })

  it('rounds the used range out with a 2 s handle, reuses it for trims inside and encodes again past it', async () => {
    const s = service('range')
    expect((await s.request({ clips: [clip(slow, 3400, 6200)] })).clips[0]).toEqual({ state: 'slow' })
    const proxy = await ready(s, clip(slow, 3400, 6200))
    expect(proxy).toMatchObject({ rangeStartMs: 1000, rangeEndMs: 9000, height: 240, firstMs: 1000 })
    expect(Math.abs(proxy.offsetMs)).toBeLessThan(1)
    expect(proxy.file).toMatch(/^1000-9000-240-\w+-r1-[0-9a-f]{8}\.mp4$/)
    expect((await s.request({ clips: [clip(slow, 2000, 8500)] })).clips[0]!.proxy).toEqual(proxy)
    // Past the range: a new file for the new range
    expect((await s.request({ clips: [clip(slow, 2000, 10_500)] })).clips[0]!.proxy).toBeUndefined()
    expect((await ready(s, clip(slow, 2000, 10_500)))).toMatchObject({ rangeStartMs: 0, rangeEndMs: 12_000 })
    const { path } = await s.file({ assetVersionId: slow, file: proxy.file })
    expect(existsSync(path)).toBe(true)
    await expect(s.file({ assetVersionId: slow, file: 'x.mp4' })).rejects.toMatchObject({ code: 'not_found' })
  }, 60_000)

  it('covers a clip that ends past the last video frame, as when the container outlasts the stream', async () => {
    const s = service('tail')
    // The stream is 12 s; a container with longer audio reports a later end for the clip
    const proxy = await ready(s, clip(slow, 9000, 12_400))
    expect(proxy).toMatchObject({ rangeStartMs: 7000, rangeEndMs: 12_000 })
    expect((await s.request({ clips: [clip(slow, 9000, 12_400)] })).clips[0]!.proxy).toEqual(proxy)
  }, 60_000)

  it('classifies each used range, since keyframe spacing can change along a file', async () => {
    const path = join(root, 'mixed.mp4')
    // Keyframes every half second for 4 s, then 5 s apart
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=12', '-c:v', 'libx264', '-g', '300', '-sc_threshold', '0',
      '-force_key_frames', 'expr:if(lt(t,4),gte(t,n_forced*0.5),gte(t,4+(n_forced-8)*5))', '-b:v', '300k', '-pix_fmt', 'yuv420p', '-y', path])
    const mixed = await register(path)
    const s = service('mixed')
    expect((await s.request({ clips: [clip(mixed, 500, 3000)] })).clips[0]!.state).toBe('fast')
    expect((await s.request({ clips: [clip(mixed, 5000, 8000)] })).clips[0]!.state).toBe('slow')
  }, 30_000)

  it('remembers an encoder trial that failed instead of repeating it on every drag', async () => {
    let trials = 0
    const s = service('no-encoder', { encoder: async () => { trials++; throw new Error('no intra encoder') } })
    await s.request({ clips: [clip(slow, 0, 1000)] })
    await expect.poll(() => trials).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 200))
    await s.request({ clips: [clip(slow, 0, 1000)] })
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(trials).toBe(1)
  })

  it('dispatches the most recent request first and joins identical keys', async () => {
    const { s, heights, release } = await occupied('order')
    await s.request({ clips: [clip(small, 4000, 5000)] })
    await s.request({ clips: [clip(slow, 8000, 9000)] })
    await s.request({ clips: [clip(slow, 8000, 9000)] })
    release()
    // Polling with requests would raise the polled clip's priority; wait on the encoder calls instead
    await expect.poll(() => heights.length, { timeout: 30_000 }).toBe(3)
    // Encoder calls in dispatch order: the occupying job, then the 240-row job asked last, then the 120-row one; the
    // repeated request joined instead of encoding twice
    expect(heights).toEqual([240, 240, 120])
  }, 60_000)

  it('orders by when requests arrived, not by when their probes finished', async () => {
    const { s, heights, release } = await occupied('receipt')
    await s.request({ clips: [clip(slow, 8000, 9000)] })
    // The cold 120-row source probes for longer than the warm one, which this later clip in the call joins
    await s.request({ clips: [clip(small, 4000, 5000), clip(slow, 8000, 9000)] })
    release()
    await expect.poll(() => heights.length, { timeout: 30_000 }).toBe(3)
    expect(heights).toEqual([240, 240, 120])
  }, 60_000)

  it('stops generating when the cap or the free-space floor cannot be met, and never evicts a file used in the last 5 minutes', async () => {
    const full = service('full', { freeBytes: async () => 1e9 })
    await full.request({ clips: [clip(slow, 0, 1000)] })
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect((await full.request({ clips: [clip(slow, 0, 1000)] })).clips[0]!.proxy).toBeUndefined()
    // The cap is global across open projects: this one's files block another project's job until they age out
    const real = await detectVideoEncoder({ intra: true, output: { width: 320, height: 240, fps: 30 } })
    const owner = service('cap-owner', { encoder: async () => real })
    const first = await ready(owner, clip(slow, 0, 1000))
    const second = await ready(owner, clip(slow, 6000, 7000))
    const reserve = 2 * scrubEstimateBytes(real.name, 240, 5000) + 32 * 1024 ** 2
    const other = service('cap-other', { encoder: async () => real, capBytes: reserve + statSync((await owner.file({ assetVersionId: slow, file: second.file })).path).size + 1 })
    await other.request({ clips: [clip(slow, 9000, 9500)] })
    await new Promise(resolve => setTimeout(resolve, 1500))
    // Both files were used within 5 minutes: nothing is evictable, so generation stops
    expect((await other.request({ clips: [clip(slow, 9000, 9500)] })).clips[0]!.proxy).toBeUndefined()
    clock += 60_000
    await owner.file({ assetVersionId: slow, file: second.file })
    clock += 6 * 60_000
    // Least recently used first: evicting the older file is enough
    await ready(other, clip(slow, 9000, 9500))
    await expect(owner.file({ assetVersionId: slow, file: first.file })).rejects.toMatchObject({ code: 'not_found' })
    await expect(owner.file({ assetVersionId: slow, file: second.file })).resolves.toBeDefined()
  }, 60_000)

  it('does not publish or retry an output that fails the completeness check', async () => {
    const inter: VideoEncoder = { name: 'libx264', hardware: false, args: ['-preset', 'veryfast', '-g', '30', '-bf', '2', '-pix_fmt', 'yuv420p'] }
    const s = service('broken', { encoder: async () => inter })
    await s.request({ clips: [clip(slow, 0, 1000)] })
    await new Promise(resolve => setTimeout(resolve, 2000))
    expect((await s.request({ clips: [clip(slow, 0, 1000)] })).clips[0]).toEqual({ state: 'slow' })
    const dir = readdirSync(join(root, 'broken'))
    expect(dir.flatMap(name => readdirSync(join(root, 'broken', name))).filter(name => !name.endsWith('.cube'))).toEqual([])
  })

  it('sweeps orphans and other recipes at open and keeps valid files', async () => {
    const first = service('sweep')
    const proxy = await ready(first, clip(slow, 2000, 3000))
    await first.close()
    const versionDir = join(root, 'sweep', readdirSync(join(root, 'sweep'))[0]!)
    for (const name of ['0-1000-240-libx264-r1-00000000.mp4', '0-1000-240-libx264-r0-11111111.mp4', '0-1000-240-libx264-r0-11111111.json', 'x.mp4.tmp']) writeFileSync(join(versionDir, name), 'x')
    mkdirSync(join(root, 'sweep', 'stray'))
    const second = service('sweep')
    expect((await second.request({ clips: [clip(slow, 2000, 3000)] })).clips[0]!.proxy).toEqual(proxy)
    expect(readdirSync(versionDir).sort()).toEqual([proxy.file, proxy.file.replace('.mp4', '.json')].sort())
  }, 30_000)

  it('indexes past a leftover it cannot remove, without an unhandled rejection', async () => {
    const first = service('busy')
    const proxy = await ready(first, clip(slow, 2000, 3000))
    await first.close()
    const versionDir = join(root, 'busy', readdirSync(join(root, 'busy'))[0]!)
    writeFileSync(join(versionDir, 'held.mp4.tmp'), 'x')
    fsHooks.rm = path => { if (path.endsWith('held.mp4.tmp')) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' }) }
    const second = service('busy')
    expect((await second.request({ clips: [clip(slow, 2000, 3000)] })).clips[0]!.proxy).toEqual(proxy)
    expect(existsSync(join(versionDir, 'held.mp4.tmp'))).toBe(true)
  }, 30_000)

  it('rechecks each file right before evicting it, so one served meanwhile stays', async () => {
    const real = await detectVideoEncoder({ intra: true, output: { width: 320, height: 240, fps: 30 } })
    const owner = service('recheck-owner', { encoder: async () => real })
    const a = await ready(owner, clip(slow, 0, 1000))
    const b = await ready(owner, clip(slow, 6000, 7000))
    clock += 6 * 60_000
    // Room for the new job only after both old files go; b is served while a is being removed
    const reserve = 2 * scrubEstimateBytes(real.name, 240, 5000) + 32 * 1024 ** 2
    const other = service('recheck-other', { encoder: async () => real, capBytes: reserve + 1 })
    fsHooks.rm = async path => { if (path.endsWith(a.file.replace('.mp4', '.json'))) await owner.file({ assetVersionId: slow, file: b.file }) }
    await other.request({ clips: [clip(slow, 9000, 9500)] })
    await new Promise(resolve => setTimeout(resolve, 1500))
    await expect(owner.file({ assetVersionId: slow, file: a.file })).rejects.toMatchObject({ code: 'not_found' })
    await expect(owner.file({ assetVersionId: slow, file: b.file })).resolves.toBeDefined()
  }, 60_000)

  it('stops a job when an eviction fails, since the file still holds its bytes', async () => {
    const real = await detectVideoEncoder({ intra: true, output: { width: 320, height: 240, fps: 30 } })
    const owner = service('held-owner', { encoder: async () => real })
    const a = await ready(owner, clip(slow, 0, 1000))
    const held = (await owner.file({ assetVersionId: slow, file: a.file })).path
    clock += 6 * 60_000
    const reserve = 2 * scrubEstimateBytes(real.name, 240, 5000) + 32 * 1024 ** 2
    const other = service('held-other', { encoder: async () => real, capBytes: reserve + 1 })
    // Served on Windows, the old file cannot be removed
    fsHooks.rm = path => { if (path.endsWith(a.file)) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' }) }
    await other.request({ clips: [clip(slow, 9000, 9500)] })
    await new Promise(resolve => setTimeout(resolve, 1500))
    // The next drag must not publish over the cap either: the held file still counts
    expect((await other.request({ clips: [clip(slow, 9000, 9500)] })).clips[0]!.proxy).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect((await other.request({ clips: [clip(slow, 9000, 9500)] })).clips[0]!.proxy).toBeUndefined()
    expect(existsSync(held)).toBe(true)
    // Once the file is released, the next drag retries the eviction and generates
    fsHooks.rm = undefined
    await ready(other, clip(slow, 9000, 9500))
    expect(existsSync(held)).toBe(false)
  }, 90_000)

  it('evicts nothing for a job that could not fit even in an empty cache', async () => {
    const real = await detectVideoEncoder({ intra: true, output: { width: 320, height: 240, fps: 30 } })
    const owner = service('huge-owner', { encoder: async () => real })
    const a = await ready(owner, clip(slow, 0, 1000))
    clock += 6 * 60_000
    const reserve = 2 * scrubEstimateBytes(real.name, 240, 5000) + 32 * 1024 ** 2
    const other = service('huge-other', { encoder: async () => real, capBytes: reserve - 1 })
    await other.request({ clips: [clip(slow, 9000, 9500)] })
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect((await other.request({ clips: [clip(slow, 9000, 9500)] })).clips[0]!.proxy).toBeUndefined()
    await expect(owner.file({ assetVersionId: slow, file: a.file })).resolves.toBeDefined()
  }, 60_000)

  it('forgets a proxy removed from disk, so the next drag generates it again', async () => {
    const s = service('vanish')
    const proxy = await ready(s, clip(slow, 2000, 3000))
    rmSync((await s.file({ assetVersionId: slow, file: proxy.file })).path)
    expect((await s.request({ clips: [clip(slow, 2000, 3000)] })).clips[0]).toEqual({ state: 'slow' })
    const again = await ready(s, clip(slow, 2000, 3000))
    expect(again.file).not.toBe(proxy.file)
    await expect(s.file({ assetVersionId: slow, file: proxy.file })).rejects.toMatchObject({ code: 'not_found' })
  }, 60_000)

  const view = async (s: ScrubProxyService, ...ids: string[]) => METHODS['media.proxyStatus'].result.parse(await s.status({ assetVersionIds: ids })).proxies
  const onDisk = async (s: ScrubProxyService, assetVersionId: string, file: string) => (await s.file({ assetVersionId, file })).path

  it('reports the proxies of each original as queued, generating or ready, and asking starts nothing', async () => {
    const idle = service('status-idle')
    expect(await view(idle, slow, 'nobody')).toEqual([{ assetVersionId: slow, state: 'none', ranges: [], bytes: 0 }, { assetVersionId: 'nobody', state: 'none', ranges: [], bytes: 0 }])
    expect(existsSync(join(root, 'status-idle'))).toBe(false)

    const { s, release } = await occupied('status')
    await s.request({ clips: [clip(small, 4000, 5000)] })
    expect((await view(s, small, slow, fast)).map(proxy => proxy.state)).toEqual(['queued', 'generating', 'none'])
    release()
    await expect.poll(async () => (await view(s, slow, small)).map(proxy => proxy.state), { timeout: 30_000 }).toEqual(['ready', 'ready'])
    const later = await ready(s, clip(slow, 8000, 9000))
    const first = await ready(s, clip(slow, 0, 1000))
    const bytes = statSync(await onDisk(s, slow, first.file)).size + statSync(await onDisk(s, slow, later.file)).size
    // In source order, whatever order they were made in
    expect(await view(s, slow)).toEqual([{ assetVersionId: slow, state: 'ready', bytes, ranges: [{ startMs: 0, endMs: 3000, height: 240 }, { startMs: 6000, endMs: 11_000, height: 240 }] }])
  }, 60_000)

  it('reads what an earlier run left', async () => {
    const before = service('status-reopen')
    await ready(before, clip(slow, 0, 1000))
    const known = await view(before, slow)
    await before.close()
    expect(await view(service('status-reopen'), slow)).toEqual(known)
  }, 60_000)

  it('clears the proxies of the named originals, or all of them, and never touches an original', async () => {
    const s = service('clear')
    const paths: string[] = []
    for (const [id, from] of [[slow, 0], [slow, 8000], [small, 0]] as const) paths.push(await onDisk(s, id, (await ready(s, clip(id, from, from + 1000, id === small ? 120 : 240))).file))
    const sizes = paths.map(path => statSync(path).size)
    const originals = [slow, small].map(id => host.assets.blobPath(host.assets.getVersion(host.db, id)!.blobHash))
    expect(await s.clearFor({ assetVersionIds: [fast, 'nobody'] })).toEqual({ freedBytes: 0 })
    // Overlapping clears count each file once
    const freed = await Promise.all([s.clearFor({ assetVersionIds: [slow] }), s.clearFor({ assetVersionIds: [slow] })])
    expect(freed[0]!.freedBytes + freed[1]!.freedBytes).toBe(sizes[0]! + sizes[1]!)
    expect(paths.map(path => [existsSync(path), existsSync(path.replace('.mp4', '.json'))])).toEqual([[false, false], [false, false], [true, true]])
    expect((await view(s, slow, small)).map(proxy => proxy.state)).toEqual(['none', 'ready'])
    expect(await s.clearFor({})).toEqual({ freedBytes: sizes[2]! })
    expect(await s.clearFor({})).toEqual({ freedBytes: 0 })
    expect(originals.every(path => existsSync(path))).toBe(true)
    // Clearing costs only a new encode
    await ready(s, clip(slow, 0, 1000))
  }, 60_000)

  it('does not count a proxy it could not remove, reports only its bytes and clears it later', async () => {
    const s = service('clear-held')
    const path = await onDisk(s, slow, (await ready(s, clip(slow, 0, 1000))).file)
    const bytes = statSync(path).size
    fsHooks.rm = target => { if (target === path) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' }) }
    expect(await s.clearFor({ assetVersionIds: [slow] })).toEqual({ freedBytes: 0 })
    expect(await view(s, slow)).toEqual([{ assetVersionId: slow, state: 'none', ranges: [], bytes }])
    fsHooks.rm = undefined
    expect(await s.clearFor({ assetVersionIds: [slow] })).toEqual({ freedBytes: bytes })
    expect(existsSync(path)).toBe(false)
  }, 60_000)

  it('aborts the running encode and drains on close, so a delete clears an empty directory', async () => {
    const real = await detectVideoEncoder({ intra: true, output: { width: 320, height: 240, fps: 30 } })
    // Paced at real time, the 29 s job outlives the test unless close kills it
    const s = service('close', { encoder: async () => ({ ...real, filter: 'realtime' }) })
    await s.request({ clips: [clip(long, 0, 29_000)] })
    const dir = join(root, 'close')
    const left = () => existsSync(dir) ? readdirSync(dir).flatMap(name => readdirSync(join(dir, name))).filter(name => !name.endsWith('.cube')) : []
    // ffmpeg has started once its temporary output exists
    await expect.poll(() => left().some(name => name.endsWith('.tmp')), { timeout: 20_000, interval: 20 }).toBe(true)
    const started = performance.now()
    await s.close()
    // Allow slow Windows runners to deliver the abort and reap ffmpeg, while
    // still failing well before the 29 s realtime encode can finish.
    expect(performance.now() - started).toBeLessThan(15_000)
    expect(left()).toEqual([])
    await s.clear()
    expect(existsSync(join(root, 'close'))).toBe(false)
    await expect(s.request({ clips: [clip(slow, 0, 1000)] })).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
  }, 60_000)
})
