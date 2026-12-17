import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { detectVideoEncoder, SOFTWARE_FIRST_H264_ENCODERS } from '@vis/assets'
import { BakuFrameParams, BakuSequenceParams } from '@vis/protocol'
import type { z } from 'zod'
import { ProviderError, type DownloadedOutput, type ProviderAdapter, type ProviderTaskState } from '../types'
import { sceneScript } from './scene'
import { bakuPath, probeBaku, serialize, unavailable, withSession, type Command } from './session'

export { probeBaku }
type Params = z.infer<typeof BakuSequenceParams>
type Task = { state: ProviderTaskState; controller: AbortController; running?: Promise<void> }
type Options = { workDir: string; ffmpegPath?: string; timeoutMs?: number }

async function encode(run: Command, ffmpeg: string, params: Params, root: string, signal: AbortSignal) {
  const { transparent, fps } = params
  const out = join(root, transparent ? 'result.webm' : 'result.mp4')
  const args = ['-v', 'error', '-nostdin', '-framerate', String(fps), '-start_number', '1', '-i', join(root, '%04d.png')]
  if (transparent) {
    const listing = await run(ffmpeg, ['-hide_banner', '-encoders'], signal)
    if (!/\blibvpx-vp9\b/.test(listing)) throw new ProviderError('rejected', 'Transparent rendering requires libvpx-vp9', 'generation.render_alpha_encoder_missing')
    args.push('-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '18', '-b:v', '0', '-auto-alt-ref', '0')
  } else {
    const encoder = await detectVideoEncoder({
      ffmpegPath: ffmpeg, priority: SOFTWARE_FIRST_H264_ENCODERS, output: params,
      exec: async (file, args, { timeoutMs }) => ({ stdout: await run(file, args, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])) }),
    })
    args.push('-c:v', encoder.name, ...encoder.args, '-movflags', '+faststart')
  }
  await run(ffmpeg, [...args, out], signal)
  return out
}

export function createBakuProvider(options: Options): ProviderAdapter {
  const tasks = new Map<string, Task>()
  const directory = (key: string) => join(options.workDir, createHash('sha256').update(key).digest('hex'))
  const result = (key: string) => join(directory(key), 'result')
  const success = (key: string): ProviderTaskState => ({ state: 'succeeded', outputs: [{ outputIndex: 0, ref: key }] })

  async function render(key: string, task: Task, binary: string, script: string, params: Params, video: boolean) {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 30 * 60_000)
    const signal = AbortSignal.any([task.controller.signal, timeout])
    const { device, frames, fps, width, height, samples, transparent } = params
    const dir = directory(key)
    try {
      await withSession(binary, device, signal, async ({ root, call, run }) => {
        const path = join(root, 'scene.js')
        await writeFile(path, script)
        await call('script.run', { root, path })
        let png = ''
        for (let frame = 1; frame <= frames; frame++) {
          png = join(root, String(frame).padStart(4, '0') + '.png')
          await call('render.frame', {
            path: png, frame, engine: 'CYCLES', device: device === 'cpu' ? 'CPU' : 'GPU',
            width, height, samples, film_transparent: transparent, file_format: 'PNG', attach: 'none',
          })
          task.state = { state: 'running', progress: frame / (frames + 1) }
        }
        const file = video ? await encode(run, options.ffmpegPath ?? 'ffmpeg', params, root, signal) : png
        const meta: Omit<DownloadedOutput, 'data'> = {
          mime: !video ? 'image/png' : transparent ? 'video/webm' : 'video/mp4', width, height, hasAlpha: transparent,
          ...(video ? { fps, durationMs: Math.round(frames * 1000 / fps) } : {}),
        }
        signal.throwIfAborted()
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(join(dir, 'meta.json'), JSON.stringify(meta))
        await copyFile(file, join(dir, 'partial'))
      })
      signal.throwIfAborted()
      await rename(join(dir, 'partial'), result(key))
      signal.throwIfAborted()
      task.state = success(key)
    } catch (error) {
      const failure = timeout.aborted ? new ProviderError('rejected', 'Baku render timed out', 'generation.baku_timeout')
        : error instanceof ProviderError ? error : new ProviderError('rejected', 'Baku render failed. Check the scene and FFmpeg, then try CPU.', 'generation.baku_failed')
      const code = failure.reason ?? 'generation.baku_failed'
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      task.state = task.controller.signal.aborted ? { state: 'cancelled' }
        : { state: 'failed', error: { code, message: failure.message, data: { reason: code } } }
    }
  }

  async function cancel(key: string) {
    const task = tasks.get(key)
    if (!task || task.state.state === 'succeeded' || task.state.state === 'failed') return { cancelled: false }
    task.controller.abort()
    if (task.running) await task.running
    else task.state = { state: 'cancelled' }
    return { cancelled: true }
  }

  return {
    id: 'baku', type: 'baku', kinds: ['image', 'video'], models: ['frame', 'sequence'],
    defaultModels: { image: 'frame', video: 'sequence' },
    installed: () => !!bakuPath(),
    testConnection: probeBaku,
    paramsSchema: BakuFrameParams, paramsSchemas: { video: BakuSequenceParams },
    referenceImageLimitFor: () => 0,
    async submit(req, { idempotencyKey: key, signal }) {
      signal?.throwIfAborted()
      if (tasks.has(key) || existsSync(result(key))) return { externalTaskId: key }
      const binary = bakuPath()
      if (!binary) throw unavailable()
      const video = req.kind === 'video'
      if (req.operation !== 'generate' || !(video ? req.model === 'sequence' : req.kind === 'image' && req.model === 'frame')) {
        throw new ProviderError('rejected', 'Unsupported Baku model or kind')
      }
      const parsed = (video ? BakuSequenceParams : BakuFrameParams).safeParse(req.params)
      if (!parsed.success) throw new ProviderError('rejected', 'Invalid Baku parameters')
      const params = { frames: 1, fps: 24, ...parsed.data }
      const script = sceneScript(req, params.transparent, params.frames, params.fps)
      const task: Task = { state: { state: 'pending' }, controller: new AbortController() }
      tasks.set(key, task)
      const abort = () => { void cancel(key) }
      signal?.addEventListener('abort', abort, { once: true })
      void serialize(async () => {
        try {
          if (task.controller.signal.aborted) return
          task.state = { state: 'running', progress: 0 }
          task.running = render(key, task, binary, script, params, video)
          await task.running
        } finally { signal?.removeEventListener('abort', abort) }
      })
      return { externalTaskId: key }
    },
    async getTask(key) {
      const task = tasks.get(key)
      if (task) return task.state
      if (existsSync(result(key))) return success(key)
      throw new ProviderError('not_found', 'Baku job does not exist')
    },
    async findTaskByIdempotencyKey(key) {
      return tasks.has(key) || existsSync(result(key)) ? { externalTaskId: key } : null
    },
    cancel,
    async shutdown() { await Promise.all([...tasks.keys()].map(cancel)) },
    async download({ ref, outputIndex }, opts) {
      opts?.signal?.throwIfAborted()
      if (outputIndex !== 0 || !existsSync(result(ref))) throw new ProviderError('not_found', 'Baku output does not exist')
      const meta = JSON.parse(await readFile(join(directory(ref), 'meta.json'), 'utf8'))
      return { ...meta, data: await readFile(result(ref), opts?.signal ? { signal: opts.signal } : {}) }
    },
    async cleanup({ idempotencyKey: key, status }) {
      if (status === 'unknown') return
      if (status === 'cancelled') await cancel(key)
      tasks.delete(key)
      await rm(directory(key), { recursive: true, force: true })
    },
  }
}
