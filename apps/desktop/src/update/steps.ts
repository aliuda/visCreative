import { ActivityCounts, PROTOCOL_VERSION, type UpdateBlock, type UpdateErrorCode, type UpdateReadiness } from '@vis/protocol'
import type { WebHost } from '../../../web/src/host/server'
import { studiodAbsent, type StudiodLink } from '../../../web/src/host/studiod-link'
import { bounded, pause } from './bounded'
import type { InstallSteps, Refusal } from './controller'
import type { DaemonOwner } from './daemon-owner'
import { UpdateError } from './feed'
import type { ShellEvents } from './shell-events'

const LIMITS = {
  /** The page saves and answers */
  page: 10_000,
  /** Connecting to the daemon and its greeting, or one answer from it */
  answer: 5000,
  /** A second start's opt-out reaches the daemon */
  declared: 10_000,
  /** The progress window appears, or the other windows have really closed */
  windows: 15_000,
  /** An attempt to start the daemon that was under way ends, and the host's connections are gone */
  release: 40_000,
  daemonExit: 30_000,
  /** A daemon is there again */
  attach: 45_000,
  appExit: 60_000,
  poll: 100,
  again: 1000,
}

export type StepDeps = {
  /** Gives up and destroys its socket when the signal aborts */
  openLink(signal: AbortSignal): Promise<StudiodLink>
  host(): Pick<WebHost, 'pause' | 'releaseLinks' | 'resume'> | undefined
  daemon: Pick<DaemonOwner, 'suspend' | 'resume' | 'attach'>
  events: Pick<ShellEvents, 'setClosing' | 'declared'>
  windows: {
    /** Asks the page to save and to stop taking input; true at once when no page is open. */
    ask(): Promise<UpdateReadiness>
    showProgress(): Promise<void>
    /** Closes every other window the ordinary way. False when a page objects. Closes no further one once the signal aborts. */
    closeOthers(signal: AbortSignal): Promise<boolean>
    /** Opens the main window again, or lets the page take input, and then takes the progress window away. */
    restore(): Promise<void>
  }
  /** The app's own connection, which watches the daemon */
  stopWatching(): void
  alive(pid: number): boolean
  quit(): void
  limits?: Partial<typeof LIMITS>
}

const blocked = (block: UpdateBlock): Refusal => ({ blocked: block })
const late = (code: UpdateErrorCode, what: string) => () => new UpdateError(code, what)
const countsOf = (value: unknown): ActivityCounts => ActivityCounts.catch({ activeTurns: 0, activeJobs: 0, activeMediaTasks: 0, activeScriptBatches: 0, activeHandOvers: 0, activeTransfers: 0, activeOperations: 1 }).parse(value)

/**
 * RFC 0065: the app's side of an install. Nothing here is forced: whatever objects is reported, and everything comes back.
 * Every wait has an end, because a daemon that hangs accepts connections and says nothing, and once the windows are closed
 * nobody could cancel. What could not be observed in time counts as a refusal.
 */
