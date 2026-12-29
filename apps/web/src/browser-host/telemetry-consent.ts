import { TELEMETRY_NOTICE_VERSION, TelemetryVersion } from '@vis/protocol'

// RFC 0063 Phase 1b: the hosted canvas's own consent. It belongs to this browser, never to the account, and is separate from
// the desktop choice. localStorage, because every tab can read it at once and hears when another one changes it.

export const CONSENT_KEY = 'vis.telemetry.consent'
/** The version a 410 switched off. Kept apart, because it outlasts a withdrawn consent. */
export const DISABLED_KEY = 'vis.telemetry.disabledVersion'
/** When the tabs may send next; only times, and only after a yes. A tab closed while it sends leaves its claim, which ends by itself. */
export const PACE_KEY = 'vis.telemetry.pace'

export type HostedConsent = { choice: boolean | null; generation: number; notice_version: number }
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const UNDECIDED: HostedConsent = { choice: null, generation: 0, notice_version: 0 }

/** undefined: nothing stored. null: something that cannot be read. */
function read(storage: Store): HostedConsent | null | undefined {
  try {
    const text = storage.getItem(CONSENT_KEY)
    if (text === null) return undefined
    const value = JSON.parse(text) as Partial<HostedConsent> | null
    const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
    return value && typeof value.choice === 'boolean' && count(value.generation) && count(value.notice_version)
      ? { choice: value.choice, generation: value.generation, notice_version: value.notice_version } : null
  } catch { return null }
}
const agrees = (consent: HostedConsent) => consent.choice === true && consent.notice_version >= TELEMETRY_NOTICE_VERSION

/** What the person is shown: anything but a clear answer to the current text is undecided, which is off. */
export function readHostedConsent(storage: Store): HostedConsent {
  const stored = read(storage) ?? UNDECIDED
  return stored.choice === true && !agrees(stored) ? { ...stored, choice: null } : stored
}

/** The generation that may write and send right now, or undefined. Read again before every write and every request. */
export function agreedGeneration(storage: Store): number | undefined {
  const stored = read(storage)
  return stored && agrees(stored) ? stored.generation : undefined
}

/** The stored record as it is, to recognize one that could not be replaced. */
export function consentRecord(storage: Store): string | null {
  try { return storage.getItem(CONSENT_KEY) } catch { return null }
}

/**
 * A generation nothing in this browser can have used. The record can be gone while the queue of its consent is still there,
 * so counting from the start again would hand that queue to the next yes. It never leaves the browser.
 */
function newGeneration(): number {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2)) as unknown as [number, number]
  return (high % 2 ** 20) * 2 ** 32 + low + 1
}

/** 0 means that nobody has agreed yet. Ending a yes raises the generation, and a yes never has 0. */
function next(before: HostedConsent | null | undefined, choice: boolean, restart = false): HostedConsent {
  const ended = before?.choice === true && (!choice || restart || !agrees(before))
  const generation = (before?.generation ?? 0) + (ended ? 1 : 0)
  return { choice, generation: before === null || (choice && generation === 0) ? newGeneration() : generation, notice_version: TELEMETRY_NOTICE_VERSION }
}

/** Stores a yes, or throws and changes nothing. `restart` is a yes after a no that could not be stored. */
export function agree(storage: Store, restart = false): { consent: HostedConsent; first: boolean } {
  const before = read(storage)
  const consent = next(before, true, restart)
  storage.setItem(CONSENT_KEY, JSON.stringify(consent))
  return { consent, first: before === undefined || before?.generation === 0 }
}

/**
 * Stores a no and never throws. When there is no room for it, the old answer is removed instead: undecided is off too, in
 * every tab, and the question comes back another time. False when a yes is still stored after all that.
 */
export function decline(storage: Store): boolean {
  const record = JSON.stringify(next(read(storage), false))
  try { storage.setItem(CONSENT_KEY, record) } catch {
    try { storage.removeItem(CONSENT_KEY); storage.setItem(CONSENT_KEY, record) } catch { /* the check below decides */ }
  }
  return agreedGeneration(storage) === undefined
}

/** busyUntil: a tab is sending. notBefore and backoff: what the server's last refusal asked of all of them. */
export type Pace = { busyUntil: number; notBefore: number; backoff: number }
export function readPace(storage: Store): Pace | undefined {
  try {
    const value = JSON.parse(storage.getItem(PACE_KEY) ?? 'null') as Pace | null
    return value && [value.busyUntil, value.notBefore, value.backoff].every(time => Number.isSafeInteger(time) && time >= 0) ? value : undefined
  } catch { return undefined }
}
/** False when it could not be stored; the tab then keeps it for itself. */
export function writePace(storage: Store, pace: Pace | undefined): boolean {
  try {
    if (pace) storage.setItem(PACE_KEY, JSON.stringify(pace))
    else storage.removeItem(PACE_KEY)
    return true
  } catch { return false }
}

export function readDisabledVersion(storage: Store): string | undefined {
  try { return TelemetryVersion.safeParse(storage.getItem(DISABLED_KEY)).data } catch { return undefined }
}

type Signals = { doNotTrack?: string | null; globalPrivacyControl?: boolean }
/** Do Not Track or Global Privacy Control: no question, no rows and no requests, also after an earlier yes. */
export const privacySignal = (nav: Signals) => nav.doNotTrack === '1' || nav.globalPrivacyControl === true

type Frame = { parent: unknown; location: { origin: string }; visDesktop?: unknown }
/**
 * Whether this page is the one that reports: framed by the website itself. Inside the desktop app a hosted project is
 * Phase 2, which has to settle first which of the two sides reports it, so there this page neither asks nor collects.
 * Anything that cannot be established counts as no.
 */
export function reportsHere(win: Frame, userAgent: string): boolean {
  if (/\bElectron\//.test(userAgent)) return false
  try {
    const parent = win.parent as Frame
    // Reading another origin's frame throws
    if (parent === win || parent.location.origin !== win.location.origin) return false
    for (let frame = win; ; frame = frame.parent as Frame) {
      if (frame.visDesktop !== undefined) return false
      if (frame.parent === frame) return true
    }
  } catch { return false }
}
