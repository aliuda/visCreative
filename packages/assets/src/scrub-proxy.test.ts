import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { scrubProxySeconds } from '@vis/protocol'
import { detectVideoEncoder } from './encoders'
import { checkScrubProxy, classifyScrub, probeScrubPackets, probeScrubStream, proxyable, scrubEncodeArgs, scrubEstimateBytes, scrubLut, scrubLutName, scrubSize, type ScrubPacket, type ScrubStream } from './scrub-proxy'

/** Packets of a constant-rate stream with a key every `gop` frames; `bytes` per frame */
function packets(fps: number, gop: number, seconds: number, bytes = 10_000, offset = 0): ScrubPacket[] {
  return Array.from({ length: Math.round(fps * seconds) }, (_, i) => ({ pts: offset + i / fps, duration: 1 / fps, size: bytes, key: i % gop === 0 }))
}

const sdr: ScrubStream = { index: 0, width: 1920, height: 1080, displayWidth: 1920, displayHeight: 1080, durationMs: 22_000, endMs: 22_000, startS: 0, pixFmt: 'yuv420p', transfer: 'bt709', primaries: 'bt709', matrix: 'bt709', range: 'tv', alpha: false }

describe('scrub classification (bracketed probe rule)', () => {
  it('separates the measured fast phones from long GOPs at 1.10 s', () => {
    // iPhone 7 Plus: 1.067 s between keys at 7.7 Mbit/s seeks fast
    expect(classifyScrub(packets(30, 32, 20, 32_000), 4, 9, 1080)).toBe('fast')
    // 1.0 s, the plan's first cut, would have marked it slow; 2 s is the shortest isolated slow GOP
    expect(classifyScrub(packets(30, 60, 20, 32_000), 4, 9, 1080)).toBe('slow')
    // 1.133 s is past the cut
    expect(classifyScrub(packets(30, 34, 20, 32_000), 4, 9, 1080)).toBe('slow')
  })

  it('uses rate and coded height', () => {
    // 30 frames/s × 125 kB = 30 Mbit/s with a 1 s GOP
    expect(classifyScrub(packets(30, 30, 10, 125_000), 2, 5, 1080)).toBe('slow')
    expect(classifyScrub(packets(30, 30, 10, 124_000), 2, 5, 1080)).toBe('fast')
    // Coded, before autorotation: a portrait 1080x1920 phone is 1080 coded rows
    expect(classifyScrub(packets(30, 30, 10), 2, 5, 2160)).toBe('slow')
  })

  it('brackets a trim shorter than one GOP instead of reading a single key as a short GOP', () => {
    const long = packets(30, 150, 30)
    // 0.4 s trim inside a 5 s GOP: the key before (5 s) and the key after (10 s) bracket it
    expect(classifyScrub(long.filter(packet => packet.pts >= 5 && packet.pts < 10.5), 6, 6.4, 1080)).toBe('slow')
    // A single key read with nothing after it: key to end of read is a lower bound
    expect(classifyScrub(long.filter(packet => packet.pts >= 5 && packet.pts < 7), 5.2, 5.4, 1080)).toBe('slow')
    // 60 fps short GOP with a short trim stays fast
    expect(classifyScrub(packets(60, 60, 10).filter(packet => packet.pts >= 2 && packet.pts < 4.2), 2.1, 2.3, 1080)).toBe('fast')
  })

  it('takes the final key to EOF as a lower bound', () => {
    const tail = packets(30, 30, 10).map((packet, i) => ({ ...packet, key: i === 0 || i === 210 }))
    // Keys at 0 and 7 s; a clip at the end of the file sees 7 s → 10 s with no later key
    expect(classifyScrub(tail.filter(packet => packet.pts >= 7), 8, 9.9, 1080)).toBe('slow')
  })

  it('does not classify all-key streams, at any height', () => {
    expect(classifyScrub(packets(30, 1, 10, 400_000), 2, 5, 1080)).toBe('fast')
    expect(classifyScrub(packets(30, 1, 10), 2, 5, 2160)).toBe('fast')
  })

  it('compares key gaps in whole microseconds, so exactly 1.10 s is not past the cut', () => {
    // Keys at 3.3 s and 4.4 s: in floating point 4.4 - 3.3 is a little over 1.1
    expect(classifyScrub(packets(10, 11, 10).filter(packet => packet.pts >= 3.3 && packet.pts < 5), 3.4, 4.3, 1080)).toBe('fast')
  })
})

