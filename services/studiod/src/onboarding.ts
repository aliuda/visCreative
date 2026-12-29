import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { newId, VisError } from '@vis/domain'
import { isBuiltinProviderType, type Locale, type MethodParams, type MethodResult, type OnboardingReadiness, type OnboardingSnapshot, type OnboardingState } from '@vis/protocol'
import { appSchema as a, eq, isNull, and, spaceSchema as s, type AppDb } from '@vis/storage'
import { agentReadiness } from './agents'
import type { ProviderManager } from './providers'
import { sampleArtwork, type SampleArtwork } from './sample-artwork'
import { sampleCopy } from './sample-messages'
import type { AgentRuntimes, SpaceHost, SpaceRegistry } from './space-host'
import { addSampleId, finishSamplePurge, graduate, guideActive, readOnboarding, readSamplePurge, removableSample, repairOnboarding, resolveSample, sampleAmbiguous, sampleRoot, writeOnboarding, writeSamplePurge } from './onboarding-state'

/**
 * RFC 0064: the first-run guide and its starter sample. The sample is a real project that runs nothing; its identity and the
 * guide's progress are one record in app.db, shared by every window of this data directory.
 */
export function createOnboarding(deps: {
  appDb: AppDb; dataDir: string; spaces: SpaceRegistry; runtimes: AgentRuntimes
  providers?: Pick<ProviderManager, 'list'>
  now?: () => number
}) {
  const { appDb, dataDir, spaces } = deps
  const now = deps.now ?? Date.now
  const listeners = new Set<(revision: number) => void>()
  let opening: Promise<void> | undefined

  function changed(state: OnboardingState) {
    for (const listener of listeners) listener(state.revision)
  }
  function current(tx: Pick<AppDb, 'select'> = appDb): OnboardingState {
    const state = readOnboarding(tx, dataDir)
    if (!state) throw VisError.of('unavailable', 'onboarding.unavailable', {}, 'This daemon has no onboarding record')
    return state
  }
  /** A window acts on what it last read; after another window moved on, it has to read again first. */
  function expect(state: OnboardingState, revision: number) {
    if (state.revision !== revision) throw VisError.of('revision_conflict', 'onboarding.changed', {}, 'The onboarding state changed; read it again', undefined, undefined, { expectedRevision: revision, currentRevision: state.revision })
  }
  function snapshot(): OnboardingSnapshot {
    const state = current()
    const row = state.sampleSpaceId ? appDb.select().from(a.spaces).where(and(eq(a.spaces.id, state.sampleSpaceId), isNull(a.spaces.deletedAt))).get() : undefined
    return { state, sampleSpace: row ? { spaceId: row.id, name: row.name, rootPath: row.rootPath, createdAt: row.createdAt, kind: row.kind } : null }
  }
  /** Before anything is agreed on: a guide that names another project than the sample is put right, under a new revision. */
  function repair() {
    const repaired = repairOnboarding(appDb, dataDir, now())
    if (repaired) changed(repaired)
  }
  /** The sample to act on, asked again in the transaction that acts. null: there is none; refused where that is not certain. */
  function certainSample(tx: Pick<AppDb, 'select'>): string | null {
    const { spaceId, ambiguous } = resolveSample(tx, dataDir, current(tx).sampleSpaceId)
    if (ambiguous) throw sampleAmbiguous()
    return spaceId
  }
  function reconcile() {
    const ended = graduate(appDb, dataDir, now())
    if (ended) changed(ended)
  }

  async function readiness(): Promise<OnboardingReadiness> {
    // Settings reports a broken service configuration itself; here it only means that none is ready
    const services = (await deps.providers?.list({}).catch(() => undefined))?.providers.filter(provider => !isBuiltinProviderType(provider.type)) ?? []
    const usable = (service: typeof services[number]) => service.available !== false && (!service.needsKey || service.hasKey)
    return {
      provider: services.some(usable) ? 'detected' : 'missing',
      agent: agentReadiness(deps.runtimes),
      targetProviderId: (services.find(service => !usable(service)) ?? services[0])?.id ?? null,
    }
  }

  /** Stage 1: the project row and the sample's identity in one write, so neither exists without the other. */
  function reserve(locale: Locale): { spaceId: string; seeded: boolean } {
    const { state, spaceId } = appDb.transaction(tx => {
      const state = current(tx)
      const started = state.status === 'unseen' ? { status: 'in_progress' as const } : {}
      const known = certainSample(tx)
      if (known) return { spaceId: known, state: Object.keys(started).length ? writeOnboarding(tx, state, started, now()) : state }
      const at = now()
      const id = newId('space', at)
      tx.insert(a.spaces).values({ id, name: sampleCopy[locale].name, rootPath: sampleRoot(dataDir, id), dir: join('spaces', id), createdAt: at, kind: 'project' }).run()
      addSampleId(tx, id)
      return { spaceId: id, state: writeOnboarding(tx, state, { ...started, sampleSpaceId: id, sampleUmbrellaAssetVersionId: null, seeded: false }, at) }
    }, { behavior: 'immediate' })
    changed(state)
    for (const folder of ['assets', 'skills', 'workspaces']) mkdirSync(join(sampleRoot(dataDir, spaceId), folder), { recursive: true })
    return { spaceId, seeded: state.seeded }
  }

  async function seed(locale: Locale): Promise<void> {
    // A removal that failed halfway goes first; its files must not come back as a sample
    const unfinished = readSamplePurge(appDb)
    if (unfinished) await remove(unfinished.spaceId, () => { if (!removableSample(appDb, dataDir, unfinished.spaceId)) throw sampleAmbiguous() })
    spaces.assertCanCreate()
    const { spaceId, seeded } = reserve(locale)
    const host = spaces.get(spaceId)
    if (!host) throw VisError.of('not_found', 'space.not_found', {}, 'Project does not exist')
    const umbrella = sampleAssetIds(spaceId, 'umbrella').assetVersionId
    const present = () => !!host.assets.getVersion(host.db, umbrella)
    // Its files can be gone although the record says otherwise; then it is made again
    if (seeded && present()) return
    // Stages 2 and 3. The transaction wrote all of it or nothing, so one asset tells whether an earlier try got through
    if (!present()) await writeSample(host, locale)
    const state = appDb.transaction(tx => {
      if (certainSample(tx) !== spaceId) throw sampleAmbiguous()
      return writeOnboarding(tx, current(tx), { seeded: true, sampleUmbrellaAssetVersionId: umbrella }, now())
    }, { behavior: 'immediate' })
    changed(state)
  }

  /** Whatever stops it after `begin`, the record stays and a retry or the next start finishes. */
  async function remove(spaceId: string, begin: () => void): Promise<void> {
    await spaces.removeSample!(spaceId, { begin, finish() {
      const record = readSamplePurge(appDb)
      if (record) finishSamplePurge(appDb, dataDir, record, now())
    } })
    changed(current())
  }

  return {
    /** main.ts makes the default project unless the author starts, or stays, with the sample. */
    startsWithSample() {
      const state = readOnboarding(appDb, dataDir)
      return guideActive(state) || !!state?.sampleSpaceId
    },
    subscribe(listener: (revision: number) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    reconcile,
    async get(): Promise<MethodResult<'onboarding.get'>> {
      repair()
      reconcile()
      const ready = await readiness()
      return { ...snapshot(), readiness: ready }
    },
    async readiness(): Promise<MethodResult<'onboarding.readiness'>> { return { readiness: await readiness() } },
    async openSample(params: MethodParams<'onboarding.openSample'>): Promise<OnboardingSnapshot> {
      repair()
      if (params.expectedRevision !== undefined) expect(current(), params.expectedRevision)
      // Two windows of a first run ask at once; both get the one sample
      opening ??= seed(params.locale ?? 'en').finally(() => { opening = undefined })
      await opening
      return snapshot()
    },
    advance({ expectedRevision, step, completedStep, skippedSetup }: MethodParams<'onboarding.advance'>): OnboardingSnapshot {
      const next = appDb.transaction(tx => {
        const state = current(tx)
        expect(state, expectedRevision)
        if (state.status !== 'in_progress') throw VisError.of('invalid_transition', 'onboarding.not_active', {}, 'The guide is not in progress')
        const completedSteps = completedStep === undefined || state.completedSteps.includes(completedStep) ? state.completedSteps : [...state.completedSteps, completedStep].sort()
        const skipped = skippedSetup ?? state.skippedSetup
        if (state.step === step && completedSteps === state.completedSteps && skipped === state.skippedSetup) return undefined
        return writeOnboarding(tx, state, { step, completedSteps, skippedSetup: skipped }, now())
      }, { behavior: 'immediate' })
      if (next) changed(next)
      return snapshot()
    },
    /** Ends the guide and nothing else: the sample and every edit in it stay. */
    finish({ expectedRevision, outcome }: MethodParams<'onboarding.finish'>): OnboardingSnapshot {
      const next = appDb.transaction(tx => {
        const state = current(tx)
        expect(state, expectedRevision)
        if (state.status === outcome) return undefined
        if (!guideActive(state)) throw VisError.of('invalid_transition', 'onboarding.not_active', {}, 'The guide has already ended')
        return writeOnboarding(tx, state, { status: outcome }, now())
      }, { behavior: 'immediate' })
      if (next) changed(next)
      return snapshot()
    },
    /**
     * Deletes the sample for good. `confirm` refuses while another window shows it; it runs again right before the removal goes
     * on record, together with the revision, because both can change while the folders are looked at. `detach` runs right after:
     * from there the removal can only be finished, so no window may still be following the sample.
     */
    async removeSample({ expectedRevision }: MethodParams<'onboarding.removeSample'>, windows: { confirm(): void; detach(): void } = { confirm() {}, detach() {} }): Promise<OnboardingSnapshot> {
      await opening?.catch(() => {})
      repair()
      expect(current(), expectedRevision)
      const sampleSpaceId = certainSample(appDb)
      if (sampleSpaceId) {
        windows.confirm()
        await remove(sampleSpaceId, () => {
          // Started before the lock was held; its files would come back under the deletion
          if (opening) throw VisError.of('busy', 'space.mutation_in_progress', {}, 'Project change in progress; try again later')
          appDb.transaction(tx => {
            expect(current(tx), expectedRevision)
            if (certainSample(tx) !== sampleSpaceId) throw sampleAmbiguous()
            windows.confirm()
            writeSamplePurge(tx, { spaceId: sampleSpaceId, dir: join('spaces', sampleSpaceId), rootPath: sampleRoot(dataDir, sampleSpaceId), startedAt: now() })
          }, { behavior: 'immediate' })
          windows.detach()
        })
      }
      return snapshot()
    },
  }
}
export type Onboarding = ReturnType<typeof createOnboarding>

/** The same for every try at one sample, so a retry finds what an earlier one registered instead of adding it again. */
function sampleAssetIds(spaceId: string, name: keyof typeof sampleArtwork) {
  const suffix = `${spaceId.replace(/^[a-z]+_/, '')}_${name}`
  return { assetId: `asset_${suffix}`, assetVersionId: `av_${suffix}` }
}

/** Stage 2 writes the pictures, which are named by their content; stage 3 registers them and places the cards in one transaction. */
async function writeSample(host: SpaceHost, locale: Locale): Promise<void> {
  const copy = sampleCopy[locale]
  const names = { alley: copy.shot, kira: copy.character, umbrella: copy.umbrella }
  const staged = await Promise.all((Object.entries(sampleArtwork) as [keyof typeof sampleArtwork, SampleArtwork][])
    .map(async ([name, art]) => ({ name, art, blob: await host.assets.stageBytes(new TextEncoder().encode(art.svg)) })))
  host.db.transaction(tx => {
    for (const { name, art, blob } of staged) host.assets.registerVersion(tx, {
      staged: blob, ids: sampleAssetIds(host.spaceId, name), kind: 'image', mime: 'image/svg+xml', origin: 'import', displayName: names[name], width: art.width, height: art.height,
    })
    host.canvas.apply({ kind: 'user' }, { requestId: `sample-seed-${host.spaceId}`, ops: [
      { op: 'frame.create', tempId: 'scene', x: 0, y: 0, w: 1080, h: 356, title: copy.frame, color: 'violet' },
      { op: 'node.create', tempId: 'shot', kind: 'image', x: 32, y: 64, w: 448, h: 252, title: copy.shot, category: copy.shotCategory, content: { assetVersionId: sampleAssetIds(host.spaceId, 'alley').assetVersionId } },
      { op: 'node.create', tempId: 'character', kind: 'image', x: 512, y: 64, w: 202, h: 252, title: copy.character, category: copy.characterCategory, content: { assetVersionId: sampleAssetIds(host.spaceId, 'kira').assetVersionId } },
      { op: 'node.create', tempId: 'prompt', kind: 'text', x: 746, y: 64, w: 302, h: 252, title: copy.promptTitle, category: copy.promptCategory, content: { text: copy.prompt }, inputNodeIds: ['shot', 'character'] },
    ] })
    // The cards were there before the author was: their first Undo must not take them away
    tx.delete(s.undoEntries).run()
  }, { behavior: 'immediate' })
}
