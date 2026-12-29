import { TelemetryResponse, type TelemetrySender as SenderIdentity } from '@vis/protocol'

export type QueuedRow = { seq: number; payload: string }
export type SenderDeps = {
  endpoint: string
  fetch: typeof fetch
  now: () => number
  /** undefined while nothing may be sent */
  sender(): SenderIdentity | undefined
  batch(envelopeBytes: number): QueuedRow[]
  settle(results: { seq: number; stored: boolean }[]): void
  /** 410: this app version is switched off */
  disabled(version: string): void
}

const TIMEOUT_MS = 5000
const MIN_BACKOFF_MS = 60_000
const MAX_BACKOFF_MS = 6 * 60 * 60_000
/** Fifty results are far below this; anything longer is not our server's answer. */
const MAX_RESPONSE_BYTES = 64 * 1024

type Answer = { kind: 'results'; results: { seq: number; stored: boolean }[] } | { kind: 'split' } | { kind: 'disabled' } | { kind: 'retry'; afterMs?: number }

/** Seconds or an HTTP date, as RFC 9110 allows. */
function retryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined
  const at = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isFinite(at) && at > 0 ? at : undefined
}

async function readBounded(response: Response): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > MAX_RESPONSE_BYTES) throw new Error('Telemetry response is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** RFC 0063 delivery: one request at a time, each row deleted only once the server has answered for it. */
export function createTelemetrySender(deps: SenderDeps) {
  let inFlight: AbortController | undefined
  let notBefore = 0
  let backoff = 0

  async function request(rows: QueuedRow[], sender: SenderIdentity, signal: AbortSignal): Promise<Answer> {
    const body = `{"sender":${JSON.stringify(sender)},"rows":[${rows.map(row => row.payload).join(',')}]}`
    let response: Response
    let text: string
    try {
      // A redirect would send the rows to a host nobody agreed to
      response = await deps.fetch(deps.endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'error', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) })
      text = await readBounded(response)
    } catch { return { kind: 'retry' } }
    if (response.status === 410) return { kind: 'disabled' }
    if (response.status === 400 || response.status === 413) return { kind: 'split' }
    if (response.status !== 200) {
      const afterMs = retryAfter(response.headers.get('retry-after'), deps.now())
      return { kind: 'retry', ...(afterMs === undefined ? {} : { afterMs }) }
    }
    try {
      const results = TelemetryResponse.parse(JSON.parse(text)).results.flatMap(({ index, status }) => rows[index] ? [{ seq: rows[index].seq, stored: status !== 'rejected' }] : [])
      // An answer about none of the rows would be asked for again at once, forever
      return results.length ? { kind: 'results', results } : { kind: 'retry' }
    } catch { return { kind: 'retry' } }
  }

  /** Sends rows and, when the whole batch is refused, its halves. False when sending has to stop for now. */
  async function deliver(rows: QueuedRow[], signal: AbortSignal): Promise<boolean> {
    const sender = deps.sender()
    if (!sender || signal.aborted) return false
    const answer = await request(rows, sender, signal)
    // Turned off, purged or closed while waiting: whatever came back is no longer ours to act on
    if (signal.aborted) return false
    if (answer.kind === 'results') { deps.settle(answer.results); backoff = 0; return true }
    if (answer.kind === 'disabled') { deps.disabled(sender.app_version); return false }
    if (answer.kind === 'split') {
      if (rows.length === 1) { deps.settle([{ seq: rows[0]!.seq, stored: false }]); return true }
      const half = Math.ceil(rows.length / 2)
      return await deliver(rows.slice(0, half), signal) && await deliver(rows.slice(half), signal)
    }
    backoff = Math.min(MAX_BACKOFF_MS, backoff ? backoff * 2 : MIN_BACKOFF_MS)
    notBefore = deps.now() + Math.min(MAX_BACKOFF_MS, Math.max(backoff, answer.afterMs ?? 0))
    return false
  }

  return {
    /** Sends what is queued. Callers never wait for it; the promise is for tests. */
    async flush(): Promise<void> {
      if (inFlight || deps.now() < notBefore) return
      const controller = inFlight = new AbortController()
      try {
        for (;;) {
          const sender = deps.sender()
          if (!sender || controller.signal.aborted) return
          const rows = deps.batch(Buffer.byteLength(JSON.stringify(sender)) + 32)
          if (!rows.length || !await deliver(rows, controller.signal)) return
        }
      } finally { if (inFlight === controller) inFlight = undefined }
    },
    abort() {
      inFlight?.abort()
      inFlight = undefined
    },
  }
}
export type TelemetrySender = ReturnType<typeof createTelemetrySender>
