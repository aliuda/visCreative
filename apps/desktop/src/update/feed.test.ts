import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assetName, confirmChecksum, downloadPackage, matchesOffer, readManifest, type Reply, type Transport, type UpdateOffer } from './feed'

const FEED = 'https://site.example/update-manifest.json'
const bytes = Buffer.from('a package of some bytes')
const sha256 = createHash('sha256').update(bytes).digest('hex')
const offer: UpdateOffer = { version: '0.2.0-preview.9', platform: 'darwin-arm64', sha256, size: bytes.length, publishedAt: '2026-12-30T00:00:00Z' }
const name = assetName(offer.version, offer.platform)
// Written out, so a changed address fails here
const base = `https://github.com/aliuda/visCreative/releases/download/v${offer.version}/`
const storage = 'https://release-assets.githubusercontent.com/file?sig=1'
const manifest = (change: object = {}) => ({ schemaVersion: 1, version: offer.version, tag: `v${offer.version}`, channel: 'preview', publishedAt: offer.publishedAt, retracted: false,
  artifacts: { 'darwin-arm64': { format: 'dmg', url: base + name, sha256, size: bytes.length } }, ...change })
const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8' }

type Answer = { status?: number; headers?: Record<string, string>; body?: string | Buffer | AsyncIterable<Uint8Array> }
let requests: { url: string; headers: Record<string, string> }[]
let discarded: number
/** Answers by address; an address without an answer is a network failure */
const serve = (answers: Record<string, Answer | Answer[]>): Transport => async (url, { headers }) => {
  requests.push({ url, headers })
  const found = answers[url]
  const answer = Array.isArray(found) ? found.shift() : found
  if (!answer) throw new Error('getaddrinfo ENOTFOUND')
  const body = answer.body ?? ''
  const chunks = typeof body === 'string' || Buffer.isBuffer(body) ? (async function* () { const all = Buffer.from(body); for (let i = 0; i < all.length; i += 7) yield all.subarray(i, i + 7) })() : body
  return { status: answer.status ?? 200, headers: answer.headers ?? {}, body: chunks, discard() { discarded++ } } satisfies Reply
}
const to = (location: string, status = 302): Answer => ({ status, headers: { location } })
const never = new AbortController().signal

let dir: string
let file: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vis-feed-')); file = join(dir, name); requests = []; discarded = 0 })
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }) })

describe('The feed', () => {
  const read = (answer: Answer, cached?: Parameters<typeof readManifest>[2]['cached']) => readManifest(serve({ [FEED]: answer }), FEED, { signal: never, cached })

  it('reads a manifest and drops fields it does not know', async () => {
    const result = await read({ headers: { ...JSON_TYPE, etag: '"1"' }, body: JSON.stringify(manifest({ later: true })) })
    expect(result).toEqual({ manifest: manifest(), etag: '"1"' })
  })

  it('takes a 304 only for a manifest it asked with', async () => {
    const cached = { etag: '"1"', manifest: manifest() as never }
    expect((await read({ status: 304 }, cached)).manifest).toEqual(manifest())
    expect(requests[0]!.headers['If-None-Match']).toBe('"1"')
    await expect(read({ status: 304 })).rejects.toMatchObject({ code: 'manifest_invalid' })
    expect(requests[1]!.headers).not.toHaveProperty('If-None-Match')
  })

  it.each<[string, Answer]>([
    ['a page instead of the file', { headers: { 'content-type': 'text/html' }, body: JSON.stringify(manifest()) }],
    ['broken JSON', { headers: JSON_TYPE, body: '{' }],
    ['more than 64 KB', { headers: JSON_TYPE, body: JSON.stringify(manifest({ filler: 'x'.repeat(65_536) })) }],
    ['a redirect', { ...to('https://site.example/other'), headers: { ...JSON_TYPE, location: 'https://site.example/other' } }],
    ['an address of its own choice', { headers: JSON_TYPE, body: JSON.stringify(manifest({ artifacts: { 'darwin-arm64': { format: 'dmg', url: `https://evil.example/${name}`, sha256, size: 5 } } })) }],
    ['a retraction without a reason', { headers: JSON_TYPE, body: JSON.stringify(manifest({ retracted: true })) }],
    ['a tag of another version', { headers: JSON_TYPE, body: JSON.stringify(manifest({ tag: 'v9.9.9' })) }],
    ['a preview called a release', { headers: JSON_TYPE, body: JSON.stringify(manifest({ channel: 'release' })) }],
  ])('refuses %s', async (_name, answer) => {
    await expect(read(answer)).rejects.toMatchObject({ code: 'manifest_invalid' })
    expect(requests).toHaveLength(1)
  })

  it('says offline without a network, and gives up on a server that does not answer', async () => {
    await expect(readManifest(serve({}), FEED, { signal: never })).rejects.toMatchObject({ code: 'offline' })
    vi.useFakeTimers()
    const silent: Transport = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
    const waiting = expect(readManifest(silent, FEED, { signal: never })).rejects.toMatchObject({ code: 'timed_out' })
    await vi.advanceTimersByTimeAsync(15_000)
    await waiting
  })
})

