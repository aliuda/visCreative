import type { ClientDeclaration } from '@vis/protocol'
import { studiodAbsent } from '../../../web/src/host/studiod-link'
import { adoptSecondInstance } from '../launcher'

/**
 * What the app does on its own events, and what changes while it closes for an update (RFC 0065): then no editor opens, and
 * the app does not end early. A second start may still bring an opt-out (RFC 0063), which is taken over before anything is
 * decided about windows.
 */
export function createShellEvents(deps: {
  client: ClientDeclaration | undefined
  /** One short connection that says what `client` says now. It must not start a daemon, and it has to end by itself. */
  declare(): Promise<void>
  platform: NodeJS.Platform
  showMain(): void
  showProgress(): void
  hasMain(): boolean
  quit(): void
}) {
  let closing = false
  const declarations = new Set<Promise<void>>()
  /** An opt-out that a daemon may be running without having heard: saying it failed, or it found nobody */
  let unheard: 'failed' | 'nobody' | undefined
  function declare(): Promise<void> {
    const said = deps.declare().then(() => { unheard = undefined }, error => {
      // Without a daemon there is nobody to tell: the next one's first connection says it
      unheard = studiodAbsent(error) ? 'nobody' : 'failed'
      if (unheard === 'failed') throw error
    })
    declarations.add(said)
    const settled = () => { declarations.delete(said) }
    said.then(settled, settled)
    return said
  }
  return {
    get closing() { return closing },
    setClosing(value: boolean) { closing = value },
    secondInstance(data: unknown) {
      adoptSecondInstance(deps.client, data, declare)
      if (closing) deps.showProgress(); else deps.showMain()
    },
    activate() {
      if (closing) deps.showProgress(); else if (!deps.hasMain()) deps.showMain()
    },
    // macOS keeps the app in the Dock without windows; elsewhere closing the window quits
    allWindowsClosed() { if (!closing && deps.platform !== 'darwin') deps.quit() },
    /**
     * Resolves when every opt-out so far has reached the daemon, or found none. `connected` says that a daemon is there, so having
     * found none is no answer then. What did not arrive is said once more, and this rejects if that fails too.
     */
    async declared(connected = false) {
      const missing = () => unheard === 'failed' || (connected && unheard === 'nobody')
      const settled = async () => { while (declarations.size) await Promise.allSettled(declarations) }
      await settled()
      if (!missing()) return
      await declare()
      await settled()
      if (missing()) throw new Error('A daemon is there, and the opt-out found none')
    },
  }
}
export type ShellEvents = ReturnType<typeof createShellEvents>
