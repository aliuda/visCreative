import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { dirname, join, win32 } from 'node:path'
import type { InstallMode, UpdatePlatform } from '@vis/protocol'
import { assetName, downloadPackage, matchesOffer, type Transport, UpdateError, type UpdateOffer } from './feed'
import { type Handoff, startMacHandoff } from './mac-handoff'
import { listProcesses, macStartTime, otherUsers, type ProcessRow } from './processes'
import { startWindowsHandoff, windowsInstallMatches } from './windows-handoff'

export type PlanBlock = 'other_copy' | 'install_unclear'
/** Single use: bound to one attempt directory and one exact offer. */
export interface PreparedUpdate { readonly attemptId: string; readonly mode: InstallMode; readonly offer: UpdateOffer }

/**
 * RFC 0065. The controller owns policy: when to look, what may be installed, saved work and the daemon. An engine owns
 * mechanics only, so a signed one (electron-updater) can take this one's place without touching anything else.
 */
export interface UpdateEngine {
  /** How an install leaves the app; the author sees it before choosing. Null when this build only says that there is an update. */
  readonly mode: InstallMode | null
  /** Quick and read-only. `daemon` is the daemon's PID: what it started from this installation is ours. */
  plan(daemon: number | undefined): Promise<{ mode: InstallMode } | { blocked: PlanBlock }>
  download(offer: UpdateOffer, options: { signal: AbortSignal; onProgress(received: number): void }): Promise<void>
  /** Hashes the stored package. Anything missing or different is removed, and the answer is false. */
  verify(offer: UpdateOffer, signal?: AbortSignal): Promise<boolean>
  /** Starts the waiting helper in a fresh attempt. Cleans up after itself unless it resolves; then handOff or discard is due. */
  prepare(offer: UpdateOffer, signal: AbortSignal): Promise<PreparedUpdate>
  /** Checks the exact bytes again and authorizes the helper. The caller quits right after. */
  handOff(prepared: PreparedUpdate): Promise<void>
  /**
   * Undoes prepare or an unused handOff. The permission goes first and on its own. Resolves once nothing can be opened any
   * more; a helper that then still lingers is kept in hand and ended before the next attempt. Rejects when it is not
   * certain that the permission is gone or that the helper has ended: it may still open the installer after the app quits.
   */
  discard(prepared: PreparedUpdate): Promise<void>
  /** Tries again after a discard that rejected. True once nothing can be opened any more. */
  calledOff(): Promise<boolean>
  /** Right before the app ends: the last chance to take back what a failed discard left. Never touches an attempt that is wanted. */
  close(): void
  /** Removes every package except one of this version. Never touches an attempt. */
  purge(keep?: UpdateOffer): Promise<void>
  /** At start: removes what finished attempts left behind. */
  tidy(): Promise<void>
}

export type BridgeOptions = {
  /** `<data dir>/shell/updates`: both Agent sandbox policies refuse writes there */
  root: string
  platform: UpdatePlatform
  transport: Transport
  /** This app's executable and PID */
  exe: string
  pid: number
  /** The key the Windows installer registers under */
  guid: string
  /** Whether this build may leave the app for an install (UPDATE_HANDOFF) */
  handoff: boolean
  startHandoff?: (attempt: { dir: string; payload: string; sha256: string; signal: AbortSignal }) => Promise<Handoff>
  processes?: () => Promise<ProcessRow[]>
  installMatches?: () => Promise<boolean>
}

/** `/x/App.app/Contents/MacOS/App` → `/x/App.app` */
export const macBundle = (exe: string) => dirname(dirname(dirname(exe)))

/** For unsigned builds: today's disk image and installer, checked against two origins and opened after the app has exited. */
export class ManifestBridgeUpdateEngine implements UpdateEngine {
  /** `over`: it was called off, and only its helper may still be there. `revoked`: its permission is certainly gone. */
  private readonly attempts = new Map<string, { handoff: Handoff; over: boolean; revoked: boolean }>()
  private readonly windows: boolean
  constructor(private readonly options: BridgeOptions) { this.windows = options.platform === 'win32-x64' }

  get mode(): InstallMode | null { return !this.options.handoff ? null : this.windows ? 'run_installer' : 'open_dmg' }
  private get payloads() { return join(this.options.root, 'payload') }
  private payload(offer: UpdateOffer) { return join(this.payloads, assetName(offer.version, offer.platform)) }
  private attempt(id: string) { return join(this.options.root, `attempt-${id}`) }

