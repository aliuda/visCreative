// Issue #44: SRT / WebVTT writing, shared by the editor's subtitle download and the interchange bundle (RFC 0058
// 1.4), which runs in studiod and cannot import a UI package. Pure: no DOM, no Node.

export type SubtitleFormat = 'srt' | 'vtt'
export type SubtitleCue = { startMs: number; endMs: number; text: string }

export function formatTimestamp(ms: number, format: SubtitleFormat): string {
  const total = Math.max(0, Math.round(ms))
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  const h = Math.floor(total / 3_600_000), m = Math.floor(total / 60_000) % 60, s = Math.floor(total / 1000) % 60
  return `${pad(h)}:${pad(m)}:${pad(s)}${format === 'srt' ? ',' : '.'}${pad(total % 1000, 3)}`
}

const escapeVtt = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * SRT or WebVTT text of cues, sorted by start. A blank line would end a cue early in both formats, so empty lines
 * inside a caption are left out. WebVTT escapes &, < and >, which also keeps a literal "-->" out of the payload.
 */
export function serializeSubtitles(cues: readonly SubtitleCue[], format: SubtitleFormat): string {
  const sorted = [...cues].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  const body = sorted.map((cue, index) => {
    const lines = cue.text.split('\n').filter(line => line.trim()).map(line => format === 'vtt' ? escapeVtt(line) : line)
    const timing = `${formatTimestamp(cue.startMs, format)} --> ${formatTimestamp(cue.endMs, format)}`
    return `${format === 'srt' ? `${index + 1}\n` : ''}${timing}\n${lines.join('\n')}\n\n`
  }).join('')
  return format === 'vtt' ? `WEBVTT\n\n${body}` : body
}