export function createInstallSteps(deps: StepDeps): InstallSteps {
  const limits = { ...LIMITS, ...deps.limits }
  /** The daemon that was asked to stop and may be on its way out */
  let leaving: number | undefined

  const connect = (signal?: AbortSignal, ms = limits.answer) =>
    bounded(deps.openLink, { ms, signal, late: late('service_unconfirmed', 'The daemon accepted a connection and did not greet it'), discard: link => link.close() })
  const ask = (link: StudiodLink, method: string, params: unknown, signal?: AbortSignal) =>
    bounded(() => link.call(method, params), { ms: limits.answer, signal, late: late('service_unconfirmed', `The daemon did not answer ${method}`) })
  /**
   * What a second start said has to be heard before the daemon goes (RFC 0063); without a proof of that the daemon stays.
   * `connected`: a daemon has greeted us, so "there was none to tell" does not count.
   */
  const optOutsHeard = async (connected: boolean) => {
    try { await bounded(() => deps.events.declared(connected), { ms: limits.declared, late: () => new Error('too late') }) } catch (error) {
      throw new UpdateError('service_unconfirmed', `An opt-out did not reach the daemon (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  /** Only a daemon that says so in this link's own greeting refuses an upgrade while it works; an older one would just stop. */
  async function guarded(signal?: AbortSignal): Promise<{ link: StudiodLink; pid: number } | Refusal> {
    const link = await connect(signal)
    const { protocolVersion, upgrade } = link.server
    if (protocolVersion === PROTOCOL_VERSION && upgrade?.guard === 1) return { link, pid: upgrade.pid }
    link.close()
    return blocked({ kind: 'service_outdated' })
  }

  /** 'unknown' is anything but a greeting or a proven absence, such as a socket that is accepted and stays silent. */
  async function presence(ms: number): Promise<'answers' | 'absent' | 'unknown'> {
    try { (await connect(undefined, Math.max(1, Math.min(ms, limits.answer)))).close(); return 'answers' } catch (error) { return studiodAbsent(error) ? 'absent' : 'unknown' }
  }

  return {
    async inspect(signal) {
      const found = await guarded(signal)
      if ('blocked' in found) return found
      try {
        for (let again = 0; ; again++) {
          const counts = countsOf(await ask(found.link, 'runtime.activity', {}, signal))
          const { activeOperations, ...work } = counts
          const working = Object.values(work).some(count => count > 0)
          if (!working && !activeOperations) return { daemon: found.pid }
          // A request on its own is usually over in a moment
          if (working || again === 3) return blocked({ kind: 'work', counts })
          await pause(limits.again, signal)
        }
      } finally { found.link.close() }
    },

    async close() {
      deps.events.setClosing(true)
      const pausing = deps.host()?.pause()
      if (pausing && !pausing.paused) return blocked({ kind: 'transfers', count: pausing.transfers })
      const silent = Symbol('silent')
      const answer = await bounded(deps.windows.ask, { ms: limits.page, late: () => silent }).catch(error => { if (error === silent) return 'unsaved'; throw error })
      if (answer !== 'ready') return blocked({ kind: 'unsaved' })
      // Shown first, so there is never a last window to quit on
      await bounded(deps.windows.showProgress, { ms: limits.windows, late: late('timed_out', 'The progress window did not appear') })
      if (!await bounded(deps.windows.closeOthers, { ms: limits.windows, late: late('timed_out', 'A window did not close') })) return blocked({ kind: 'unsaved' })
      await bounded(deps.daemon.suspend, { ms: limits.release, late: late('timed_out', 'The daemon was still being started') })
      deps.stopWatching()
      await bounded(() => deps.host()?.releaseLinks(), { ms: limits.release, late: late('timed_out', 'The web host kept a connection') })
    },

    async stop() {
      let sent = false
      try {
        for (let again = 0; ; again++) {
          await optOutsHeard(false)
          const found = await guarded()
          if ('blocked' in found) return found
          const { link, pid } = found
          try {
            // Another start may have come while that greeting was on its way. No event comes in between this and the request.
            await optOutsHeard(true)
            leaving = pid
            sent = true
            const reply = await ask(link, 'runtime.shutdown', { reason: 'upgrade' })
            // Without the daemon's own yes its end proves nothing: it may have crashed before it looked for work
            if (reply?.accepted !== true) throw new UpdateError('service_unconfirmed')
            const deadline = Date.now() + limits.daemonExit
            while (!link.closed || deps.alive(pid) || await presence(deadline - Date.now()) !== 'absent') {
              if (Date.now() >= deadline) throw new UpdateError('service_stuck')
              await pause(limits.poll)
            }
            leaving = undefined
            return
          } catch (error) {
            const refusal = (error as { code?: string; data?: { reason?: string; params?: unknown } })
            if (refusal.code !== 'busy') throw error
            // It said no, so it stays
            leaving = undefined
            if (refusal.data?.reason !== 'runtime.upgrade_other_client') return blocked({ kind: 'work', counts: countsOf(refusal.data?.params) })
            // Our own connections may not have been noticed as closed yet
            if (again === 5) return blocked({ kind: 'other_client' })
          } finally { link.close() }
          await pause(limits.poll)
        }
      } catch (error) {
        throw error instanceof UpdateError ? error : new UpdateError(sent ? 'service_unconfirmed' : 'install_failed', error instanceof Error ? error.message : undefined)
      }
    },

    async quit() {
      deps.quit()
      await pause(limits.appExit)
      throw new UpdateError('timed_out')
    },

    async restore() {
      // A daemon that agreed cannot take it back: it ends, and the next one starts. One that never heard us still answers.
      const deadline = Date.now() + limits.daemonExit
      while (leaving !== undefined && deps.alive(leaving) && Date.now() < deadline && await presence(deadline - Date.now()) !== 'answers') await pause(limits.poll)
      leaving = undefined
      deps.daemon.resume()
      try { await bounded(deps.daemon.attach, { ms: limits.attach, late: late('timed_out', 'No daemon answered') }) } finally {
        // Each on its own: the author gets a window back even when something before it failed
        try { deps.host()?.resume() } finally {
          deps.events.setClosing(false)
          await bounded(deps.windows.restore, { ms: limits.windows, late: late('timed_out', 'The window did not come back') })
        }
      }
    },
  }
}
