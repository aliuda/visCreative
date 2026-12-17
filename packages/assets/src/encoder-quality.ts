import type { TimelineExportQuality } from '@vis/protocol'
import type { VideoEncoder } from './video-encoder'

// Quality levels adjust the knob each profile already sets, so every encoder keeps its own rate-control mode.
// Constant-quality values move a few steps around the standard 20; bitrate targets halve or double.
const QUALITY_LEVELS: Record<Exclude<TimelineExportQuality, 'standard'>, { level: string; bitrate: number; presets: Record<string, string> }> = {
  draft: { level: '28', bitrate: 0.5, presets: { libx264: 'ultrafast', h264_nvenc: 'p1', h264_qsv: 'veryfast', h264_amf: 'speed' } },
  high: { level: '16', bitrate: 2, presets: { libx264: 'medium', h264_nvenc: 'p6', h264_qsv: 'slower', h264_amf: 'quality' } },
}
const LEVEL_FLAGS = new Set(['-crf', '-cq', '-global_quality', '-qp_i', '-qp_p', '-qp'])
const PRESET_FLAGS = new Set(['-preset', '-quality'])

/** The encoder with its arguments set for an export quality; standard (or omitted) returns the encoder unchanged. */
export function encoderForQuality(encoder: VideoEncoder, quality: TimelineExportQuality = 'standard'): VideoEncoder {
  if (quality === 'standard') return encoder
  const level = QUALITY_LEVELS[quality]
  const args = encoder.args.map((value, index) => {
    const flag = encoder.args[index - 1]
    if (flag === undefined) return value
    if (LEVEL_FLAGS.has(flag)) return level.level
    // '-b:v 0' tells NVENC to use constant quality; only a real bitrate target scales.
    const megabits = (flag === '-b:v' || flag === '-maxrate') ? /^([1-9]\d*)M$/.exec(value) : null
    if (megabits) return `${Math.max(1, Math.round(Number(megabits[1]) * level.bitrate))}M`
    if (PRESET_FLAGS.has(flag) && level.presets[encoder.name]) return level.presets[encoder.name]!
    return value
  })
  return { ...encoder, args }
}
