// RFC 0065: what the updater really puts on the wire. The unit tests see the headers it asks for; Chromium adds its own
// afterwards, so this runs the real transport in a real Electron against a local HTTPS server that plays all three hosts.
// Nothing leaves the machine.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { UPDATE_FEED } from '../../../runtime/build-info'
import { removeTempDir } from '../../web/e2e/platform'
import { assetName, type UpdateOffer } from '../src/update/feed'

const electronBinary = createRequire(import.meta.url)('electron') as unknown as string
const bytes = Buffer.from('a package of some bytes')
const offer: UpdateOffer = { version: '0.2.0-preview.9', platform: 'darwin-arm64', sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, publishedAt: '2026-12-30T00:00:00Z' }
const name = assetName(offer.version, offer.platform)
type Seen = { host: string; path: string; headers: [string, string][] }

let dir: string
let server: Server
let seen: Seen[]

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-wire-'))
  seen = []
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' })
  const manifest = { schemaVersion: 1, version: offer.version, tag: `v${offer.version}`, channel: 'preview', publishedAt: offer.publishedAt, retracted: false, artifacts: { [offer.platform]: { format: 'dmg', url: `https://github.com/aliuda/visCreative/releases/download/v${offer.version}/${name}`, sha256: offer.sha256, size: offer.size } } }
  server = createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, (req, res) => {
    const headers: [string, string][] = []
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.push([req.rawHeaders[i]!.toLowerCase(), req.rawHeaders[i + 1]!])
    const host = req.headers.host!
    seen.push({ host, path: req.url!, headers })
    // Everything a server can do to recognize somebody the next time
    const hints = 'Sec-CH-UA, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Model, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version, Device-Memory, DPR, Downlink, ECT, RTT, Viewport-Width'
    res.setHeader('Set-Cookie', ['track=1; Path=/; Secure; SameSite=None; Max-Age=86400', 'visit=1; Path=/'])
    res.setHeader('Accept-CH', hints)
    res.setHeader('Critical-CH', 'Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version')
    if (host === new URL(UPDATE_FEED).host) {
      res.setHeader('ETag', '"1"')
      if (req.headers['if-none-match']) { res.statusCode = 304; return res.end() }
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify(manifest))
    }
    if (host === 'github.com') { res.statusCode = 302; res.setHeader('Location', `https://release-assets.githubusercontent.com/${req.url!.split('/').at(-1)}?sig=1`); return res.end() }
    res.end(req.url!.startsWith('/SHA256SUMS') ? `${offer.sha256}  ${name}\n` : bytes)
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  await build({ entryPoints: [fileURLToPath(new URL('./updater-wire-main.ts', import.meta.url))], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: join(dir, 'main.cjs'), logLevel: 'error' })
})
afterAll(async () => {
  server.closeAllConnections()
  await new Promise(resolve => { server.close(resolve) })
  removeTempDir(dir)
})

it('sends the same few headers on every hop, whoever asks and whatever a server tried to leave behind', async () => {
  // A hosted runner has neither a display nor the setuid sandbox helper, and this loads no page
  const flags = process.platform === 'linux' ? ['--ozone-platform=headless', '--no-sandbox', '--disable-gpu'] : []
  const env: NodeJS.ProcessEnv = { ...process.env, WIRE_PORT: String((server.address() as AddressInfo).port), WIRE_DIR: dir, WIRE_FEED: UPDATE_FEED, WIRE_OFFER: JSON.stringify(offer) }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electronBinary, [...flags, join(dir, 'main.cjs')], { env, stdio: 'ignore' })
  await new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve) })
  const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'))
  // The cookies were really there to be sent, and the author's language is another one
  expect(report).toMatchObject({ locale: 'de', persistent: false, cookies: expect.arrayContaining(['prior_before', 'prior_between']) })
  expect(readFileSync(join(dir, 'package'))).toEqual(bytes)

  const feed = { host: new URL(UPDATE_FEED).host, path: new URL(UPDATE_FEED).pathname }
  const at = (file: string) => [{ host: 'github.com', path: `/aliuda/visCreative/releases/download/v${offer.version}/${file}` }, { host: 'release-assets.githubusercontent.com', path: `/${file}?sig=1` }]
  const control = seen.pop()!
  expect(seen.map(({ host, path }) => ({ host, path }))).toEqual([feed, feed, ...at('SHA256SUMS'), ...at(name), feed])
  // Exact, so a header that Chromium starts to add fails here
  const always = { 'connection': 'keep-alive', 'user-agent': 'visCreative-Updater', 'accept-language': 'en', 'accept-encoding': 'gzip, deflate, br, zstd', 'sec-fetch-site': 'none', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty' }
  const fresh = { ...always, 'accept': 'application/json', 'cache-control': 'no-cache' }
  const file = { ...always, accept: '*/*' }
  const expected = [fresh, { ...always, 'accept': 'application/json', 'if-none-match': '"1"' }, file, file, file, file, fresh]
  for (const [index, { host, headers }] of seen.entries()) {
    expect(Object.fromEntries(headers), `request ${index + 1} to ${host}`).toEqual({ ...expected[index], host })
    // No header twice, which an object would hide
    expect(new Set(headers.map(([header]) => header)).size).toBe(headers.length)
  }
  // The same session and server without the updater's care: this is what the assertions above would catch
  expect(Object.fromEntries(control.headers).cookie).toContain('prior_before=author-1')
}, 60_000)
