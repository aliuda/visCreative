import type { TurnSpeed, TurnTiming } from '@vis/protocol'

const WINDOW_MS = 3000
const SILENCE_MS = 2000
const UPDATE_MS = 1000
type Sample = { at: number; units: number }
type Options = {
  sessionId: string
  turnId: string
  emit: (event: TurnSpeed) => void
  now?: () => number
}

// One estimated token per Han, kana or Hangul code point, one per four other code points.
// Keep quarter units across chunks so splitting a word does not change its weight.
function units(text: string) {
  let count = 0
  for (const point of text) count += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(point) ? 4 : 1
  return count
}

/** One dispatch, including internal retries. Retain numeric samples only, never the Agent's text. */
export class TurnClock {
  private started?: number
  private first?: number
  private ended = false
  private reliable = true
  private readonly pauses = new Map<string, number>()
  private readonly intervals: { start: number; end: number }[] = []
  private samples: Sample[] = []
  private message: string | undefined
  private lastResume = -Infinity
  private lastUpdate = -Infinity
  private visible = false
  private queued: ReturnType<typeof setTimeout> | undefined
  private expiry: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly options: Options) {}

  get closed() { return this.ended }

  now() { return this.options.now?.() ?? performance.now() }

  start(at = this.now()) {
    if (this.ended) return
    if (this.started === undefined) this.started = at
    else this.segment()
  }

  uncertain() { this.reliable = false }

  pause(key: string, at = this.now()) {
    if (this.ended || this.pauses.has(key)) return
    this.pauses.set(key, at)
    this.segment()
  }

  resume(key: string, at = this.now()) {
    if (this.ended) return
    const start = this.pauses.get(key)
    if (start === undefined || start > at) this.uncertain()
    else this.intervals.push({ start, end: at })
    this.pauses.delete(key)
    this.lastResume = Math.max(at, this.lastResume)
    this.segment()
  }

  thought(piece: string, at = this.now()) {
    this.firstOutput(piece, at)
  }

  private firstOutput(piece: string, at: number) {
    if (this.ended || this.started === undefined || at < this.started || !piece.trim()) return
    this.first = Math.min(this.first ?? at, at)
  }

  text(piece: string, messageId?: string, at = this.now()) {
    if (this.ended || this.started === undefined || at < this.started || !piece) return
    this.firstOutput(piece, at)
    if (this.pauses.size) {
      if (piece.trim() && [...this.pauses.keys()].some(key => key.startsWith('tool:'))) this.uncertain()
      return
    }
    // A native approval can finish before the dispatch handshake releases earlier buffered deltas.
    // Such deltas can still establish first output, but belong to an already closed segment.
    if (at < this.lastResume) return
    const last = this.samples.at(-1)
    if (last && (at - last.at >= SILENCE_MS || at < last.at || messageId !== this.message)) this.segment()
    if (!this.samples.length && !piece.trim()) return
    this.message = messageId
    const now = this.now()
    if (now - at > WINDOW_MS) return
    this.samples.push({ at, units: units(piece) })
    this.trim(now)
    // Retain earlier samples for a contiguous backlog, but publish only once a recent piece arrives.
    if (now - at >= SILENCE_MS) return
    clearTimeout(this.expiry)
    this.expiry = setTimeout(() => this.segment(), Math.ceil(SILENCE_MS - (now - at)))
    this.expiry.unref()
    if (!this.queued) this.update()
  }

  private trim(now: number) {
    while (this.samples.length && this.samples[0]!.at < now - WINDOW_MS) this.samples.shift()
  }

  private update() {
    this.queued = undefined
    const now = this.now()
    const last = this.samples.at(-1)
    if (!last || this.ended) return
    if (now - last.at >= SILENCE_MS) return this.segment()
    this.trim(now)
    if (this.samples.length < 3) return
    const span = last.at - this.samples[0]!.at
    if (span < 500) return
    const wait = this.lastUpdate + UPDATE_MS - now
    if (wait > 0) {
      this.queued = setTimeout(() => this.update(), Math.ceil(wait))
      this.queued.unref()
      return
    }
    // The first sample supplies the time origin, not tokens produced during this interval.
    const total = this.samples.reduce((sum, sample, index) => index ? sum + sample.units : sum, 0)
    this.lastUpdate = now
    this.visible = true
    this.emit(total * 250 / span)
  }

  private latency() {
    return this.first !== undefined && this.started !== undefined ? { firstOutputMs: Math.round(this.first - this.started) } : {}
  }

  private emit(live: number | null) {
    const { sessionId, turnId, emit } = this.options
    // A closing UI transport must not interrupt an approval or fail the turn.
    try { emit({ sessionId, turnId, live, ...this.latency() }) } catch { /* Transient delivery is best effort. */ }
  }

  segment() {
    clearTimeout(this.queued)
    clearTimeout(this.expiry)
    this.queued = this.expiry = undefined
    this.samples = []
    this.message = undefined
    if (this.visible) {
      this.visible = false
      this.emit(null)
    }
  }

  close(status: 'completed' | 'failed' | 'interrupted', at = this.now()): TurnTiming | undefined {
    if (this.ended) return
    this.ended = true
    this.segment()
    if (status !== 'completed' || this.started === undefined) return
    const timing: TurnTiming = this.latency()
    if (this.reliable && !this.pauses.size) {
      // Native callbacks replayed after acceptance may precede an already resolved approval.
      // Merge by timestamp, not callback order, clipping each interval to the prompt boundary.
      let cursor = this.started
      let active = 0
      for (const { start, end } of this.intervals.sort((a, b) => a.start - b.start)) {
        active += Math.max(0, Math.min(at, start) - cursor)
        cursor = Math.max(cursor, end)
      }
      const activeMs = Math.round(active + Math.max(0, at - cursor))
      if (activeMs > 0) timing.activeMs = activeMs
    }
    return timing.activeMs !== undefined || timing.firstOutputMs !== undefined ? timing : undefined
  }
}
