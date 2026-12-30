import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { VisError } from '@vis/domain'
import { OnboardingState } from '@vis/protocol'
import { and, appSchema as a, eq, isNull, notInArray, type AppDb } from '@vis/storage'
import { canonical, contains } from './path-containment'

// RFC 0064: the guide's record in app.db settings, and which project is the local starter sample. No opened project is needed
// here, so startup can decide and clean up before anything else reads the project list.

const STATE_KEY = 'ui.onboarding.v1'
const PURGE_KEY = 'ui.onboarding.samplePurge'
// Which projects are the sample, apart from the guide's record: that one can be damaged or come from a newer version, and the
// sample must stay a sample then. Written with the project row and cleared with it.
const SAMPLES_KEY = 'ui.onboarding.samples'

type Read = Pick<AppDb, 'select'>
type Write = Pick<AppDb, 'select' | 'insert' | 'delete' | 'update'>

/** Written before the first file goes, so a crash in between is finished at the next start instead of leaving half a sample. */
export type SamplePurge = { spaceId: string; dir: string; rootPath: string; startedAt: number }

/** undefined when nothing is stored, null when it cannot be read. The column parses JSON, which can throw. */
function setting(tx: Read, key: string): unknown {
  try { return tx.select().from(a.settings).where(eq(a.settings.key, key)).get()?.value } catch { return null }
}
function put(tx: Write, key: string, value: unknown) {
  tx.insert(a.settings).values({ key, value }).onConflictDoUpdate({ target: a.settings.key, set: { value } }).run()
}

function readSampleIds(tx: Read): string[] {
  const ids = setting(tx, SAMPLES_KEY)
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
}
export const addSampleId = (tx: Write, spaceId: string) => put(tx, SAMPLES_KEY, [...new Set([...readSampleIds(tx), spaceId])])

const initial = (reason: 'first_run' | 'existing_user', at: number): OnboardingState => ({
  version: 1, revision: 1, status: reason === 'first_run' ? 'unseen' : 'completed', step: reason === 'first_run' ? 1 : 4, completedSteps: [],
  sampleSpaceId: null, sampleUmbrellaAssetVersionId: null, seeded: false, skippedSetup: false, reason, updatedAt: at,
})

/** Where the sample keeps its project files: inside the app's own data, never in the author's projects folder. */
export const sampleRoot = (dataDir: string, spaceId: string) => join(dataDir, 'sample', spaceId, 'project')
export const sampleDirs = (dataDir: string, spaceId: string) => [join(dataDir, 'sample', spaceId), join(dataDir, 'spaces', spaceId)]

/**
 * The project that may be shown, filled and deleted as the sample. The guide's ID is only a hint: it could name a project of
 * the author's. A project counts when it is a known sample and is registered in the folders that only the sample has. Without
 * a usable hint the only one that counts is meant; several, or a known sample that is registered elsewhere, leave it open
 * which one that is, and then none is touched.
 */
export function resolveSample(tx: Read, dataDir: string, hint: string | null): { spaceId: string | null; ambiguous: boolean } {
  const ids = readSampleIds(tx)
  const rows = ids.length ? tx.select().from(a.spaces).all().filter(row => ids.includes(row.id)) : []
  const verified = rows.filter(row => row.deletedAt === null && row.kind === 'project' && row.dir === join('spaces', row.id) && row.rootPath === sampleRoot(dataDir, row.id)).map(row => row.id)
  if (hint !== null && verified.includes(hint)) return { spaceId: hint, ambiguous: false }
  return verified.length === 1 ? { spaceId: verified[0]!, ambiguous: false } : { spaceId: null, ambiguous: rows.length > 0 }
}

/**
 * undefined only where startup never decided, as in an embedded registry. A damaged record never brings the guide back. The
 * sample in it is always the resolved one, whatever is stored; its content is unknown then, and opening it finds out.
 */
export function readOnboarding(tx: Read, dataDir: string): OnboardingState | undefined {
  const stored = setting(tx, STATE_KEY)
  if (stored === undefined) return undefined
  const parsed = OnboardingState.safeParse(stored)
  const state = parsed.success ? parsed.data : initial('existing_user', 0)
  const { spaceId } = resolveSample(tx, dataDir, state.sampleSpaceId)
  return spaceId === state.sampleSpaceId ? state : { ...state, sampleSpaceId: spaceId, sampleUmbrellaAssetVersionId: null, seeded: false }
}

/**
 * Stores the resolved sample when the guide names another, with a new revision, so that nothing a window agreed to before
 * applies to it. A record this version cannot read stays as it is until the guide is really used. Returns what it stored.
 */
