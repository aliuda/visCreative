import { ReferenceSkillId } from '@vis/protocol'
import { ground } from './ground'
import { reframe } from './reframe'
import { sharpen } from './sharpen'
import { beatCut } from './beat-cut'
import { tightenToDuration } from './tighten-to-duration'
import type { ReferenceSkillSource } from './types'
import { trimSilence } from './trim-silence'
import { verticalReframe } from './vertical-reframe'

const sources: Record<ReferenceSkillId, ReferenceSkillSource> = {
  'beat-cut': beatCut,
  'tighten-to-duration': tightenToDuration,
  'vertical-reframe': verticalReframe,
  'trim-silence': trimSilence,
  ground,
  reframe,
  sharpen,
}

/** Follows the enum, so the contract alone decides which examples exist and in what order. */
export const REFERENCE_SKILLS: readonly ReferenceSkillSource[] = ReferenceSkillId.options.map(id => sources[id])
