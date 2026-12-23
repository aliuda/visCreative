import { spawn as nodeSpawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VisError } from '@vis/domain'
import { SHOT_REFERENCE, ShotAnalysis, shotFlags } from '@vis/protocol'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { shotAnalysisVector } from './shot-vectors'
import { analyzeShots, extractShotKeyframes } from './shots'
import type { ToolSpawner } from './tool-spawner'

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = nodeSpawn('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.once('error', reject)
    child.once('close', code => {
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr}`))
    })
  })
}

describe('analyzeShots and extractShotKeyframes', () => {
  let workDir: string
  let vectorClip: string
  let panClip: string
  let jitterClip: string

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'vis-shots-test-'))
    vectorClip = join(workDir, 'vector.mp4')
    panClip = join(workDir, 'pan.mp4')
    jitterClip = join(workDir, 'jitter.mp4')

    // 2 s sharp testsrc, 2 s lightly softened smptehdbars, 1 s black, 2 s blurred testsrc
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=2',
      '-f', 'lavfi', '-i', 'smptehdbars=size=640x360:rate=25:duration=2,gblur=sigma=0.8',
      '-f', 'lavfi', '-i', 'color=c=black:size=640x360:rate=25:duration=1',
      '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=2,gblur=sigma=4.5',
      '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]',
      '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25',
      vectorClip,
    ])

    // Smooth horizontal pan over a rich textured source
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=960x540:rate=25:duration=3',
      '-vf', 'crop=640:360:x=t*80:y=90',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25',
      panClip,
    ])

    // Jittered crop simulating handheld camera shake
    await runFfmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=960x540:rate=25:duration=3',
      '-vf', "crop=640:360:x='160+45*sin(2*PI*5*t)':y='90+25*cos(2*PI*6*t)'",
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25',
      jitterClip,
    ])
  }, 60_000)

  afterAll(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true })
  })

  it('matches shotAnalysisVector end to end', async () => {
    const result = await analyzeShots(vectorClip, {
      durationMs: shotAnalysisVector.durationMs,
      signal: new AbortController().signal,
      timeoutMs: 30_000,
    })

    expect(() => ShotAnalysis.parse(result)).not.toThrow()
    expect(result.durationMs).toBe(shotAnalysisVector.durationMs)
    expect(result.truncated).toBe(shotAnalysisVector.truncated)
    expect(result.unavailable).toEqual([])
    expect(result.shots).toHaveLength(shotAnalysisVector.shots.length)

    for (let i = 0; i < shotAnalysisVector.shots.length; i++) {
      const actual = result.shots[i]!
      const expected = shotAnalysisVector.shots[i]!
      expect(actual.startMs).toBe(expected.startMs)
      expect(actual.endMs).toBe(expected.endMs)
      expect(actual.blackMs).toBe(expected.blackMs)
      if (expected.blur === null) {
        expect(actual.blur).toBeNull()
      } else {
        expect(actual.blur).not.toBeNull()
        expect(Math.abs(actual.blur! - expected.blur)).toBeLessThanOrEqual(1)
      }
    }
  }, 30_000)

  it('does not flag a smooth pan as shaky', async () => {
    const result = await analyzeShots(panClip, {
      durationMs: 3000,
      signal: new AbortController().signal,
      timeoutMs: 30_000,
    })

    expect(result.unavailable).toEqual([])
    expect(result.shots).toHaveLength(1)
    const shot = result.shots[0]!
    expect(shot.shakePercent).not.toBeNull()
    expect(shot.shakePercent!).toBeLessThan(SHOT_REFERENCE.shakePercent)
    expect(shotFlags(shot)).not.toContain('shaky')
  }, 30_000)

  it('flags a jittered crop as shaky', async () => {
    const result = await analyzeShots(jitterClip, {
      durationMs: 3000,
      signal: new AbortController().signal,
      timeoutMs: 30_000,
    })

    expect(result.unavailable).toEqual([])
    expect(result.shots.length).toBeGreaterThanOrEqual(1)
    const maxShake = Math.max(...result.shots.map(shot => shot.shakePercent ?? 0))
    expect(maxShake).toBeGreaterThanOrEqual(SHOT_REFERENCE.shakePercent)
    expect(result.shots.some(shot => shotFlags(shot).includes('shaky'))).toBe(true)
  }, 30_000)

  it('falls back to individual filters and reports missing metrics as unavailable', async () => {
    const missingBlurSpawn: ToolSpawner = (tool, args) => {
      if (args.some(arg => arg.includes('blurdetect'))) {
        return nodeSpawn(process.execPath, ['-e', 'process.stderr.write("No such filter: blurdetect\\n"); process.exit(1)'], {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      }
      return nodeSpawn(tool, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    }

    const result = await analyzeShots(vectorClip, {
      durationMs: shotAnalysisVector.durationMs,
      signal: new AbortController().signal,
      timeoutMs: 30_000,
      spawn: missingBlurSpawn,
    })

    expect(result.unavailable).toEqual(['blur'])
    expect(result.shots).toHaveLength(shotAnalysisVector.shots.length)
    for (const shot of result.shots) {
      expect(shot.blur).toBeNull()
      expect(shot.blackMs).not.toBeNull()
      expect(shot.shakePercent).not.toBeNull()
    }
    expect(result.shots[2]!.blackMs).toBe(1000)
  }, 30_000)

  it('rejects with media.inspect_failed when no pass can decode', async () => {
    const failingSpawn: ToolSpawner = () =>
      nodeSpawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: ['ignore', 'pipe', 'pipe'] })

    await expect(
      analyzeShots(vectorClip, {
        durationMs: 3000,
        signal: new AbortController().signal,
        timeoutMs: 10_000,
        spawn: failingSpawn,
      }),
    ).rejects.toMatchObject({ details: { reason: 'media.inspect_failed' } })
  })

  it('rejects with the signal reason when aborted before or during analysis', async () => {
    const preAborted = new AbortController()
    const reason = VisError.of('unavailable', 'media.interrupted', {}, 'cancelled by test')
    preAborted.abort(reason)

    await expect(
      analyzeShots(vectorClip, {
        durationMs: 3000,
        signal: preAborted.signal,
        timeoutMs: 10_000,
      }),
    ).rejects.toBe(reason)

    const liveController = new AbortController()
    const hangingSpawn: ToolSpawner = () =>
      nodeSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 'pipe', 'pipe'] })

    setTimeout(() => liveController.abort(), 60)
    await expect(
      analyzeShots(vectorClip, {
        durationMs: 3000,
        signal: liveController.signal,
        timeoutMs: 10_000,
        spawn: hangingSpawn,
      }),
    ).rejects.toMatchObject({ details: { reason: 'media.interrupted' } })
  })

  it('rejects with media.timeout when the deadline expires', async () => {
    const hangingSpawn: ToolSpawner = () =>
      nodeSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 'pipe', 'pipe'] })

    const err = await analyzeShots(vectorClip, {
      durationMs: 3000,
      signal: new AbortController().signal,
      timeoutMs: 80,
      spawn: hangingSpawn,
    }).catch(error => error)

    expect(err).toBeInstanceOf(VisError)
    expect((err as VisError).details?.reason).toBe('media.timeout')
  })

  it('extracts ordered JPEG keyframes with maxSize and handles empty input', async () => {
    const outDir = await mkdtemp(join(workDir, 'keyframes-'))
    expect(
      await extractShotKeyframes(vectorClip, [], {
        dir: outDir,
        maxSize: 320,
        signal: new AbortController().signal,
        timeoutMs: 10_000,
      }),
    ).toEqual([])

    const names = await extractShotKeyframes(vectorClip, [1000, 3000, 6000], {
      dir: outDir,
      maxSize: 320,
      signal: new AbortController().signal,
      timeoutMs: 20_000,
    })

    expect(names).toHaveLength(3)
    for (const name of names) {
      expect(name.endsWith('.jpg')).toBe(true)
      const bytes = await readFile(join(outDir, name))
      expect(bytes.length).toBeGreaterThan(100)
      expect(bytes[0]).toBe(0xff)
      expect(bytes[1]).toBe(0xd8)
    }
  }, 30_000)
})
