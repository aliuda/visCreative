import { setTimeout as sleep } from 'node:timers/promises'

const RETRY_DELAYS_MS = [1_000, 3_000, 9_000]
// ENOTFOUND and ECONNREFUSED are absent on purpose: they usually mean an offline machine or a stopped
// proxy, which should fail at once. The 90 s timeout is absent too, so a stalled download is not repeated.
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'])

async function attempt(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(90_000) })
  if (!response.ok) {
    // Release the connection before a retry; a failure here must not hide the HTTP status.
    await response.body?.cancel().catch(() => {})
    const error = new Error(`Font download returned HTTP ${response.status}: ${url}`)
    error.transient = response.status === 429 || response.status >= 500
    throw error
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 64 * 1024 ** 2) throw new Error(`Font download exceeds 64 MB: ${url}`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function downloadFont(url, delaysMs = RETRY_DELAYS_MS) {
  for (let retry = 0; ; retry++) {
    try {
      return await attempt(url)
    } catch (error) {
      // fetch reports network failures as a generic TypeError and keeps the code on its cause.
      const code = error.cause?.code
      if (retry >= delaysMs.length || !(error.transient || TRANSIENT_CODES.has(code))) throw error
      console.warn(`${error.message}${code ? ` (${code}): ${url}` : ''}; retry ${retry + 1} of ${delaysMs.length} in ${delaysMs[retry]} ms`)
      await sleep(delaysMs[retry])
    }
  }
}
