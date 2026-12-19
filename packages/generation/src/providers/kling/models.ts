import type { MediaKind } from '@vis/protocol'
import { z } from 'zod'
import { ProviderError } from '../types'

const imageMode = z.enum(['auto', 'first_frame', 'first_last', 'reference']).default('auto').meta({ 'x-vis-label': { zh: '参考图片模式', en: 'Reference image mode' }, 'x-vis-options': { 'auto': { zh: '自动', en: 'Auto' }, 'first_frame': { zh: '首帧', en: 'First frame' }, 'first_last': { zh: '首尾帧', en: 'First and last frames' }, 'reference': { zh: '参考图', en: 'Reference images' } } })
const video3 = z.strictObject({
  duration: z.int().min(3).max(15).default(5).meta({ 'x-vis-label': { zh: '时长', en: 'Duration' } }),
  aspect_ratio: z.enum(['16:9', '9:16', '1:1']).default('16:9').meta({ 'x-vis-label': { zh: '画幅', en: 'Aspect ratio' } }),
  resolution: z.enum(['720p', '1080p', '4k']).default('720p').meta({ 'x-vis-label': { zh: '分辨率', en: 'Resolution' } }),
  audio: z.enum(['native', 'off']).default('off').meta({ 'x-vis-label': { zh: '生成音频', en: 'Generate audio' }, 'x-vis-options': { 'native': { zh: '原生音频', en: 'Native audio' }, 'off': { zh: '关闭', en: 'Off' } } }),
  // The current API documents true and accepts plain prompts; shot_type/multi_prompt belong to the legacy API.
  multi_shot: z.boolean().default(true).meta({ 'x-vis-label': { zh: '多镜头', en: 'Multiple shots' } }),
  imageMode,
  n: z.literal(1).default(1).meta({ 'x-vis-label': { zh: '数量', en: 'Count' } }),
})
const video4 = z.strictObject({
  duration: z.int().min(3).max(30).optional().meta({ 'x-vis-label': { zh: '时长', en: 'Duration' } }),
  aspect_ratio: z.enum(['21:9', '16:9', '9:16', '1:1']).default('16:9').meta({ 'x-vis-label': { zh: '画幅', en: 'Aspect ratio' } }),
  resolution: z.enum(['720p', '1080p']).default('1080p').meta({ 'x-vis-label': { zh: '分辨率', en: 'Resolution' } }),
  imageMode,
  n: z.literal(1).default(1).meta({ 'x-vis-label': { zh: '数量', en: 'Count' } }),
})
// 4.5 Preview has no general references, so its image mode offers frames only and can never route to Omni.
const video45 = z.strictObject({
  duration: z.int().min(3).max(45).optional().meta({ 'x-vis-label': { zh: '时长', en: 'Duration' }, 'x-vis-description': { zh: '视频秒数，3–45；留空由服务根据提示词决定', en: 'Video duration in seconds, 3–45; leave empty to let the service decide from the prompt' } }),
  aspect_ratio: z.enum(['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16']).default('adaptive').meta({ 'x-vis-label': { zh: '画幅', en: 'Aspect ratio' }, 'x-vis-options': { adaptive: { zh: '自适应', en: 'Adaptive' } } }),
  resolution: z.enum(['1080p', '480p']).default('1080p').meta({ 'x-vis-label': { zh: '分辨率', en: 'Resolution' }, 'x-vis-description': { zh: '480p 为草稿质量预览', en: '480p is a draft-quality preview' }, 'x-vis-options': { '480p': { zh: '480p 草稿', en: '480p draft' } } }),
  imageMode: z.enum(['auto', 'first_frame', 'first_last']).default('auto').meta({ 'x-vis-label': { zh: '参考图片模式', en: 'Reference image mode' }, 'x-vis-options': { 'auto': { zh: '自动', en: 'Auto' }, 'first_frame': { zh: '首帧', en: 'First frame' }, 'first_last': { zh: '首尾帧', en: 'First and last frames' } } }),
  n: z.literal(1).default(1).meta({ 'x-vis-label': { zh: '数量', en: 'Count' } }),
})
const image3 = z.strictObject({
  resolution: z.enum(['1k', '2k', '4k']).default('1k').meta({ 'x-vis-label': { zh: '分辨率', en: 'Resolution' } }),
  aspect_ratio: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', 'auto']).default('auto').meta({ 'x-vis-label': { zh: '画幅', en: 'Aspect ratio' } }),
  n: z.int().min(1).max(9).default(1).meta({ 'x-vis-label': { zh: '数量', en: 'Count' } }),
})

