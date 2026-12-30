import { net, session } from 'electron'
import type { Transport } from './feed'

/**
 * RFC 0065: requests in a session of their own that lives in memory and has no cookies, credentials, cache or referrer. A
 * redirect is not followed: it is handed back as an answer, and feed.ts decides. The system's proxy settings apply. What really
 * goes out is checked in e2e/updater-wire.e2e.ts.
 */
export function electronTransport(): Transport {
  const isolated = session.fromPartition('vis-updater', { cache: false })
  // Outside macOS a new session fetches a dictionary for the author's language from a Google server, although nothing is typed
  // here. Only an empty list right away prevents that: switching the checker off is too late, and webRequest does not see it.
  isolated.setSpellCheckerLanguages([])
  return (url, { headers, signal }) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const request = net.request({ url, session: isolated, redirect: 'manual', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' })
    const abort = () => request.abort()
    signal.addEventListener('abort', abort, { once: true })
    request.on('close', () => signal.removeEventListener('abort', abort))
    for (const [name, value] of Object.entries(headers)) request.setHeader(name, value)
    request.on('redirect', (status, _method, location) => resolve({ status, headers: { location }, body: (async function* () {})(), discard() {} }))
    request.on('response', response => resolve({
      status: response.statusCode,
      headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), Array.isArray(value) ? value[0] : value])),
      // Electron's message is a readable stream, which its types leave out
      body: response as unknown as AsyncIterable<Uint8Array>,
      discard: abort,
    }))
    request.on('error', reject)
    request.on('abort', () => reject(signal.reason ?? new Error('aborted')))
    request.end()
  })
}