export function repairOnboarding(db: AppDb, dataDir: string, at: number): OnboardingState | undefined {
  return db.transaction(tx => {
    const stored = OnboardingState.safeParse(setting(tx, STATE_KEY))
    const state = readOnboarding(tx, dataDir)
    return stored.success && state && state.sampleSpaceId !== stored.data.sampleSpaceId ? writeOnboarding(tx, state, {}, at) : undefined
  }, { behavior: 'immediate' })
}

/** Every write raises the revision, which is what stale windows are refused by. */
export function writeOnboarding(tx: Write, current: OnboardingState, patch: Partial<OnboardingState>, at: number): OnboardingState {
  const next = { ...current, ...patch, revision: current.revision + 1, updatedAt: at }
  put(tx, STATE_KEY, next)
  return next
}

export function readSamplePurge(tx: Read): SamplePurge | undefined {
  const record = setting(tx, PURGE_KEY) as Partial<SamplePurge> | null | undefined
  // The ID becomes part of the folders that are deleted, so it has to be one plain segment
  return typeof record?.spaceId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(record.spaceId) ? record as SamplePurge : undefined
}
export const writeSamplePurge = (tx: Write, record: SamplePurge) => put(tx, PURGE_KEY, record)

/**
 * The sample's ID, whatever the guide's record says, and also while its removal is unfinished: until the very end it must run
 * nothing and stay out of Trash and every list. A set, because startup keeps every row that can only be a sample.
 */
export function sampleSpaceIds(tx: Read): ReadonlySet<string> {
  const purge = readSamplePurge(tx)
  return new Set([...readSampleIds(tx), ...(purge ? [purge.spaceId] : [])])
}

/**
 * Startup, before any project is recovered or opened: a sample whose identity was lost is one again. Its row says so itself,
 * since no other project can have been given a folder with its own, later ID in it. The sample lies in the data directory, so
 * when that was moved or is reached by another path, the row follows it.
 */
export function adoptSamples(db: AppDb, dataDir: string): void {
  db.transaction(tx => {
    const known = readSampleIds(tx)
    for (const row of tx.select().from(a.spaces).all()) {
      if (!row.rootPath.endsWith(join('sample', row.id, 'project'))) continue
      if (!known.includes(row.id)) addSampleId(tx, row.id)
      const rootPath = sampleRoot(dataDir, row.id)
      if (row.rootPath !== rootPath) tx.update(a.spaces).set({ rootPath }).where(eq(a.spaces.id, row.id)).run()
    }
  }, { behavior: 'immediate' })
}

/** Folders come from the ID, not from the stored paths: a damaged record cannot point the deletion anywhere else. */
export async function unlinkSample(dataDir: string, spaceId: string): Promise<void> {
  for (const dir of sampleDirs(dataDir, spaceId)) await rm(dir, { recursive: true, force: true })
}

/** Whether another project, deleted ones included, has files where the sample's are. Its owner has to move it first. */
export async function projectInSample(db: Read, dataDir: string, spaceId: string): Promise<boolean> {
  const dirs = await Promise.all(sampleDirs(dataDir, spaceId).map(canonical))
  for (const other of db.select().from(a.spaces).all()) {
    if (other.id === spaceId) continue
    for (const path of [resolve(other.rootPath), resolve(dataDir, other.dir)]) {
      const target = await canonical(path)
      if (dirs.some(dir => contains(dir, target))) return true
    }
  }
  return false
}

/** An unfinished removal may go on: it names a resolved sample, or one whose row is gone already. */
export const removableSample = (tx: Read, dataDir: string, spaceId: string) => resolveSample(tx, dataDir, spaceId).spaceId === spaceId
  || !tx.select({ id: a.spaces.id }).from(a.spaces).where(eq(a.spaces.id, spaceId)).get()

/** The last step: the row, the sample's identity and the removal record go together or not at all. */
export function finishSamplePurge(db: AppDb, dataDir: string, record: SamplePurge, at: number): void {
  db.transaction(tx => {
    // Read first: without its row the sample no longer resolves
    const state = readOnboarding(tx, dataDir)
    tx.delete(a.workSlots).where(eq(a.workSlots.spaceId, record.spaceId)).run()
    tx.delete(a.spaces).where(eq(a.spaces.id, record.spaceId)).run()
    if (state?.sampleSpaceId === record.spaceId) writeOnboarding(tx, state, {
      sampleSpaceId: null, sampleUmbrellaAssetVersionId: null, seeded: false,
      // Leaving the sample leaves the guide: otherwise the next start would make a new one
      ...(state.status === 'unseen' || state.status === 'in_progress' ? { status: 'dismissed' as const } : {}),
    }, at)
    put(tx, SAMPLES_KEY, readSampleIds(tx).filter(id => id !== record.spaceId))
    tx.delete(a.settings).where(eq(a.settings.key, PURGE_KEY)).run()
  }, { behavior: 'immediate' })
}

