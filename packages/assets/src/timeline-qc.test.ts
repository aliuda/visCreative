import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { measureExportedFile } from './timeline-qc'
import type { ToolSpawner } from './tool-spawner'

let ffmpeg = true
try { execFileSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }) } catch { ffmpeg = false }
const never = () => new AbortController().signal
/** Runs the real FFmpeg after failing every command that `refuse` picks, as a build without that filter does */
const refusing = (refuse: (args: string) => boolean, seen: string[] = []): ToolSpawner => (_tool, args) => {
  const command = args.join(' ')
  seen.push(command)
  return spawn(refuse(command) ? process.execPath : 'ffmpeg', refuse(command) ? ['-e', 'process.exit(8)'] : args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
}

describe.skipIf(!ffmpeg)('measuring an exported file (RFC 0058 2.3)', () => {
  let dir: string
  let mixed: string
  let mute: string
  let silent: string
  let short: string
  const make = (name: string, args: string[]) => {
    const path = join(dir, name)
    execFileSync('ffmpeg', ['-v', 'error', ...args, '-y', path], { windowsHide: true })
    return path
  }
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vis-qc-'))
    mixed = make('mixed.mp4', ['-f', 'lavfi', '-i', 'color=black:s=320x180:r=30:d=1', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=4', '-f', 'lavfi', '-i', 'color=red:s=320x180:r=30:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=7', '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,format=yuv420p[v]', '-map', '[v]', '-map', '3:a', '-c:v', 'libx264', '-c:a', 'pcm_s16le', '-f', 'mov'])
    mute = make('mute.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'])
    silent = make('silent.wav', ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '2'])
    short = make('short.wav', ['-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=1'])
  }, 30_000)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const checkMixed = (result: Awaited<ReturnType<typeof measureExportedFile>>) => {
    expect(result.black).toEqual([{ startMs: 0, endMs: 1000 }])
    expect(result.frozen).toEqual([{ startMs: 0, endMs: 1000 }, { startMs: 5000, endMs: 7000 }])
    expect(result.audio!.integratedLufs).toBeCloseTo(-21.1, 0)
    expect(result.audio!.loudnessRangeLu).toBe(0)
    expect(result.audio!.maxShortTermLufs).toBeCloseTo(-21, 0)
  }

  it('Q1: finds black, frozen and loudness values in one pass', async () => {
    const seen: string[] = []
    const result = await measureExportedFile(mixed, { kind: 'video', durationMs: 7000, signal: never(), timeoutMs: 30_000, spawn: refusing(() => false, seen) })
    checkMixed(result)
    // The tone's own peak, 1/8 of full scale; the soundtrack is PCM here because an AAC encoder adds overshoot
    expect(result.audio!.truePeakDbtp).toBeCloseTo(-18.1, 1)
    expect(result.unavailable).toEqual([])
    expect(seen).toHaveLength(1)
  })

  it('Q2/Q3: silence and a short tone are measured, not unavailable', async () => {
    expect(await measureExportedFile(silent, { kind: 'audio', durationMs: 2000, signal: never(), timeoutMs: 30_000 })).toEqual({
      audio: { integratedLufs: null, loudnessRangeLu: null, maxShortTermLufs: null, truePeakDbtp: null }, black: null, frozen: null, unavailable: [] })
    const tone = await measureExportedFile(short, { kind: 'audio', durationMs: 1000, signal: never(), timeoutMs: 30_000 })
    expect(tone.audio).toMatchObject({ integratedLufs: expect.any(Number), maxShortTermLufs: null })
    expect(tone.unavailable).toEqual([])
  })

  it('treats a file without sound as having none, and still reads its picture', async () => {
    const result = await measureExportedFile(mute, { kind: 'video', durationMs: 1000, signal: never(), timeoutMs: 30_000 })
    expect(result).toEqual({ audio: null, black: [], frozen: [], unavailable: [] })
  })

  it('names only what this FFmpeg cannot measure', async () => {
    const run = (refuse: (args: string) => boolean) => measureExportedFile(mixed, { kind: 'video', durationMs: 7000, signal: never(), timeoutMs: 30_000, spawn: refusing(refuse) })
    const noPeak = await run(args => args.includes('peak=true'))
    checkMixed(noPeak)
    expect(noPeak).toMatchObject({ audio: { truePeakDbtp: null }, unavailable: ['truePeak'] })
    expect(await run(args => args.includes('freezedetect'))).toMatchObject({ audio: { loudnessRangeLu: 0 }, black: [{ startMs: 0, endMs: 1000 }], frozen: null, unavailable: ['frozen'] })
    expect(await run(() => true)).toEqual({ audio: null, black: null, frozen: null, unavailable: ['audio', 'black', 'frozen'] })
  })

  it('stops at its deadline with everything unavailable, and rejects only on the caller\'s abort', async () => {
    const hanging: ToolSpawner = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    expect(await measureExportedFile(mixed, { kind: 'video', durationMs: 7000, signal: never(), timeoutMs: 200, spawn: hanging })).toMatchObject({ audio: null, unavailable: ['audio', 'black', 'frozen'] })
    const controller = new AbortController()
    const pending = measureExportedFile(mixed, { kind: 'video', durationMs: 7000, signal: controller.signal, timeoutMs: 30_000, spawn: hanging })
    setTimeout(() => controller.abort(new Error('cancelled')), 50)
    await expect(pending).rejects.toThrow()
  })
})
