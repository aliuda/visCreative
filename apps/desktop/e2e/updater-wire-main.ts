// The main process of updater-wire.e2e.ts: the updater's own transport and feed code in a real Electron, without a window.
//   WIRE_PORT  the local HTTPS server that every name leads to
//   WIRE_DIR   where the package and the report go
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, net, session } from 'electron'
import { electronTransport } from '../src/update/electron-transport'
import { confirmChecksum, downloadPackage, readManifest, type UpdateOffer } from '../src/update/feed'

const { WIRE_PORT, WIRE_DIR, WIRE_FEED, WIRE_OFFER } = process.env as Record<string, string>
// Every address stays the one the app really asks for; only where it leads to is local, and no proxy is asked
app.commandLine.appendSwitch('host-resolver-rules', `MAP * 127.0.0.1:${WIRE_PORT}`)
app.commandLine.appendSwitch('no-proxy-server')
app.commandLine.appendSwitch('lang', 'de')
app.setPath('userData', join(WIRE_DIR!, 'profile'))

async function run() {
  const signal = AbortSignal.timeout(30_000)
  const offer = JSON.parse(WIRE_OFFER!) as UpdateOffer
  const transport = electronTransport()
  // The same session the transport uses: it is found by its name
  const isolated = session.fromPartition('vis-updater', { cache: false })
  isolated.setCertificateVerifyProc((_request, callback) => callback(0))
  const origins = [new URL(WIRE_FEED!).origin, 'https://github.com', 'https://release-assets.githubusercontent.com']
  const seed = async (when: string) => { for (const url of origins) await isolated.cookies.set({ url, name: `prior_${when}`, value: 'author-1', secure: true, sameSite: 'no_restriction', expirationDate: Date.now() / 1000 + 86_400 }) }
  await seed('before')
  const first = await readManifest(transport, WIRE_FEED!, { signal })
  // By now the servers have set cookies of their own and asked for client hints
  await readManifest(transport, WIRE_FEED!, { signal, cached: { etag: first.etag!, manifest: first.manifest } })
  await seed('between')
  await confirmChecksum(transport, offer, signal)
  await downloadPackage(transport, offer, join(WIRE_DIR!, 'package'), { signal, onProgress() {} })
  await readManifest(transport, WIRE_FEED!, { signal })
  await new Promise<void>((resolve, reject) => {
    const control = net.request({ url: WIRE_FEED!, session: isolated, credentials: 'include' })
    control.on('response', response => { response.on('data', () => {}); response.on('end', () => resolve()) })
    control.on('error', reject)
    control.end()
  })
  return { locale: app.getLocale(), cookies: (await isolated.cookies.get({})).map(cookie => cookie.name).sort(), persistent: isolated.isPersistent() }
}

void app.whenReady().then(run).then(
  report => writeFileSync(join(WIRE_DIR!, 'report.json'), JSON.stringify(report)),
  error => writeFileSync(join(WIRE_DIR!, 'report.json'), JSON.stringify({ error: String(error?.stack ?? error) })),
).finally(() => app.exit(0))