describe('proxyable', () => {
  it('converts 8- and 10-bit SDR, keeps HDR off unless enabled, and refuses alpha and unknown signalling', () => {
    expect(proxyable(sdr)).toBe(true)
    expect(proxyable({ ...sdr, pixFmt: 'yuv420p10le' })).toBe(true)
    // Untagged: tagged as BT.709 by the recipe
    const { transfer: _t, primaries: _p, matrix: _m, ...untagged } = sdr
    expect(proxyable(untagged)).toBe(true)
    const pq = { ...sdr, pixFmt: 'yuv420p10le', transfer: 'smpte2084', primaries: 'bt2020', matrix: 'bt2020nc' }
    const hlg = { ...pq, transfer: 'arib-std-b67' }
    expect(proxyable(pq)).toBe(false)
    expect(proxyable(hlg)).toBe(false)
    expect(proxyable(pq, { hdr: true })).toBe(true)
    expect(proxyable(hlg, { hdr: true })).toBe(true)
    expect(proxyable({ ...sdr, alpha: true })).toBe(false)
    expect(proxyable({ ...sdr, durationMs: 0 })).toBe(false)
    expect(proxyable({ ...sdr, transfer: 'log100' })).toBe(false)
    expect(proxyable({ ...sdr, primaries: 'smpte432' })).toBe(false)
  })
})

describe('scrub output size', () => {
  it('picks the smallest bucket at or above the request, at most 1080, never upscaling', () => {
    expect(scrubSize(sdr, 400)).toEqual({ width: 960, height: 540 })
    expect(scrubSize(sdr, 541)).toEqual({ width: 1280, height: 720 })
    expect(scrubSize(sdr, 2000)).toEqual({ width: 1920, height: 1080 })
    expect(scrubSize({ displayWidth: 640, displayHeight: 360 }, 1080)).toEqual({ width: 640, height: 360 })
  })

  it('uses the SAR-applied display aspect and quarter turns, rounded even', () => {
    // 1440x1080 anamorphic with SAR 4:3 displays 1920 wide
    expect(scrubSize({ displayWidth: 1440 * 4 / 3, displayHeight: 1080 }, 540)).toEqual({ width: 960, height: 540 })
    // Portrait phone: 3840x2160 coded, rotated 90
    expect(scrubSize({ displayWidth: 2160, displayHeight: 3840 }, 1000)).toEqual({ width: 608, height: 1080 })
    const odd = scrubSize({ displayWidth: 1001, displayHeight: 563 }, 1080)
    expect(odd.width % 2 + odd.height % 2).toBe(0)
  })

  it('reserves the measured bytes per minute', () => {
    expect(scrubEstimateBytes('h264_nvenc', 1080, 60_000)).toBe(375e6)
    expect(scrubEstimateBytes('h264_nvenc', 540, 60_000)).toBe(150e6)
    expect(scrubEstimateBytes('libopenh264', 540, 30_000)).toBe(162.5e6)
    expect(scrubEstimateBytes('libopenh264', 608, 60_000)).toBe(375e6)
  })
})