  async plan(daemon: number | undefined) {
    const { exe, pid } = this.options
    const { mode } = this
    if (!mode) throw new UpdateError('install_failed', 'This build does not install updates')
    if (this.windows && !await (this.options.installMatches ?? (() => windowsInstallMatches(exe, this.options.guid)))()) return { blocked: 'install_unclear' as const }
    const platform = this.windows ? 'win32' : 'darwin'
    const root = this.windows ? `${win32.dirname(exe)}\\` : `${macBundle(exe)}/Contents/`
    const rows = await (this.options.processes ?? (() => listProcesses(platform)))()
    // An unreadable or incomplete list throws, which refuses the install as well
    if (otherUsers(rows, { root, exe, platform, own: daemon === undefined ? [pid] : [pid, daemon] }).length) return { blocked: 'other_copy' as const }
    return { mode }
  }

  async download(offer: UpdateOffer, options: { signal: AbortSignal; onProgress(received: number): void }) {
    try { await mkdir(this.payloads, { recursive: true, mode: 0o700 }) } catch { throw new UpdateError('disk_error') }
    await downloadPackage(this.options.transport, offer, this.payload(offer), options)
  }

  async verify(offer: UpdateOffer, signal?: AbortSignal) {
    if (await matchesOffer(this.payload(offer), offer, signal)) return true
    await rm(this.payload(offer), { force: true }).catch(() => {})
    return false
  }

  async prepare(offer: UpdateOffer, signal: AbortSignal): Promise<PreparedUpdate> {
    const { mode } = this
    if (!mode) throw new UpdateError('install_failed', 'This build does not install updates')
    // One helper at a time: an earlier one that did not end is told again, and stands in the way until it has
    for (const [id, { over }] of this.attempts) if (!over || !await this.end(id)) throw new UpdateError('install_failed', 'An earlier install helper has not ended')
    const attemptId = randomBytes(12).toString('hex')
    const dir = this.attempt(attemptId)
    try {
      await mkdir(dir, { recursive: false, mode: 0o700 })
      this.attempts.set(attemptId, { handoff: await (this.options.startHandoff ?? this.start)({ dir, payload: this.payload(offer), sha256: offer.sha256, signal }), over: false, revoked: false })
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw signal.aborted ? signal.reason : error instanceof UpdateError ? error : new UpdateError('install_failed', error instanceof Error ? error.message : undefined)
    }
    return { attemptId, mode, offer }
  }

  private readonly start: NonNullable<BridgeOptions['startHandoff']> = async ({ dir, payload, sha256, signal }) => {
    const { exe, pid } = this.options
    if (this.windows) return startWindowsHandoff({ dir, pid, exe, installer: payload, sha256, signal })
    return startMacHandoff({ dir, pid, born: await macStartTime(pid), bundle: macBundle(exe), exe, dmg: payload, sha256, signal })
  }

  async handOff({ attemptId, offer }: PreparedUpdate) {
    const attempt = this.attempts.get(attemptId)
    if (!attempt || attempt.over || attempt.handoff.result() !== undefined) throw new UpdateError('install_failed', 'This attempt is over')
    if (!await this.verify(offer)) throw new UpdateError('checksum_mismatch')
    try { attempt.handoff.authorize() } catch { throw new UpdateError('disk_error') }
  }

  async discard({ attemptId }: PreparedUpdate) {
    const attempt = this.attempts.get(attemptId)
    if (!attempt) return
    attempt.over = true
    if (!await this.calledOff()) throw new Error('The install helper may still have its permission')
  }

  async calledOff() {
    let certain = true
    for (const [id, attempt] of [...this.attempts]) {
      if (!attempt.over) continue
      this.revoke(attempt)
      if (!await this.end(id) && !attempt.revoked) certain = false
    }
    return certain
  }

  /** Once seen, the proof stands: nothing gives a permission back to an attempt that is over. */
  private revoke(attempt: { handoff: Handoff; revoked: boolean }) {
    if (!attempt.revoked) try { attempt.handoff.revoke(); attempt.revoked = true } catch { /* Not certain, so it is tried again */ }
  }

  /** Whether the helper has certainly ended. Until then its handle and its directory stay. */
  private async end(attemptId: string): Promise<boolean> {
    const handoff = this.attempts.get(attemptId)?.handoff
    try { await handoff?.cancel() } catch { if (handoff?.result() === undefined) return false }
    this.attempts.delete(attemptId)
    await rm(this.attempt(attemptId), { recursive: true, force: true }).catch(() => {})
    return true
  }

  close() {
    for (const attempt of this.attempts.values()) if (attempt.over) this.revoke(attempt)
  }

  async purge(keep?: UpdateOffer) {
    const kept = keep && assetName(keep.version, keep.platform)
    for (const name of await readdir(this.payloads).catch(() => [])) if (name !== kept) await rm(join(this.payloads, name), { recursive: true, force: true }).catch(() => {})
  }

  async tidy() {
    for (const name of await readdir(this.options.root).catch(() => [])) {
      const dir = join(this.options.root, name)
      // Without a result its helper may still be at work; the next start looks again
      if (/^attempt-[a-f0-9]{24}$/.test(name) && !this.attempts.has(name.slice(8)) && existsSync(join(dir, 'result'))) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}
