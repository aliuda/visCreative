import { z } from 'zod'
import { Id, Revision } from './common'
import { Locale, SpaceSummary } from './runtime'

// RFC 0064: the first-run guide and its local starter sample. One record per data directory, in app.db settings.
export const OnboardingStatus = z.enum(['unseen', 'in_progress', 'completed', 'dismissed'])
export type OnboardingStatus = z.infer<typeof OnboardingStatus>
export const OnboardingStep = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
export type OnboardingStep = z.infer<typeof OnboardingStep>

export const OnboardingState = z.object({
  version: z.literal(1),
  revision: Revision,
  status: OnboardingStatus,
  step: OnboardingStep,
  completedSteps: z.array(OnboardingStep).max(4),
  // The sample is an ordinary project to every canvas service; only this field says which one it is
  sampleSpaceId: Id.nullable(),
  sampleUmbrellaAssetVersionId: Id.nullable(),
  /** false between reserving the sample and publishing its content; the next openSample finishes it */
  seeded: z.boolean(),
  skippedSetup: z.boolean(),
  reason: z.enum(['first_run', 'existing_user', 'replay']),
  updatedAt: z.int(),
})
export type OnboardingState = z.infer<typeof OnboardingState>

/** unknown: this Agent has no check of its own, so it is offered without having been looked for. Never shown as found. */
export const ReadinessState = z.enum(['detected', 'unknown', 'missing'])
export type ReadinessState = z.infer<typeof ReadinessState>
export const OnboardingReadiness = z.object({
  provider: z.enum(['detected', 'missing']),
  agent: ReadinessState,
  /** The service whose settings page helps most; null when the author has none yet */
  targetProviderId: z.string().nullable(),
})
export type OnboardingReadiness = z.infer<typeof OnboardingReadiness>

const Snapshot = z.object({ state: OnboardingState, sampleSpace: SpaceSummary.nullable() })
export type OnboardingSnapshot = z.infer<typeof Snapshot>

export const onboarding = {
  get: { params: z.strictObject({}), result: Snapshot.extend({ readiness: OnboardingReadiness }) },
  readiness: { params: z.strictObject({}), result: z.object({ readiness: OnboardingReadiness }) },
  openSample: { params: z.strictObject({ locale: Locale.optional(), expectedRevision: Revision.optional() }), result: Snapshot },
  advance: {
    params: z.strictObject({ expectedRevision: Revision, step: OnboardingStep, completedStep: OnboardingStep.optional(), skippedSetup: z.boolean().optional() }),
    result: Snapshot,
  },
  finish: { params: z.strictObject({ expectedRevision: Revision, outcome: z.enum(['completed', 'dismissed']) }), result: Snapshot },
  // forceDetachPeers: the author saw that another window shows the sample and removes it anyway
  removeSample: { params: z.strictObject({ expectedRevision: Revision, forceDetachPeers: z.boolean().optional() }), result: Snapshot },
} as const
