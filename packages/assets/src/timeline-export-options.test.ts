import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { TimelineClip, TimelineDoc, TimelineTrack } from '@vis/protocol'
import { encoderForQuality } from './encoder-quality'
import { planTimelineRender, type ProbedStreams, type TimelineSource } from './timeline-render'
import type { VideoEncoder } from './video-encoder'

// Timeline export options (timeline.export { audioOnly?, quality? }): omitted options must plan exactly as before.
const encoder: VideoEncoder = { name: 'libx264', args: ['-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'], hardware: false }
const streams: ProbedStreams = {
  video: { codec: 'h264', width: 320, height: 240, pixelFormat: 'yuv420p', frameRate: '30/1', timeBase: '1/15360' },
  audio: { codec: 'aac', sampleRate: 48000, channels: 2, channelLayout: 'stereo', timeBase: '1/48000' },
}
type Source = TimelineSource & ProbedStreams
const video = (name = 'one'): Source => ({ kind: 'video', path: resolve('timeline sources', `${name}.mp4`), durationMs: 2000, ...structuredClone(streams) })
const image = (): Source => ({ kind: 'image', path: resolve('timeline sources', 'still.png'), video: { ...streams.video!, codec: 'png' } })
const clip = (id = 'one', overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id: `clip-${id}`, source: { nodeId: `node-${id}`, assetVersionId: id }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const track = (clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack => ({ id: 'video-track', kind: 'video', muted: false, volume: 1, clips, ...overrides })
const sources = new Map([['one', video()], ['still', image()]])
// A single untouched H.264/AAC clip: the default export copies streams instead of encoding
const copyable = (): TimelineDoc => ({ version: 1, tracks: [track([clip()])] })
const withCaptions = (): TimelineDoc => ({
  version: 1, tracks: [track([clip('one', { volume: 0.8 })]), track([clip('one', { id: 'clip-music', startMs: 500 })], { id: 'music', kind: 'audio' })],
  textTracks: [{ id: 'text', hidden: false, clips: [{ id: 'caption', startMs: 0, durationMs: 1000, text: 'Hello', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }],
})
const fonts = new Map([['builtin:noto-sans-sc', { family: 'Noto Sans SC', path: '/fonts/noto.ttf' }]])

describe('export quality encoder settings', () => {
  const profiles: VideoEncoder[] = [
    { name: 'libx264', hardware: false, args: ['-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'] },
    { name: 'h264_nvenc', hardware: true, args: ['-preset', 'p4', '-rc', 'vbr', '-cq', '20', '-b:v', '0', '-pix_fmt', 'yuv420p'] },
    { name: 'h264_qsv', hardware: true, args: ['-preset', 'veryfast', '-global_quality', '20', '-pix_fmt', 'nv12'] },
    { name: 'h264_amf', hardware: true, args: ['-quality', 'balanced', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '20', '-pix_fmt', 'nv12'] },
    { name: 'h264_mf', hardware: true, args: ['-hw_encoding', '1', '-b:v', '8M', '-pix_fmt', 'nv12'] },
    { name: 'h264_videotoolbox', hardware: true, args: ['-allow_sw', '0', '-b:v', '8M', '-pix_fmt', 'yuv420p'] },
    { name: 'h264_vaapi', hardware: true, inputArgs: ['-vaapi_device', '/dev/dri/renderD128'], filter: 'format=nv12,hwupload', args: ['-rc_mode', 'CQP', '-qp', '20'] },
    { name: 'libopenh264', hardware: false, args: ['-b:v', '8M', '-maxrate', '12M', '-pix_fmt', 'yuv420p'] },
  ]
  it.each(profiles)('keeps $name unchanged for standard or omitted quality', profile => {
    expect(encoderForQuality(profile)).toBe(profile)
    expect(encoderForQuality(profile, 'standard')).toBe(profile)
  })
  it('lowers constant quality or halves bitrate for draft, and the reverse for high, in every profile', () => {
    const args = (quality: 'draft' | 'high') => Object.fromEntries(profiles.map(profile => [profile.name, encoderForQuality(profile, quality).args]))
    expect(args('draft')).toEqual({
      libx264: ['-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p'],
      h264_nvenc: ['-preset', 'p1', '-rc', 'vbr', '-cq', '28', '-b:v', '0', '-pix_fmt', 'yuv420p'],
      h264_qsv: ['-preset', 'veryfast', '-global_quality', '28', '-pix_fmt', 'nv12'],
      h264_amf: ['-quality', 'speed', '-rc', 'cqp', '-qp_i', '28', '-qp_p', '28', '-pix_fmt', 'nv12'],
      h264_mf: ['-hw_encoding', '1', '-b:v', '4M', '-pix_fmt', 'nv12'],
      h264_videotoolbox: ['-allow_sw', '0', '-b:v', '4M', '-pix_fmt', 'yuv420p'],
      h264_vaapi: ['-rc_mode', 'CQP', '-qp', '28'],
      libopenh264: ['-b:v', '4M', '-maxrate', '6M', '-pix_fmt', 'yuv420p'],
    })
    expect(args('high')).toEqual({
      libx264: ['-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p'],
      h264_nvenc: ['-preset', 'p6', '-rc', 'vbr', '-cq', '16', '-b:v', '0', '-pix_fmt', 'yuv420p'],
      h264_qsv: ['-preset', 'slower', '-global_quality', '16', '-pix_fmt', 'nv12'],
      h264_amf: ['-quality', 'quality', '-rc', 'cqp', '-qp_i', '16', '-qp_p', '16', '-pix_fmt', 'nv12'],
      h264_mf: ['-hw_encoding', '1', '-b:v', '16M', '-pix_fmt', 'nv12'],
      h264_videotoolbox: ['-allow_sw', '0', '-b:v', '16M', '-pix_fmt', 'yuv420p'],
      h264_vaapi: ['-rc_mode', 'CQP', '-qp', '16'],
      libopenh264: ['-b:v', '16M', '-maxrate', '24M', '-pix_fmt', 'yuv420p'],
    })
  })
  it('keeps device setup and never mutates the shared profile', () => {
    const vaapi = profiles[6]!
    const before = structuredClone(vaapi)
    const draft = encoderForQuality(vaapi, 'draft')
    expect(draft).toMatchObject({ name: 'h264_vaapi', hardware: true, inputArgs: ['-vaapi_device', '/dev/dri/renderD128'], filter: 'format=nv12,hwupload' })
    expect(vaapi).toEqual(before)
  })
})

describe('timeline render options', () => {
  it('plans exactly as before when options are omitted or standard (I1)', () => {
    for (const document of [copyable(), withCaptions()]) {
      const before = planTimelineRender(document, sources, { encoder, fonts })
      expect(planTimelineRender(document, sources, { encoder, fonts, quality: 'standard' })).toEqual(before)
      expect(planTimelineRender(document, sources, { encoder, fonts, audioOnly: false, quality: undefined })).toEqual(before)
    }
    expect(planTimelineRender(copyable(), sources, { encoder }).mode).toBe('copy')
  })
  it('encodes instead of stream copying when quality changes, with that quality in the encoder arguments', () => {
    const draft = planTimelineRender(copyable(), sources, { encoder, quality: 'draft' })
    expect(draft.mode).toBe('encode')
    expect(draft.args.join(' ')).toContain('-c:v libx264 -preset ultrafast -crf 28')
    const high = planTimelineRender(copyable(), sources, { encoder, quality: 'high' })
    expect(high.args.join(' ')).toContain('-c:v libx264 -preset medium -crf 16')
  })
  it('mixes every clip sound into an M4A without picture, overlays or captions when audio only', () => {
    const result = planTimelineRender(withCaptions(), sources, { encoder, fonts, audioOnly: true })
    expect(result).toMatchObject({ mode: 'encode', output: 'audio', ext: 'm4a', durationMs: 2500 })
    expect(result.width).toBeUndefined()
    expect(result.args).toContain('-vn')
    expect(result.args).not.toContain('-c:v')
    expect(result.files.map(file => file.name)).toEqual(['filter.txt'])
    expect(result.copies).toEqual([])
    const graph = result.files[0]!.content
    expect(graph).not.toContain('[video]')
    expect(graph).not.toMatch(/\[\d+:v:0\]/)
    expect(graph).toContain('amix=inputs=3:normalize=0')
    // Audio only is never a stream copy, even for a copy-eligible timeline
    expect(planTimelineRender(copyable(), sources, { encoder, audioOnly: true })).toMatchObject({ mode: 'encode', output: 'audio' })
  })
  it('composes with an In/Out range (issue #35): an M4A of the window, or the window encoded at the chosen quality', () => {
    const audio = planTimelineRender(withCaptions(), sources, { encoder, fonts, audioOnly: true, range: { startMs: 500, endMs: 1500 } })
    expect(audio).toMatchObject({ mode: 'encode', output: 'audio', ext: 'm4a', durationMs: 1000 })
    expect(audio.args).toContain('-vn')
    expect(audio.files[0]!.content).toContain('atrim=start=0.500:end=1.500')
    expect(audio.files[0]!.content).not.toContain('[video]')
    const high = planTimelineRender(copyable(), sources, { encoder, quality: 'high', range: { startMs: 500, endMs: 1500 } })
    expect(high).toMatchObject({ mode: 'encode', output: 'video', durationMs: 1000 })
    expect(high.args.join(' ')).toContain('-c:v libx264 -preset medium -crf 16')
  })
  it('exports a timeline without any sound as a silent track of its full length (F3)', () => {
    const silent: TimelineDoc = { version: 1, tracks: [track([clip('still', { outMs: 3000 })])],
      textTracks: [{ id: 'text', hidden: false, clips: [{ id: 'caption', startMs: 0, durationMs: 4000, text: 'Only text', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }] }
    const result = planTimelineRender(silent, sources, { encoder, audioOnly: true })
    expect(result).toMatchObject({ output: 'audio', ext: 'm4a', durationMs: 4000 })
    // No input file is opened: the silent bed alone is the output, so ffmpeg cannot wait on a missing stream
    expect(result.args).not.toContain('-i')
    expect(result.files[0]!.content).toContain('anullsrc=r=48000:cl=stereo,atrim=duration=4.000[silence]')
    expect(result.files[0]!.content).toContain('[silence]amix=inputs=1')
  })
})
