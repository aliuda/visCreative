import { maxAudioDriftMs, type ClipDrift, type InterchangeCut, type InterchangeIR, type ReportItem, type ReportSeverity, type SequenceRate } from './ir'
import { reportMessages, type ReportLocale } from './messages'

// RFC 0058 1.4: translation-report.json is the source of truth; translation-report.md renders it for the author.

export type TranslationReport = {
  formatVersion: 1
  format: 'otio' | 'fcpxml'
  timeline: { nodeId: string; revision: number; name: string }
  rate: { num: number; den: number; dropFrame: boolean; origin: SequenceRate['origin'] }
  durationFrames: number
  durationMs: number
  bundle: { copyMedia: boolean; referenceRender: boolean }
  items: ReportItem[]
  clips: ClipDrift[]
  cuts: InterchangeCut[]
}

export type ReportContext = { format: 'otio' | 'fcpxml'; nodeId: string; revision: number; copyMedia: boolean; referenceRender: boolean }

export function buildReport(ir: InterchangeIR, ctx: ReportContext): TranslationReport {
  return {
    formatVersion: 1, format: ctx.format,
    timeline: { nodeId: ctx.nodeId, revision: ctx.revision, name: ir.name },
    rate: { num: ir.rate.num, den: ir.rate.den, dropFrame: ir.rate.dropFrame, origin: ir.rate.origin },
    durationFrames: ir.durationFrames, durationMs: ir.durationMs,
    bundle: { copyMedia: ctx.copyMedia, referenceRender: ctx.referenceRender },
    items: ir.items, clips: ir.clips, cuts: ir.cuts,
  }
}

/** The counts the export result shows (InterchangeOutput.summary) */
export function reportSummary(ir: InterchangeIR) {
  const count = (severity: ReportSeverity) => ir.items.filter(item => item.severity === severity).length
  const docClips = new Set(ir.tracks.filter(track => track.role === 'main' || track.role === 'overlay' || track.role === 'audio')
    .flatMap(track => track.items.flatMap(item => item.kind === 'clip' ? [item.clipId] : [])))
  return {
    rate: { num: ir.rate.num, den: ir.rate.den },
    durationFrames: ir.durationFrames,
    clips: docClips.size,
    transitions: ir.tracks.find(track => track.role === 'main')?.items.filter(item => item.kind === 'transition').length ?? 0,
    lost: count('lost'), approximated: count('approximated'), warnings: count('warning'),
    maxAudioDriftMs: maxAudioDriftMs(ir),
  }
}

const ORDER: ReportSeverity[] = ['lost', 'approximated', 'warning', 'info']

/** 30 fps for a whole rate; 23.976 fps (24000/1001) for a fractional one, as the export dialog rounds it */
function rateText(rate: { num: number; den: number }, m: (typeof reportMessages)[ReportLocale]) {
  const value = rate.num / rate.den
  return Number.isInteger(value) ? m.fps(String(value), '') : m.fps(String(Math.round(value * 1000) / 1000), `${rate.num}/${rate.den}`)
}

export type ReportIssue = { severity: Exclude<ReportSeverity, 'info'>; code: string; label: string; count: number }

/**
 * The export result's short list (InterchangeOutput.issues): items grouped by code, most severe first, labelled as in
 * translation-report.md. Notes are left to the report; at most `max` groups.
 */
export function reportIssues(items: readonly ReportItem[], locale: ReportLocale, max = 8): ReportIssue[] {
  const m = reportMessages[locale]
  const issues: ReportIssue[] = []
  for (const severity of ORDER) {
    if (severity === 'info') continue
    const group = items.filter(item => item.severity === severity)
    for (const code of [...new Set(group.map(item => item.code))]) {
      issues.push({ severity, code, label: m.codes[code], count: group.filter(item => item.code === code).length })
    }
  }
  return issues.slice(0, max)
}
// Markdown table cells: a pipe would split the cell and a line break would end the row
const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')

/** Localized markdown: summary counts, what did not carry over (by clip and track names, never paths), the cut list */
export function writeReportMarkdown(report: TranslationReport, ir: InterchangeIR, locale: ReportLocale): string {
  const m = reportMessages[locale]
  const trackNames = new Map(ir.tracks.map(track => [track.id, track.name] as const))
  for (const track of ir.tracks) if (track.docTrackId && !trackNames.has(track.docTrackId)) trackNames.set(track.docTrackId, track.name)
  const clipNames = new Map(ir.tracks.flatMap(track => track.items.flatMap(item => item.kind === 'clip' ? [[item.clipId, item.name] as const] : item.kind === 'title' ? [[item.textClipId, [...item.text].slice(0, 40).join('')] as const] : [])))
  const lines = [`# ${m.title(cell(report.timeline.name))}`, '', m.intro, '', `## ${m.summary}`, '',
    `- ${m.rate}${m.colon}${rateText(report.rate, m)}${report.rate.dropFrame ? ' DF' : ''}`,
    `- ${m.duration}${m.colon}${m.frames(report.durationFrames)}`,
    ...ORDER.map(severity => `- ${m.severity[severity]}${m.colon}${report.items.filter(item => item.severity === severity).length}`), '',
    `## ${m.notCarried}`, '']
  if (!report.items.length) lines.push(m.nothingLost, '')
  for (const severity of ORDER) {
    const items = report.items.filter(item => item.severity === severity)
    if (!items.length) continue
    lines.push(`### ${m.severity[severity]}`, '', `| ${m.item} | ${m.count} | ${m.where} |`, '|---|---|---|')
    for (const code of [...new Set(items.map(item => item.code))]) {
      const group = items.filter(item => item.code === code)
      const where = [...new Set(group.map(item => {
        const clip = item.clipId ?? item.textClipId
        const name = clip ? clipNames.get(clip) : undefined
        const track = item.trackId ? trackNames.get(item.trackId) ?? trackNames.get(item.trackId.replace(/:audio$/, '')) : undefined
        return [track, name].filter(Boolean).join(' / ')
      }).filter(Boolean))].slice(0, 12).join(', ')
      lines.push(`| ${cell(m.codes[code])} | ${group.length} | ${cell(where)} |`)
    }
    lines.push('')
  }
  lines.push(`## ${m.cutList}`, '')
  if (!report.cuts.length) lines.push(m.noCuts)
  else {
    lines.push(`| ${m.cutIndex} | ${m.cutFrame} | ${m.cutTimecode} | ${m.cutKind} |`, '|---|---|---|---|')
    for (const cut of report.cuts) lines.push(`| ${cut.index} | ${cut.frame} | ${cut.timecode} | ${m.kind[cut.kind]} |`)
  }
  return `${lines.join('\n')}\n`
}
