import { expect, it, vi } from 'vitest'
import { createFfmpegMedia } from './media'

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>()
  const output = async (tool: string, _args: string[]) => ({ stdout: tool === 'ffprobe'
    ? JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264', width: 64, height: 64 }], format: { duration: '1', format_name: 'mov,mp4' } })
    : ' V..... libx264' })
  const { EventEmitter } = await import('node:events')
  const { PassThrough } = await import('node:stream')
  const spawn = (command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    Promise.resolve().then(() => output(command, args)).then(({ stdout = '' }: { stdout?: string } = {}) => {
      child.stdout.end(stdout)
      child.stderr.end()
      setImmediate(() => child.emit('close', 0))
    }, (error: unknown) => child.emit('error', error))
    return child
  }
  return { ...original, spawn }
})

it('fails with a localized reason when ProRes 4444 cannot be encoded', async () => {
  await expect(createFfmpegMedia().process('/source.mp4', 'video.exportMov', {})).rejects.toMatchObject({
    code: 'unavailable', details: { reason: 'media.prores_encoder_missing' },
    message: 'This ffmpeg lacks prores_ks; MOV ProRes 4444 export is unavailable',
  })
})
