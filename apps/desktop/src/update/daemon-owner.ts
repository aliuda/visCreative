/**
 * RFC 0065: one owner for the daemon's life. Attaching, recovering after a lost connection and stopping for an update would
 * otherwise race, and a recovery could start the old daemon again in the middle of an install.
 */
export function createDaemonOwner(attach: (mayStart: () => boolean) => Promise<void>) {
  let suspended = false
  let tail: Promise<unknown> = Promise.resolve()
  return {
    get suspended() { return suspended },
    /** Attaches to the daemon or starts one, after whatever was asked before. */
    attach(): Promise<void> {
      const run = tail.then(() => attach(() => !suspended))
      tail = run.catch(() => {})
      return run
    },
    /** From here on nothing starts a daemon. Resolves when an attempt that was under way has ended. */
    async suspend(): Promise<void> { suspended = true; await tail },
    resume(): void { suspended = false },
  }
}
export type DaemonOwner = ReturnType<typeof createDaemonOwner>
