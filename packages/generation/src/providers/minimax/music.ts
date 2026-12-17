import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MediaTools } from '@vis/assets'
import { z } from 'zod'
import { boundedBody } from '../download'
import { containsKey, outputUrl } from '../http'
import { prepareRequest } from '../prepare-request'
import { ProviderError, type DownloadedOutput, type ProviderRequest } from '../types'
import { musicParams } from './models'

export const audioMimes = ['audio/mpeg', 'audio/wav']

export function musicBody(request: ProviderRequest) {
  const { prompt, model, params } = prepareRequest(request)
  const parsed = musicParams.safeParse(params)
  if (!parsed.success || !prompt.trim() || Array.from(prompt).length > 2000 || request.frames || request.inputs.some(input => input.type !== 'text')) {
    throw new ProviderError('rejected', 'Invalid MiniMax music request', 'generation.provider_input_unsupported')
  }
  const { instrumental, lyrics, format } = parsed.data
  return {
    model, prompt, stream: false, output_format: 'hex', audio_setting: { format },
    is_instrumental: instrumental,
    ...(lyrics?.trim() ? { lyrics } : instrumental ? {} : { lyrics_optimizer: true }),
  }
}

const completed = z.object({ data: z.object({ status: z.literal(2), audio: z.string().min(1) }) })

// A probe can report duration even when the last MPEG frame was cut short. Walk Layer III
// boundaries, allowing a leading ID3v2 tag and a trailing ID3v1 tag.
function completeMp3(bytes: Buffer) {
  let offset = 0
  if (bytes.toString('latin1', 0, 3) === 'ID3') {
    if (bytes.length < 10 || bytes.subarray(6, 10).some(byte => byte > 127)) return false
    offset = 10 + bytes.subarray(6, 10).reduce((size, byte) => size * 128 + byte, 0)
    if (bytes[3] === 4 && (bytes[5]! & 16)) offset += 10
  }
  const rates = [44100, 48000, 32000]
  const mpeg1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
  const mpeg2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
  let frames = 0
  while (offset + 4 <= bytes.length) {
    if (bytes.length - offset === 128 && bytes.toString('latin1', offset, offset + 3) === 'TAG') return frames > 0
    const header = bytes.readUInt32BE(offset)
    const version = (header >>> 19) & 3
    if (header >>> 21 !== 0x7ff || version === 1 || ((header >>> 17) & 3) !== 1) return false
    const rate = rates[(header >>> 10) & 3]
    const bitrate = (version === 3 ? mpeg1 : mpeg2)[(header >>> 12) & 15]
    if (!rate || !bitrate) return false
    const sampleRate = rate / (version === 3 ? 1 : version === 2 ? 2 : 4)
    offset += Math.floor((version === 3 ? 144000 : 72000) * bitrate / sampleRate) + ((header >>> 9) & 1)
    frames++
  }
  return frames > 0 && offset === bytes.length
}

function audioMime(bytes: Buffer) {
  if (bytes.length > 44 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE' && bytes.readUInt32LE(4) === bytes.length - 8) return 'audio/wav'
  if (completeMp3(bytes)) return 'audio/mpeg'
}

export async function musicOutput(result: unknown, opts: {
  secret: string
  fetcher: typeof fetch
  signal: AbortSignal
  maxBytes: number
  root: string
  media: MediaTools
}): Promise<DownloadedOutput | undefined> {
  const { secret, fetcher, signal, maxBytes, root, media } = opts
  signal.throwIfAborted()
  const parsed = completed.safeParse(result)
  if (!parsed.success) return
  const { audio } = parsed.data.data
  let bytes: Buffer
  let declared: string | undefined
  if (/^https:\/\//i.test(audio)) {
    if (audio.length > 8192 || containsKey(audio, secret) || /authorization|bearer/i.test(audio)) return
    const url = new URL(outputUrl(audio, 'Invalid MiniMax music URL'))
    // Only vendor-controlled hosts. Never forward the API header or follow redirects.
    if (url.port || !/\.minimax\.(io|cn)$/.test(url.hostname)) return
    const response = await fetcher(url.href, { redirect: 'error', signal })
    declared = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (declared === 'audio/x-wav') declared = 'audio/wav'
    if (!response.ok || !declared || !audioMimes.includes(declared)) {
      await response.body?.cancel()
      return
    }
    bytes = Buffer.from((await boundedBody(response, maxBytes)).buffer)
  } else {
    if (audio.length > maxBytes * 2 || audio.length % 2 || /[^a-f0-9]/i.test(audio)) return
    bytes = Buffer.from(audio, 'hex')
  }
  signal.throwIfAborted()
  const mime = audioMime(bytes)
  if (!mime || (declared && declared !== mime) || bytes.includes(secret) || bytes.includes(encodeURIComponent(secret))) return
  await mkdir(root, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(root, 'probe-'))
  try {
    const path = join(dir, mime === 'audio/mpeg' ? 'song.mp3' : 'song.wav')
    await writeFile(path, bytes, { mode: 0o600, signal })
    const info = await media.probe(path, mime, signal)
    signal.throwIfAborted()
    if (info.kind !== 'audio' || info.mime !== mime || !info.durationMs || !Number.isSafeInteger(info.durationMs) || info.durationMs < 0) return
    return { data: bytes, mime, durationMs: info.durationMs }
  } finally { await rm(dir, { recursive: true, force: true }) }
}