describe('A download', () => {
  const get = (answers: Record<string, Answer | Answer[]>, signal: AbortSignal = never, onProgress = (_received: number) => {}) => downloadPackage(serve(answers), offer, file, { signal, onProgress })

  it('follows GitHub to its storage and keeps only the finished file', async () => {
    const progress: number[] = []
    await get({ [base + name]: to(storage), [storage]: { body: bytes } }, never, received => progress.push(received))
    expect(readFileSync(file)).toEqual(bytes)
    expect(readdirSync(dir)).toEqual([name])
    expect(progress.at(-1)).toBe(bytes.length)
    expect(requests.map(({ url }) => url)).toEqual([base + name, storage])
    // Nothing on any hop tells one author from another
    for (const { headers } of requests) expect(headers).toEqual({ 'User-Agent': 'visCreative-Updater', 'Accept-Language': 'en', 'Accept': '*/*' })
    expect(await matchesOffer(file, offer)).toBe(true)
  })

  const flipped = Buffer.from(bytes)
  flipped[3]! ^= 1
  it.each<[string, Buffer, string]>([
    ['one flipped bit', flipped, 'checksum_mismatch'], ['a byte too many', Buffer.concat([bytes, Buffer.from('x')]), 'size_mismatch'], ['a byte too few', bytes.subarray(1), 'size_mismatch'],
  ])('leaves nothing after %s', async (_name, body, code) => {
    await expect(get({ [base + name]: { body } })).rejects.toMatchObject({ code })
    expect(readdirSync(dir)).toEqual([])
  })

  it.each([
    ['another host', 'https://evil.example/file'], ['a host that only ends like it', 'https://xrelease-assets.githubusercontent.com/f'], ['HTTP', storage.replace('https', 'http')],
    ['another port', 'https://release-assets.githubusercontent.com:8443/f'], ['a login', 'https://me@release-assets.githubusercontent.com/f'], ['a relative address', '/f'], ['nothing', ''],
  ])('is never sent on to %s', async (_name, location) => {
    await expect(get({ [base + name]: to(location), [location]: { body: bytes } })).rejects.toMatchObject({ code: 'redirect_blocked' })
    expect(requests).toHaveLength(1)
    expect(readdirSync(dir)).toEqual([])
  })

  it('stops at the fourth redirect, and at any other status', async () => {
    await expect(get({ [base + name]: to(storage), [storage]: [to(storage), to(storage), to(storage), { body: bytes }] })).rejects.toMatchObject({ code: 'redirect_blocked' })
    expect(requests).toHaveLength(4)
    for (const status of [206, 404, 500]) await expect(get({ [base + name]: { status, body: bytes } })).rejects.toMatchObject({ code: 'offline' })
    expect(existsSync(file)).toBe(false)
  })

  it('leaves nothing after a cancel, a lost connection or a full disk', async () => {
    const cancel = new AbortController()
    const reason = new Error('cancelled')
    await expect(get({ [base + name]: { body: bytes } }, cancel.signal, () => cancel.abort(reason))).rejects.toBe(reason)
    const lost = (async function* () { yield bytes.subarray(0, 5); throw new Error('ECONNRESET') })()
    await expect(get({ [base + name]: { body: lost } })).rejects.toMatchObject({ code: 'offline' })
    expect(readdirSync(dir)).toEqual([])
    await expect(downloadPackage(serve({ [base + name]: { body: bytes } }), offer, join(dir, 'missing', name), { signal: never, onProgress() {} })).rejects.toMatchObject({ code: 'disk_error' })
    expect(discarded).toBe(3)
  })

  it('does not take a changed or missing file for the offered one', async () => {
    expect(await matchesOffer(file, offer)).toBe(false)
    writeFileSync(file, flipped)
    expect(await matchesOffer(file, offer)).toBe(false)
    writeFileSync(file, bytes)
    expect(await matchesOffer(file, offer)).toBe(true)
  })
})

describe('The second origin', () => {
  const SUMS = `${base}SHA256SUMS`
  const other = `${'b'.repeat(64)}  visCreative-${offer.version}-win-x64-setup.exe\n`
  const confirm = (body: string) => confirmChecksum(serve({ [SUMS]: to(storage), [storage]: { body } }), offer, never)

  it('confirms the hash of the feed', async () => { await expect(confirm(`${other}${sha256}  ${name}\n`)).resolves.toBeUndefined() })

  it.each([
    ['another hash', `${'a'.repeat(64)}  ${name}\n`, 'checksum_mismatch'], ['no line', other, 'checksums_unavailable'], ['two lines', `${sha256}  ${name}\n`.repeat(2), 'checksums_unavailable'],
    ['a malformed line', `${sha256} ${name}\n`, 'checksums_unavailable'], ['a longer name', `${sha256}  ${name}.old\n`, 'checksums_unavailable'], ['more than 4 KB', `${sha256}  ${name}\n${'#'.repeat(4096)}`, 'checksums_unavailable'],
  ])('refuses %s', async (_name, body, code) => { await expect(confirm(body)).rejects.toMatchObject({ code }) })

  it('refuses when it cannot be asked', async () => {
    await expect(confirmChecksum(serve({}), offer, never)).rejects.toMatchObject({ code: 'checksums_unavailable' })
    await expect(confirmChecksum(serve({ [SUMS]: { status: 404 } }), offer, never)).rejects.toMatchObject({ code: 'checksums_unavailable' })
  })
})