describe('scrub recipe', () => {
  it('seeks accurately, keeps the demux time base and passthrough timing, tags the input and stays silent', () => {
    const args = scrubEncodeArgs({ path: '/m/in.mov', stream: { ...sdr, startS: 0.5 }, rangeStartMs: 3000, rangeEndMs: 9000 },
      { path: '/c/out.tmp', width: 960, height: 540, maxBytes: 1000 }, { name: 'libopenh264', hardware: false, args: ['-b:v', '8M'] })
    expect(args.slice(args.indexOf('-ss'), args.indexOf('-ss') + 2)).toEqual(['-ss', '2.500000'])
    expect(args.slice(args.indexOf('-t'), args.indexOf('-t') + 2)).toEqual(['-t', '6.000000'])
    expect(args).toEqual(expect.arrayContaining(['-an', '-fps_mode', 'passthrough', '-enc_time_base:v', 'demux', '-g', '1', '-bf', '0', '-fs', '1000']))
    expect(args[args.indexOf('-vf') + 1]).toBe('setparams=color_trc=bt709:color_primaries=bt709:colorspace=bt709:range=tv,scale=960:540:out_transfer=bt709:out_primaries=bt709:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1')
  })

  it('tone-maps HDR through the LUT named relative to the working directory', () => {
    const hlg = { ...sdr, transfer: 'arib-std-b67', primaries: 'bt2020', matrix: 'bt2020nc' }
    const args = scrubEncodeArgs({ path: 'C:\\m\\in.mov', stream: hlg, rangeStartMs: 0, rangeEndMs: 1000 }, { path: 'o', width: 960, height: 540, maxBytes: 1 }, { name: 'h264_nvenc', hardware: true, args: ['-g', '0', '-bf', '0'] })
    expect(args[args.indexOf('-vf') + 1]).toContain(`lut3d=file=${scrubLutName('arib-std-b67')}:interp=tetrahedral`)
    expect(args.filter(arg => arg === '-bf')).toHaveLength(1)
    const lut = scrubLut('arib-std-b67').trim().split('\n')
    expect(lut[0]).toBe('LUT_3D_SIZE 33')
    expect(lut).toHaveLength(1 + 33 ** 3)
    expect(lut[1]).toBe('0.0000000 0.0000000 0.0000000')
    expect(lut.at(-1)).toBe('1.0000000 1.0000000 1.0000000')
  })
})

describe('scrub proxy check', () => {
  const original = packets(30, 90, 22)
  const proxyOf = (from: number, to: number, shift = 0) => original.filter(packet => packet.pts * 1000 >= from && packet.pts * 1000 < to).map(packet => ({ ...packet, pts: packet.pts - from / 1000 + shift, key: true }))

  it('accepts an exact proxy and records its first frame and offset', () => {
    expect(checkScrubProxy(proxyOf(3000, 9000), original, 3000, 9000)).toEqual({ firstMs: 3000, offsetMs: 0 })
    const shifted = checkScrubProxy(proxyOf(3010, 9000, 0.004), original, 3010, 9000)!
    expect(shifted.firstMs).toBeCloseTo(3033.333, 2)
    expect(shifted.offsetMs).toBeCloseTo(4, 6)
    // The player's map lands every proxy frame on its original
    expect(scrubProxySeconds({ rangeStartMs: 3010, ...shifted }, 5000)).toBeCloseTo(5 - 3.010 + shifted.offsetMs / 1000, 9)
  })

  it('refuses a missing tail, a moved frame and a non-key packet', () => {
    expect(checkScrubProxy(proxyOf(3000, 8000), original, 3000, 9000)).toBeUndefined()
    const moved = proxyOf(3000, 9000)
    moved[40] = { ...moved[40]!, pts: moved[40]!.pts + 0.004 }
    expect(checkScrubProxy(moved, original, 3000, 9000)).toBeUndefined()
    const inter = proxyOf(3000, 9000)
    inter[5] = { ...inter[5]!, key: false }
    expect(checkScrubProxy(inter, original, 3000, 9000)).toBeUndefined()
    expect(checkScrubProxy([], original, 3000, 9000)).toBeUndefined()
  })
})

const ffmpegAvailable = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true } catch { return false } })()

