import { AudioGenerationParams, type MediaKind } from '@vis/protocol'
import { z } from 'zod'

export const MINIMAX_MAX_OUTPUT_BYTES = 256 * 1024 * 1024
export const MINIMAX_IMAGE_MAX_OUTPUT_BYTES = 50_000_000
export const MINIMAX_AUDIO_MAX_OUTPUT_BYTES = 64 * 1024 * 1024
// The current image reference does not publish a latency SLA. Leave ample time for synchronous generation.
export const MINIMAX_IMAGE_TIMEOUT_MS = 300_000
const ratio = z.enum(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'])
const imageMode = z.enum(['auto', 'first_frame', 'first_last', 'reference']).default('auto').meta({ 'x-vis-label': { zh: '参考图片模式', en: 'Reference image mode' }, 'x-vis-options': { 'auto': { zh: '自动', en: 'Auto' }, 'first_frame': { zh: '首帧', en: 'First frame' }, 'first_last': { zh: '首尾帧', en: 'First and last frames' }, 'reference': { zh: '参考图', en: 'Reference images' } } })
type VideoSpec = { minDuration: 4 | 5; resolutions: readonly ['480P', '768P'] | readonly ['768P', '2K']; expansion?: true }
const video = ({ minDuration, resolutions, expansion }: VideoSpec) => z.strictObject({
  duration: z.int().min(minDuration).max(15).default(5).meta({ 'x-vis-label': { zh: '时长', en: 'Duration' } }),
  resolution: z.enum(resolutions).default('768P').meta({ 'x-vis-label': { zh: '分辨率', en: 'Resolution' } }),
  ratio: ratio.default('16:9').meta({ 'x-vis-label': { zh: '画幅', en: 'Aspect ratio' } }),
  imageMode,
  n: z.literal(1).default(1).meta({ 'x-vis-label': { zh: '数量', en: 'Count' } }),
  ...(expansion ? {
    prompt_expansion_mode: z.enum(['disabled', 'balanced', 'quality']).optional().meta({
      'x-vis-label': { zh: '提示词扩展模式', en: 'Prompt expansion mode' },
      'x-vis-options': { disabled: { zh: '关闭', en: 'Disabled' }, balanced: { zh: '均衡', en: 'Balanced' }, quality: { zh: '质量优先', en: 'Quality' } },
    }),
  } : {}),
})
const dimension = z.int().min(512).max(2048).multipleOf(8)
const image = z.strictObject({
  aspect_ratio: z.enum(['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9']).optional().meta({ 'x-vis-label': { zh: '画幅', en: 'Aspect ratio' } }),
  width: dimension.optional().meta({ 'x-vis-label': { zh: '宽度', en: 'Width' } }),
  height: dimension.optional().meta({ 'x-vis-label': { zh: '高度', en: 'Height' } }),
  n: z.int().min(1).max(9).default(1).meta({ 'x-vis-label': { zh: '数量', en: 'Count' } }),
  seed: z.int().optional().meta({ 'x-vis-label': { zh: '随机种子', en: 'Seed' } }),
  prompt_optimizer: z.boolean().default(false).meta({ 'x-vis-label': { zh: '优化提示词', en: 'Optimize prompt' } }),
}).superRefine((params, ctx) => {
  if ((params.width === undefined) !== (params.height === undefined)) ctx.addIssue({ code: 'custom', message: 'Width and height must be provided together' })
  if (params.aspect_ratio !== undefined && params.width !== undefined) ctx.addIssue({ code: 'custom', message: 'Choose dimensions or an aspect ratio' })
})

// https://platform.minimax.io/docs/api-reference/music-generation.md (2026-12-15)
// Duration is measured from the output. The music endpoint has no duration control.
export const musicParams = AudioGenerationParams.omit({ duration: true }).extend({
  n: z.literal(1).default(1).meta({ 'x-vis-label': { zh: '数量', en: 'Count' } }),
  lyrics: z.string().max(3500).optional().meta({
    'x-vis-label': { zh: '歌词', en: 'Lyrics' },
    'x-vis-description': { zh: '留空时根据提示词生成歌词，纯音乐模式除外。', en: 'Leave blank to generate lyrics from the prompt unless instrumental mode is on.' },
  }),
  instrumental: AudioGenerationParams.shape.instrumental.default(false).meta({ 'x-vis-label': { zh: '纯音乐', en: 'Instrumental' } }),
  format: z.enum(['mp3', 'wav']).default('mp3').meta({ 'x-vis-label': { zh: '音频格式', en: 'Audio format' } }),
}).refine(params => !params.instrumental || !params.lyrics?.trim(), { message: 'Instrumental music cannot include lyrics' })

// Official documentation rechecked 2026-11-08: existing scalar ranges/enums/defaults match.
// https://platform.minimax.cn/docs/api-reference/video-generation-v2-create.md (China host: api.minimax.cn)
// https://platform.minimax.io/docs/api-reference/video-generation-v2-create.md
// https://platform.minimax.io/docs/api-reference/video-generation-v2-query.md (refresh expired output URLs)
// https://platform.minimax.io/docs/api-reference/video-generation-v2-list.md (no client task ID filter)
// https://platform.minimax.io/docs/api-reference/video-generation-v2-delete.md (unsafe cancel/delete race)
// https://platform.minimax.io/docs/api-reference/image-generation-t2i.md
// https://platform.minimax.io/docs/api-reference/image-generation-i2i.md
// https://platform.minimax.io/docs/guides/image-generation.md (one character reference)
// https://platform.minimax.io/docs/api-reference/errorcode.md
// Expose image references and frames in this wave; video/audio references and HEIF inputs are not exposed.
// Rechecked 2026-12-01 on the international v2 reference: MiniMax-H3-Max-Turbo (480P/768P, 5–15 s, extra.prompt_expansion_mode),
// MiniMax-H3-MG (768P/2K, 4–15 s, hosted by MachGen) and MiniMax-H3-NC (480P/768P, 4–15 s, hosted by Nunchux AI). The China
// reference does not list them, so Settings marks them international. Resolution and duration are required with no vendor
// default; 768P and 5 s are valid for every model here. Text-to-video needs a concrete ratio and frame requests send adaptive,
// which is what the reference asks of image-to-video; the adaptive caveat for H3-Lite and H3-NC concerns reference-to-video.
// The international page now also lists 480P for MiniMax-H3; the China page does not, so that schema stays 768P/2K.
const VIDEO_SPECS: Record<string, VideoSpec> = {
  'MiniMax-H3': { minDuration: 4, resolutions: ['768P', '2K'] },
  'MiniMax-H3-Highspeed': { minDuration: 4, resolutions: ['480P', '768P'] },
  'MiniMax-H3-Lite': { minDuration: 4, resolutions: ['480P', '768P'] },
  'MiniMax-H3-Max': { minDuration: 5, resolutions: ['480P', '768P'], expansion: true },
  'MiniMax-H3-Max-Turbo': { minDuration: 5, resolutions: ['480P', '768P'], expansion: true },
  'MiniMax-H3-MG': { minDuration: 4, resolutions: ['768P', '2K'] },
  'MiniMax-H3-NC': { minDuration: 4, resolutions: ['480P', '768P'] },
}
/** Served by the international region only; the China v2 reference does not list them. */
export const MINIMAX_INTERNATIONAL_ONLY: readonly string[] = ['MiniMax-H3-Max-Turbo', 'MiniMax-H3-MG', 'MiniMax-H3-NC']
export const MINIMAX_MODELS = [
  ...Object.entries(VIDEO_SPECS).map(([id, spec]) => ({ id, label: id, kind: 'video' as const, schema: video(spec), references: 9, promptLength: 7000 })),
  { id: 'image-01', label: 'MiniMax Image 01', kind: 'image' as const, schema: image, references: 1, promptLength: 1500 },
  ...['music-3.0', 'music-2.6'].map(id => ({ id, label: `MiniMax Music ${id.slice(6)}`, kind: 'audio' as const, schema: musicParams, references: 0, promptLength: 2000 })),
]

export function minimaxParamsSchema(kind: MediaKind, model: string): z.ZodType<Record<string, unknown>> {
  if (kind === 'audio') return musicParams
  return MINIMAX_MODELS.find(entry => entry.kind === kind && entry.id === model)?.schema ?? z.never()
}