// Official docs rechecked 2026-11-08: exposed scalar settings still match.
// Image n is corrected to the documented 1–9 range; result_type stays single to keep the billed count explicit.
// https://kling.ai/document-api/api/video/3-0-omni/text-to-video (api-DMdB1qIu.js)
// https://kling.ai/document-api/api/video/3-0-omni/image-to-video (api-BY1CXeMH.js)
// https://kling.ai/document-api/api/video/3-0-omni/video-omni (api-Bbpu4g7H.js)
// https://kling.ai/document-api/api/video/4-0/text-to-video (api-CkPOmmnb.js)
// https://kling.ai/document-api/api/video/4-0/image-to-video (api-DzZlXDtw.js)
// https://kling.ai/document-api/api/video/4-0/video-omni (api-xzby8pT2.js)
// https://kling.ai/document-api/api/image/3-0-omni/image-omni (api-CUCmNDnV.js)
// https://kling.ai/document-api/api/video/4-5-preview (text) and .../4-5-preview/image-to-video, checked 2026-12-19.
// Bundles are served under https://s15-kling.klingai.com/kos/s101/nlav112918/api-doc/assets/.
// Video IDs are the current path IDs; images still use the documented legacy model_name.
// 4.0 has native audio but documents no audio/multi_shot request controls: do not invent them.
// Duplicate external-id error codes, id length/charset limits and cross-region key portability remain undocumented.
// 1302/1303 are reconciled by the account-unique custom ID before allowing a retry.
export const KLING_MODELS = [
  { id: 'kling-3.0', label: 'Kling VIDEO 3.0', kind: 'video', schema: video3, references: 0, inputBytes: 50_000_000, promptLength: 3072 },
  { id: 'kling-3.0-omni', label: 'Kling VIDEO 3.0 Omni', kind: 'video', schema: video3, references: 7, inputBytes: 50_000_000, promptLength: 3072 },
  // A conservative 11,000-character cap also satisfies the documented mixed-language weighted limit.
  { id: 'kling-4.0', label: 'Kling VIDEO 4.0', kind: 'video', schema: video4, references: 10, inputBytes: 300_000_000, imageInputBytes: 30_000_000, promptLength: 11000 },
  // Weighted limit E/52000 + N/22000 <= 1 with an undefined character split: 22,000 code points is safe for any mix.
  // prompt_mode is omitted so the documented director default applies; draft-to-video stays a separate paid action.
  { id: 'kling-4.5-preview', label: 'Kling VIDEO 4.5 Preview', kind: 'video', schema: video45, references: 0, inputBytes: 30_000_000, imageInputBytes: 30_000_000, promptLength: 22000 },
  { id: 'kling-v3-omni', label: 'Kling IMAGE 3.0 Omni', kind: 'image', schema: image3, references: 10, inputBytes: 10_000_000, promptLength: 2500 },
] as const

export function klingModel(kind: MediaKind, model: string) {
  const entry = KLING_MODELS.find(entry => entry.kind === kind && entry.id === model)
  if (!entry) throw new ProviderError('rejected', 'Kling model is not supported for this media type', 'generation.kling_model_unsupported')
  return entry
}

export function klingParamsSchema(kind: MediaKind, model: string): z.ZodType<Record<string, unknown>> {
  // A user can configure an unknown ID. Keep catalog discovery readable while refusing unverified calls.
  return KLING_MODELS.find(entry => entry.kind === kind && entry.id === model)?.schema ?? z.never()
}