describe.skipIf(!ffmpegAvailable)('scrub proxy with real ffmpeg', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-scrub-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const make = (name: string, args: string[]) => {
    const path = join(dir, name)
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args, '-y', path])
    return path
  }

  it.each([
    ['29.97 fps', '30000/1001', [] as string[]],
    ['a non-zero stream start', '25', ['-output_ts_offset', '1.5']],
  ])('encodes an exact all-intra range for %s', async (_name, rate, extra) => {
    const source = make(`src-${rate.replace('/', '_')}.mp4`, ['-f', 'lavfi', '-i', `testsrc2=size=320x240:rate=${rate}:duration=8`, '-c:v', 'libx264', '-g', '75', '-bf', '2', '-pix_fmt', 'yuv420p', ...extra])
    const stream = (await probeScrubStream(source))!
    expect(stream).toMatchObject({ width: 320, height: 240, displayWidth: 320, displayHeight: 240, alpha: false })
    const start = stream.startS
    const range = { rangeStartMs: Math.round((start + 2.2) * 1000), rangeEndMs: Math.round((start + 6.1) * 1000) }
    const original = await probeScrubPackets(source, stream, range.rangeStartMs / 1000, range.rangeEndMs / 1000 + 2)
    expect(classifyScrub(original, range.rangeStartMs / 1000, range.rangeEndMs / 1000, stream.height)).toBe('slow')
    const encoder = await detectVideoEncoder({ intra: true, output: { width: 320, height: 240, fps: 30 } })
    const out = join(dir, `out-${rate.replace('/', '_')}.mp4`)
    execFileSync('ffmpeg', scrubEncodeArgs({ path: source, stream, ...range }, { path: out, width: 320, height: 240, maxBytes: 50e6 }, encoder))
    const proxy = await probeScrubPackets(out, { index: 0 }, 0, 100)
    const checked = checkScrubProxy(proxy, original, range.rangeStartMs, range.rangeEndMs)
    expect(checked).toBeDefined()
    expect(Math.abs(checked!.offsetMs)).toBeLessThan(1)
  })

  it('ends a delayed video stream at its own end, not the container', async () => {
    // Video starts 1.52 s in and lasts 8 s; the audio runs to 10 s
    const source = make('delayed.mp4', ['-itsoffset', '1.52', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=8', '-f', 'lavfi', '-i', 'sine=duration=10',
      '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'])
    const stream = (await probeScrubStream(source))!
    expect(stream.endMs).toBeGreaterThan(9400)
    expect(stream.endMs).toBeLessThan(9600)
  })

  it('reads rotation and SAR into the display size', async () => {
    const upright = make('upright.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'])
    const rotated = make('rotated.mp4', ['-display_rotation', '90', '-i', upright, '-c', 'copy'])
    expect(await probeScrubStream(rotated)).toMatchObject({ width: 320, height: 180, displayWidth: 180, displayHeight: 320 })
    const anamorphic = make('sar.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=360x240:rate=30:duration=1', '-vf', 'setsar=4/3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'])
    expect(await probeScrubStream(anamorphic)).toMatchObject({ width: 360, height: 240, displayWidth: 480, displayHeight: 240 })
  })

  it('keeps a truncated output from passing at the byte guard', async () => {
    const source = make('guard.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=4', '-c:v', 'libx264', '-g', '120', '-pix_fmt', 'yuv420p'])
    const stream = (await probeScrubStream(source))!
    const encoder = await detectVideoEncoder({ intra: true, output: { width: 640, height: 360, fps: 30 } })
    const out = join(dir, 'guard-out.mp4')
    execFileSync('ffmpeg', scrubEncodeArgs({ path: source, stream, rangeStartMs: 0, rangeEndMs: 4000 }, { path: out, width: 640, height: 360, maxBytes: 60_000 }, encoder))
    const original = await probeScrubPackets(source, stream, 0, 6)
    expect(checkScrubProxy(await probeScrubPackets(out, { index: 0 }, 0, 100), original, 0, 4000)).toBeUndefined()
  })

  it('runs the HDR LUT path', async () => {
    const source = make('hlg.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=1', '-vf', 'setparams=color_trc=arib-std-b67:color_primaries=bt2020:colorspace=bt2020nc,format=yuv420p10le', '-c:v', 'libx265', '-x265-params', 'log-level=none'])
    const stream = (await probeScrubStream(source))!
    expect(stream.transfer).toBe('arib-std-b67')
    writeFileSync(join(dir, scrubLutName('arib-std-b67')), scrubLut('arib-std-b67'))
    const encoder = await detectVideoEncoder({ intra: true, output: { width: 320, height: 180, fps: 30 } })
    execFileSync('ffmpeg', scrubEncodeArgs({ path: source, stream, rangeStartMs: 0, rangeEndMs: 1000 }, { path: 'hlg-out.mp4', width: 320, height: 180, maxBytes: 50e6 }, encoder), { cwd: dir })
    expect(await probeScrubStream(join(dir, 'hlg-out.mp4'))).toMatchObject({ transfer: 'bt709', pixFmt: 'yuv420p' })
  })
})