/**
 * Startup, before any project is opened: finishes a removal that a crash or a refused deletion interrupted. The folders are
 * looked at again, because the record says nothing about what came since. If they cannot go, the record stays: the sample
 * remains closed and hidden, the app starts, and the author can retry. Needs adoptSamples first.
 */
export async function resumeSamplePurge(db: AppDb, dataDir: string, at: number): Promise<void> {
  const record = readSamplePurge(db)
  if (!record) return
  if (!removableSample(db, dataDir, record.spaceId)) {
    // It names a project that is not provably the sample, which this never deletes and must not keep closed
    console.error('[onboarding] Dropped a removal record that names no sample')
    db.delete(a.settings).where(eq(a.settings.key, PURGE_KEY)).run()
    return
  }
  try {
    if (await projectInSample(db, dataDir, record.spaceId)) { console.error('[onboarding] Sample removal waits: another project lies inside its folder'); return }
    await unlinkSample(dataDir, record.spaceId)
  } catch (error) {
    console.error('[onboarding] Sample removal is unfinished', (error as NodeJS.ErrnoException).code ?? 'unknown')
    return
  }
  finishSamplePurge(db, dataDir, record, at)
}

/**
 * Startup, under the daemon's lock and before it listens: decides once whether this is a first run. An app.db that existed
 * without this record belongs to somebody who already uses the app, whatever they have deleted since.
 */
export function initOnboarding(db: AppDb, dataDir: string, dbExisted: boolean, at: number): OnboardingState {
  return db.transaction(tx => {
    const stored = readOnboarding(tx, dataDir)
    if (stored) return stored
    const existing = dbExisted
      // Deleted projects count: they are in Recently deleted, waiting for their author
      || !!tx.select({ id: a.spaces.id }).from(a.spaces).limit(1).get()
      || setting(tx, 'ui.locale') !== undefined || setting(tx, 'telemetry.consent') !== undefined
    const { spaceId } = resolveSample(tx, dataDir, null)
    // The lost record's count is unknown while an open window may still hold it, so it goes on from one that no guide reached
    const state = { ...initial(existing ? 'existing_user' : 'first_run', at), ...(spaceId ? { sampleSpaceId: spaceId, revision: Math.floor(at / 1000) } : {}) }
    put(tx, STATE_KEY, state)
    return state
  }, { behavior: 'immediate' })
}

export const guideActive = (state: OnboardingState | undefined) => state?.status === 'unseen' || state?.status === 'in_progress'

/** A first run ends with the first real project, however it was made. Returns the new state when this ended it. */
export function graduate(db: AppDb, dataDir: string, at: number): OnboardingState | undefined {
  if (!guideActive(readOnboarding(db, dataDir))) return undefined
  return db.transaction(tx => {
    const state = readOnboarding(tx, dataDir)
    if (!state || !guideActive(state) || state.reason !== 'first_run') return undefined
    const real = tx.select({ id: a.spaces.id }).from(a.spaces)
      .where(and(isNull(a.spaces.deletedAt), notInArray(a.spaces.id, [...sampleSpaceIds(tx)]))).limit(1).get()
    return real && writeOnboarding(tx, state, { status: 'completed' }, at)
  }, { behavior: 'immediate' })
}

export const sampleLocalOnly = () => VisError.of('forbidden', 'sample.local_only', {}, 'The starter sample is local only: it runs no generation, Agent, export, series or transfer')
export const sampleAmbiguous = () => VisError.of('forbidden', 'sample.ambiguous', {}, 'It is not clear which project is the starter sample, so none was opened or removed')
export const sampleDedicatedRemoval = () => VisError.of('forbidden', 'sample.use_dedicated_removal', {}, 'The starter sample is removed only through onboarding.removeSample')

/**
 * A service of the sample's host with every method refusing except `keep`. The gateway already admits only a few methods;
 * this holds for any other way in, and for a method added to the service later.
 */
export function localOnly<T extends object>(service: T, keep: readonly (keyof T & string)[], replace: Partial<T> = {}): T {
  const kept = new Set<string>(keep)
  const members = Object.entries(service).map(([name, member]) => [name, typeof member !== 'function' || kept.has(name) ? member : () => { throw sampleLocalOnly() }])
  return { ...Object.fromEntries(members), ...replace } as T
}
