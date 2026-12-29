import { TELEMETRY_NOTICE_VERSION } from '@vis/protocol'
import { expect, it } from 'vitest'
import { agree, agreedGeneration, CONSENT_KEY, decline, DISABLED_KEY, PACE_KEY, privacySignal, readDisabledVersion, readHostedConsent, readPace, reportsHere, writePace } from './telemetry-consent'

const memory = (value?: string) => {
  const map = new Map(value === undefined ? [] : [[CONSENT_KEY, value]])
  return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, next: string) => { map.set(key, next) }, removeItem: (key: string) => { map.delete(key) } }
}

it('is undecided until somebody chooses, and only ending a yes raises the generation', () => {
  const storage = memory()
  expect([readHostedConsent(storage).choice, agreedGeneration(storage), storage.getItem(CONSENT_KEY)]).toEqual([null, undefined, null])
  const generations = [false, true, true, false, false, true].map(choice => { if (choice) agree(storage); else decline(storage); return readHostedConsent(storage).generation })
  const first = generations[1]!
  // 0 says that nobody has agreed yet, so a yes never has it
  expect(first).toBeGreaterThan(0)
  expect(generations).toEqual([0, first, first, first + 1, first + 1, first + 1])
  expect(JSON.parse(storage.getItem(CONSENT_KEY)!)).toEqual({ choice: true, generation: first + 1, notice_version: TELEMETRY_NOTICE_VERSION })
  expect(agreedGeneration(storage)).toBe(first + 1)
})

it.each(['{', 'null', '"yes"', '{"choice":"yes","generation":0,"notice_version":1}', '{"choice":true,"generation":-1,"notice_version":1}', '{"choice":true}'])('reads damaged consent %j as undecided and never reuses a generation', value => {
  const storage = memory(value)
  expect([readHostedConsent(storage).choice, agreedGeneration(storage)]).toEqual([null, undefined])
  const { consent, first } = agree(storage)
  expect([consent.generation > 1, Number.isSafeInteger(consent.generation), first]).toEqual([true, true, false])
})

it('never gives two consents one generation, also when the record of the first is gone', () => {
  const seen = Array.from({ length: 200 }, () => agree(memory()).consent.generation)
  expect(new Set(seen).size).toBe(200)
  expect(seen.every(generation => Number.isSafeInteger(generation) && generation > 0)).toBe(true)
  expect([agree(memory()).first, agree(memory(JSON.stringify({ choice: false, generation: 0, notice_version: 1 }))).first, agree(memory(JSON.stringify({ choice: false, generation: 7, notice_version: 1 }))).first]).toEqual([true, true, false])
})

it('removes a yes it has no room to replace, and says so when even that fails', () => {
  const yes = JSON.stringify({ choice: true, generation: 5, notice_version: TELEMETRY_NOTICE_VERSION })
  const full = () => { throw new DOMException('full', 'QuotaExceededError') }
  // Removing the old record can make the room
  const tight = memory(yes)
  const { setItem } = tight
  tight.setItem = (key, value) => tight.getItem(CONSENT_KEY) === null ? setItem(key, value) : full()
  expect([decline(tight), JSON.parse(tight.getItem(CONSENT_KEY)!)]).toEqual([true, { choice: false, generation: 6, notice_version: 1 }])
  const stuffed = { ...memory(yes), setItem: full }
  expect([decline(stuffed), stuffed.getItem(CONSENT_KEY)]).toEqual([true, null])
  const stuck = { ...memory(yes), setItem: full, removeItem: full }
  expect([decline(stuck), agreedGeneration(stuck)]).toEqual([false, 5])
})

it('asks again after the text changed, under a new generation', () => {
  const storage = memory(JSON.stringify({ choice: true, generation: 3, notice_version: TELEMETRY_NOTICE_VERSION - 1 }))
  expect([readHostedConsent(storage).choice, agreedGeneration(storage)]).toEqual([null, undefined])
  expect(agree(storage).consent.generation).toBe(4)
  // A no to an older text is still a no
  expect(readHostedConsent(memory(JSON.stringify({ choice: false, generation: 3, notice_version: 0 }))).choice).toBe(false)
})

it('stays off when storage throws', () => {
  const throws = () => { throw new Error('blocked') }
  const blocked = { getItem: throws, setItem: throws, removeItem: throws }
  expect([agreedGeneration(blocked), readDisabledVersion(blocked)]).toEqual([undefined, undefined])
  expect(() => agree(blocked)).toThrow('blocked')
  expect([decline(blocked), readPace(blocked), writePace(blocked, undefined)]).toEqual([true, undefined, false])
})

it('takes a pace only as three whole numbers', () => {
  const storage = memory()
  const pace = { busyUntil: 0, notBefore: 1_800_000_000_000, backoff: 60_000 }
  expect([writePace(storage, pace), readPace(storage)]).toEqual([true, pace])
  for (const damaged of ['{', '1', '{"busyUntil":0,"notBefore":"soon","backoff":1}', '{"busyUntil":0,"notBefore":1e400,"backoff":1}']) { storage.setItem(PACE_KEY, damaged); expect(readPace(storage)).toBeUndefined() }
  writePace(storage, undefined)
  expect(storage.getItem(PACE_KEY)).toBeNull()
})

it('reads a disabled version only in the release grammar', () => {
  const storage = memory()
  for (const [value, expected] of [['0.3.0', '0.3.0'], ['0.3.0-nightly.1', undefined], ['', undefined]] as const) { storage.setItem(DISABLED_KEY, value); expect(readDisabledVersion(storage)).toBe(expected) }
})

it('takes Do Not Track and Global Privacy Control as a no', () => {
  expect([{ doNotTrack: '1' }, { globalPrivacyControl: true }, { doNotTrack: '0' }, { doNotTrack: null }, { globalPrivacyControl: false }, {}].map(privacySignal)).toEqual([true, true, false, false, false, false])
})

it('reports only from a frame of the website itself, never inside the desktop app', () => {
  const chrome = 'Mozilla/5.0 Chrome/152.0.0.0 Safari/537.36'
  const top = (origin: string, extra: object = {}) => { const win: any = { location: { origin }, ...extra }; win.parent = win; return win }
  const frame = (parent: unknown, origin = 'https://site.example') => ({ location: { origin }, parent })
  expect(reportsHere(frame(top('https://site.example')), chrome)).toBe(true)
  expect(reportsHere(frame(top('https://site.example')), `${chrome} Electron/40.0.0`)).toBe(false)
  // The desktop bridge can sit in any page above, also one between
  expect(reportsHere(frame(top('https://site.example', { visDesktop: {} })), chrome)).toBe(false)
  expect(reportsHere(frame(frame(top('https://site.example', { visDesktop: {} }))), chrome)).toBe(false)
  expect(reportsHere(frame(top('http://127.0.0.1:4173')), chrome)).toBe(false)
  expect(reportsHere(top('https://site.example'), chrome)).toBe(false)
  const foreign = { get location(): never { throw new DOMException('cross-origin', 'SecurityError') } }
  expect(reportsHere(frame(foreign), chrome)).toBe(false)
})
