import type { MethodParams } from '@vis/protocol'

export type StartupRecord = MethodParams<'telemetry.record'> & { event: 'startup_finished' }

/** A page that has not connected by then is reported as failed at the stage it reached. */
const TIMEOUT_MS = 60_000

/**
 * RFC 0063 `startup_finished`: from launch to a page that talks to the daemon, once per launch. Nothing exists to report to
 * before the daemon is attached, so a failure until then stays out. Whether anything is kept is the daemon's decision.
 */
export function createStartupReport(deps: { record(event: StartupRecord): Promise<void>; now?: () => number; timeoutMs?: number }) {
  const now = deps.now ?? Date.now
  const began = now()
  let attach: 'started' | 'reused' | undefined
  let stage: StartupRecord['stage'] = 'web_host'
  let done = false
  let timer: ReturnType<typeof setTimeout> | undefined

  async function finish(outcome: StartupRecord['outcome']) {
    if (done || !attach) return
    done = true
    if (timer) clearTimeout(timer)
    // The page can connect before its load event
    if (outcome === 'succeeded') stage = 'hello'
    // A report that cannot be delivered is dropped; the app behaves the same either way
    await deps.record({ event: 'startup_finished', outcome, stage, attach, durationMs: Math.max(0, Math.round(now() - began)) }).catch(() => {})
  }
  return {
    attached(how: 'started' | 'reused') { attach ??= how },
    reached(next: 'ui_load' | 'hello') {
      if (done) return
      stage = next
      timer ??= setTimeout(() => { void finish('failed') }, deps.timeoutMs ?? TIMEOUT_MS)
      timer.unref?.()
    },
    ready: () => finish('succeeded'),
    failed: () => finish('failed'),
    /** The window went away before the page connected: neither a success nor a failure. */
    dismiss() { done = true; if (timer) clearTimeout(timer) },
  }
}
