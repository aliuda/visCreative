import { TELEMETRY_NOTICE_VERSION, TelemetryConsent, TelemetryVersion } from '@vis/protocol'
import { appSchema, eq, type AppDb } from '@vis/storage'

const KEY = 'telemetry.consent'
const DISABLED_KEY = 'telemetry.disabledVersion'
const UNDECIDED: TelemetryConsent = { choice: null, generation: 0, noticeVersion: 0 }

type Read = Pick<AppDb, 'select'>
/** undefined when nothing is stored, null when what is stored cannot be read. The column parses JSON, which can throw. */
function readSetting(tx: Read, key: string): unknown {
  try { return tx.select().from(appSchema.settings).where(eq(appSchema.settings.key, key)).get()?.value } catch { return null }
}

/** The author's answer, or undecided when it was never given or cannot be read. Damaged settings never stop the daemon. */
export function readConsent(tx: Read): TelemetryConsent {
  const parsed = TelemetryConsent.safeParse(readSetting(tx, KEY))
  return parsed.success ? parsed.data : UNDECIDED
}

/**
 * The version a 410 switched off. It lives here because it outlasts a withdrawn consent, which deletes telemetry.db:
 * turning the switch off and on again must not bring that version back.
 */
export function readDisabledVersion(tx: Read): string | undefined {
  const parsed = TelemetryVersion.safeParse(readSetting(tx, DISABLED_KEY))
  return parsed.success ? parsed.data : undefined
}
export function writeDisabledVersion(tx: Pick<AppDb, 'insert'>, version: string) {
  tx.insert(appSchema.settings).values({ key: DISABLED_KEY, value: version }).onConflictDoUpdate({ target: appSchema.settings.key, set: { value: version } }).run()
}

/** Only a yes to the current text agrees to anything; a yes to an older one asks again. */
export const agreed = (consent: TelemetryConsent) => consent.choice === true && consent.noticeVersion >= TELEMETRY_NOTICE_VERSION

/** What the UI is told: a yes to an older text reads as undecided, so the author is asked again. */
export const consentView = (consent: TelemetryConsent): TelemetryConsent => consent.choice === true && !agreed(consent) ? { ...consent, choice: null } : consent

/**
 * Ending a yes raises the generation in the same write, so nothing kept under it can be used afterwards. A yes to an older
 * text has ended too. After an unreadable record the count is unknown, so it goes on from a number no count has reached.
 */
export function writeConsent(tx: Pick<AppDb, 'select' | 'insert'>, next: { choice: boolean; noticeVersion: number }, now = Date.now()): TelemetryConsent {
  const stored = readSetting(tx, KEY)
  const readable = stored === undefined || TelemetryConsent.safeParse(stored).success
  const before = readConsent(tx)
  const ended = before.choice === true && (!next.choice || !agreed(before))
  const value: TelemetryConsent = { choice: next.choice, noticeVersion: next.noticeVersion, generation: readable ? before.generation + (ended ? 1 : 0) : Math.floor(now / 1000) }
  tx.insert(appSchema.settings).values({ key: KEY, value }).onConflictDoUpdate({ target: appSchema.settings.key, set: { value } }).run()
  return value
}
