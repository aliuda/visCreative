import { createReadStream, createWriteStream, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { copyFile, stat } from 'node:fs/promises'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { buildInterchange, buildReport, fcpxmlReport, fileUrl, probeTimelineSource, relativeMediaUrl, renderTimeline, reportIssues, reportSummary, writeFcpxml, writeOtio, writeReportMarkdown, type InterchangeSource, type MediaRunOptions, type ProbedStreams, type AssetStore, type RenderedTimeline } from '@vis/assets'
import { VisError } from '@vis/domain'
import { InterchangeFormat, TimelineDoc, type InterchangeOutput } from '@vis/protocol'
import { and, eq, inArray, spaceSchema as s, type SpaceTx } from '@vis/storage'
import { exportTimeline, resolveTimelineInputs, type TimelineExportTools } from './render'
import { bundleNames, INCOMPLETE_MARKER, isInside, PARTIAL_DOCUMENT, stagingName, type BundlePlan } from './interchange-target'

// RFC 0058 1.4: run an editable timeline export. Everything is written inside a hidden staging folder, a direct child
// of the canonical target; finalize claims the bundle folder with mkdir (never a rename over an existing one), marks it
// incomplete, moves the staged entries in and removes the marker last. Any failure removes the staging folder and a
// bundle folder that still carries the marker, so no partial bundle survives a failure, a cancel or a crash.

export type InterchangeTools = TimelineExportTools & {
  /** Tests count or replace source probes; defaults to probeTimelineSource */
  probe?: typeof probeTimelineSource
}

/** Server-owned keys stored beside the request params in the task's params JSON */
export type InterchangeTaskKeys = {
  format: InterchangeFormat
  copyMedia: boolean
  referenceRender: boolean
  locale: 'zh' | 'en'
  name: string
  canonicalTargetDir: string
  stagingDir: string
  plan: BundlePlan
  finalDir?: string
  output?: InterchangeOutput
}

/** The task's interchange keys; undefined when they are missing, as for a task that never got that far */
export function interchangeKeys(params: Record<string, unknown> | null | undefined): InterchangeTaskKeys | undefined {
  const p = params ?? {}
  const plan = p.plan as BundlePlan | undefined
  if (typeof p.canonicalTargetDir !== 'string' || typeof p.stagingDir !== 'string' || !plan || typeof plan.folder !== 'string') return undefined
  return p as unknown as InterchangeTaskKeys
}

/**
 * Remove what a failed or interrupted export left: its own staging folder (exact name, directly in the target) and any
 * bundle folder still carrying this task's incomplete marker. The marker holds the task ID and the claim candidates
 * are scanned for it, so a crash after the claim but before finalDir was recorded leaves no orphan. Folders without
 * this task's marker are never touched.
 */
export function cleanupInterchange(taskId: string, keys: Pick<InterchangeTaskKeys, 'canonicalTargetDir' | 'stagingDir' | 'finalDir'> & Partial<Pick<InterchangeTaskKeys, 'plan'>> | undefined): void {
  if (!keys) return
  const target = keys.canonicalTargetDir
  const own = (path: string) => resolve(dirname(path)) === resolve(target) && isInside(target, path)
  if (basename(keys.stagingDir) === stagingName(taskId) && own(keys.stagingDir)) rmSync(keys.stagingDir, { recursive: true, force: true })
  const ours = (dir: string) => {
    if (!own(dir) || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false
    try {
      const marker = readFileSync(join(dir, INCOMPLETE_MARKER), 'utf8').trim()
      // An empty marker predates task IDs in the marker; it counts only where this task recorded the folder
      return marker === taskId || (marker === '' && dir === keys.finalDir)
    } catch { return false }
  }
  const candidates = new Set([...(keys.finalDir ? [keys.finalDir] : []), ...(keys.plan ? claimCandidates(target, keys.plan.folder) : [])])
  for (const dir of candidates) if (ours(dir)) rmSync(dir, { recursive: true, force: true })
}

/** The bundle folder names finalize may claim, in order */
const claimCandidates = (target: string, folder: string) => Array.from({ length: 99 }, (_, index) => join(target, index === 0 ? folder : `${folder} (${index + 1})`))

/** Progress weights sum to 100 on every path: probe 5, documents 5, finalize 5, and 85 for the variable phases */
function phases(copy: boolean, render: boolean) {
  const variable = copy && render ? { copy: 45, render: 40 } : copy ? { copy: 85, render: 0 } : render ? { copy: 0, render: 85 } : { copy: 0, render: 0 }
  const documents = 5 + (copy || render ? 0 : 85)
  return { probe: 5, documents, ...variable, finalize: 5 }
}

type Task = { id: string; nodeId: string; slotId: string; expectedRevision: number; params: Record<string, unknown> }

export async function runInterchange(
  tx: SpaceTx, assets: AssetStore, task: Task,
  opts: MediaRunOptions & { onClaim(finalDir: string): void },
  tools: InterchangeTools,
): Promise<InterchangeOutput> {
  const keys = interchangeKeys(task.params)
  if (!keys) throw VisError.of('invalid_params', 'interchange.task_invalid', {}, 'The interchange task is missing its target')
  const signal = opts.signal ?? new AbortController().signal
  const weights = phases(keys.copyMedia, keys.referenceRender)
  let done = 0
  const progress = (phase: number, fraction: number) => opts.onProgress?.(Math.min(0.95, (done + phase * Math.max(0, Math.min(1, fraction))) / 100))
  const advance = (phase: number) => { done += phase; progress(0, 0) }
  let finalDir: string | undefined
  let staged = false
  try {
    signal.throwIfAborted()
    const fcpxml = keys.format === 'fcpxml'
    // FCPXML references media by absolute URL only, so it points at the copies inside the bundle (RFC 0058 1.4B)
    if (fcpxml && !keys.copyMedia) throw VisError.of('invalid_params', 'interchange.copy_required', { format: keys.format }, 'FCPXML export needs copied media')
    const revision = tx.select().from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, task.slotId), eq(s.slotRevisions.revision, task.expectedRevision))).get()
    const parsed = TimelineDoc.safeParse(revision?.timelineDoc)
    if (!parsed.success) throw VisError.of('invalid_params', 'timeline.invalid_doc', {}, 'The submitted timeline revision is invalid')
    const doc = parsed.data
    const { sources } = await resolveTimelineInputs(tx, assets, doc, { audioOnly: true, signal }, tools)

    // One probe per distinct file, shared with the reference render
    const probes = new Map<string, ProbedStreams>()
    const paths = [...new Set([...sources.values()].map(source => resolve(source.path)))]
    for (const [index, path] of paths.entries()) {
      signal.throwIfAborted()
      probes.set(path, await (tools.probe ?? probeTimelineSource)(path, { ...(tools.ffprobePath ? { ffprobePath: tools.ffprobePath } : {}), ...(tools.spawn ? { spawn: tools.spawn } : {}), signal }))
      progress(weights.probe, (index + 1) / paths.length)
    }
    advance(weights.probe)

    const names = interchangeDisplayNames(tx, doc, assets)
    const inputs = new Map<string, InterchangeSource>()
    for (const [id, source] of sources) {
      const version = assets.getVersion(tx, id)!
      inputs.set(id, { assetVersionId: id, displayName: names.get(id) ?? '', kind: source.kind, mime: version.mime, ...(source.durationMs !== undefined ? { durationMs: source.durationMs } : {}), probe: probes.get(resolve(source.path))! })
    }
    const built = buildInterchange(doc, inputs, { name: keys.name, copyMedia: keys.copyMedia })
    const ir = fcpxml ? { ...built, items: fcpxmlReport(built) } : built
    const bundle = bundleNames(keys.plan, ir.media.map(m => ({ name: m.displayName, ext: m.ext })), ir.subtitles.map(sub => sub.name), keys.format)
    const fileOf = new Map(ir.media.map((m, index) => [m.assetVersionId, bundle.mediaFiles[index]!]))
    const pathOf = (id: string) => resolve(sources.get(id)!.path)

    // Everything is written inside the staging folder; mkdir without recursive fails if it already exists
    const staging = keys.stagingDir
    mkdirSync(staging)
    staged = true
    const write = (relative: string, content: string) => {
      const path = join(staging, relative)
      if (!isInside(staging, path) || path === staging) throw VisError.of('invalid_params', 'interchange.name_invalid', {}, 'A bundle file name left the staging folder')
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content, 'utf8')
    }
    const report = buildReport(ir, { format: keys.format, nodeId: task.nodeId, revision: task.expectedRevision, copyMedia: keys.copyMedia, referenceRender: keys.referenceRender })
    // FCPXML names the final bundle paths, so it is written after the bundle folder is claimed
    if (!fcpxml) {
      write(bundle.document, writeOtio(ir, {
        url: id => keys.copyMedia ? relativeMediaUrl(fileOf.get(id)!) : fileUrl(pathOf(id)),
        fileName: id => keys.copyMedia ? fileOf.get(id)! : basename(pathOf(id)),
      }, { timelineNodeId: task.nodeId, revision: task.expectedRevision }))
    }
    write('translation-report.json', `${JSON.stringify(report, null, 2)}\n`)
    write('translation-report.md', writeReportMarkdown(report, ir, keys.locale))
    ir.subtitles.forEach((sub, index) => write(bundle.subtitles[index]!, sub.srt))
    advance(weights.documents)

    if (keys.copyMedia) {
      const files = ir.media.map(m => ({ from: pathOf(m.assetVersionId), to: join(staging, 'media', fileOf.get(m.assetVersionId)!) }))
      const sizes = await Promise.all(files.map(file => stat(file.from).then(info => info.size)))
      const total = Math.max(1, sizes.reduce((sum, size) => sum + size, 0))
      let copied = 0
      mkdirSync(join(staging, 'media'), { recursive: true })
      for (const file of files) {
        signal.throwIfAborted()
        // A stream copy stops at the next chunk on cancel; never a hard link, which would expose the content-addressed blob
        const counter = new Transform({ transform(chunk: Buffer, _encoding, callback) { copied += chunk.length; progress(weights.copy, copied / total); callback(null, chunk) } })
        await pipeline(createReadStream(file.from), counter, createWriteStream(file.to, { flags: 'wx' }), { signal })
      }
      advance(weights.copy)
    }

    const files = [bundle.document, 'translation-report.json', 'translation-report.md', ...bundle.subtitles, ...(keys.copyMedia ? bundle.media : [])]
    if (keys.referenceRender) {
      const cached: typeof probeTimelineSource = async path => {
        const hit = probes.get(resolve(path))
        if (!hit) throw new Error('The reference render asked for a source the export did not probe')
        return hit
      }
      const output = await exportTimeline(tx, assets, { slotId: task.slotId, expectedRevision: task.expectedRevision, params: { quality: 'draft' } },
        { signal, onProgress: value => progress(weights.render, value) },
        { ...tools, render: (d, src, o) => (tools.render ?? renderTimeline)(d, src, { ...o, probe: cached }) })
      try {
        const rendered = output.outputs[0] as RenderedTimeline
        // Draft only changes encoder settings; the grid must be the one the document was mapped to
        if (rendered.kind === 'video' && (rendered.width !== ir.width || rendered.height !== ir.height)) {
          throw VisError.of('unavailable', 'interchange.grid_mismatch', {}, 'The reference render used a different picture size')
        }
        const name = `reference-render.${rendered.kind === 'video' ? 'mp4' : 'm4a'}`
        signal.throwIfAborted()
        // A copy, not a rename: the render's temporary folder may be on another volume
        await copyFile(rendered.path, join(staging, name))
        files.push(name)
      } finally { await output.dispose() }
      advance(weights.render)
    }

    // Finalize: claim a fresh folder with mkdir, which fails on any existing entry, an empty directory included
    opts.onProgress?.(0.95)
    signal.throwIfAborted()
    for (const candidate of claimCandidates(keys.canonicalTargetDir, keys.plan.folder)) {
      try {
        mkdirSync(candidate)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw finalizeError(error)
        continue
      }
      // The marker names this task, so restart recovery finds the folder even when the process dies before onClaim
      // records it. The folder was created just now and is empty, so a failed marker write removes it safely.
      try { writeFileSync(join(candidate, INCOMPLETE_MARKER), task.id, { flag: 'wx' }) } catch (error) { rmdirSync(candidate); throw finalizeError(error) }
      finalDir = candidate
      break
    }
    if (!finalDir) throw VisError.of('unavailable', 'interchange.finalize_failed', {}, 'Every bundle folder name is taken; choose another folder')
    opts.onClaim(finalDir)
    for (const entry of readdirSync(staging)) {
      signal.throwIfAborted()
      try { renameSync(join(staging, entry), join(finalDir, entry)) } catch (error) { throw finalizeError(error) }
    }
    if (fcpxml) {
      // Still under the marker: a failed write or a cancel here removes the whole claimed folder
      opts.onProgress?.(0.97)
      signal.throwIfAborted()
      const bundleDir = finalDir
      const partial = join(bundleDir, PARTIAL_DOCUMENT)
      try {
        writeFileSync(partial, writeFcpxml(ir, { url: id => fileUrl(join(bundleDir, 'media', fileOf.get(id)!)), fileName: id => fileOf.get(id)! }), { encoding: 'utf8', flag: 'wx' })
        renameSync(partial, join(bundleDir, bundle.document))
      } catch (error) { throw finalizeError(error) }
    }
    // The commit: without the marker the bundle is complete and no cleanup will touch it
    rmSync(join(finalDir, INCOMPLETE_MARKER))
    rmdirSync(staging)
    const summary = reportSummary(ir)
    return { bundleDir: finalDir, files: files.map(file => file.split('\\').join('/')).sort(), summary: { format: keys.format, ...summary }, issues: reportIssues(ir.items, keys.locale) }
  } catch (error) {
    if (staged || finalDir) cleanupInterchange(task.id, { ...keys, ...(finalDir ? { finalDir } : {}) })
    throw error
  }
}

function finalizeError(error: unknown) {
  if ((error as NodeJS.ErrnoException).code === 'EXDEV') return VisError.of('unavailable', 'interchange.cross_volume', {}, 'The bundle folder is on another volume than its staging folder')
  return VisError.of('unavailable', 'interchange.finalize_failed', {}, 'Cannot finish the bundle folder')
}

/** Readable names: the asset's display name, then the source node's title; empty falls back to clip-N later */
export function interchangeDisplayNames(tx: SpaceTx, doc: TimelineDoc, assets: AssetStore): Map<string, string> {
  const clips = doc.tracks.flatMap(track => track.clips)
  const versions = [...new Set(clips.map(clip => clip.source.assetVersionId))]
  const assetIds = new Map(versions.map(id => [id, assets.getVersion(tx, id)?.assetId] as const))
  const named = new Map(tx.select({ id: s.assets.id, displayName: s.assets.displayName }).from(s.assets)
    .where(inArray(s.assets.id, [...new Set([...assetIds.values()].filter((id): id is string => !!id))])).all().map(row => [row.id, row.displayName] as const))
  const nodeIds = [...new Set(clips.map(clip => clip.source.nodeId))]
  const titles = new Map(tx.select({ id: s.nodes.id, title: s.nodes.title }).from(s.nodes).where(inArray(s.nodes.id, nodeIds)).all().map(row => [row.id, row.title] as const))
  return new Map(versions.map(id => {
    const clip = clips.find(c => c.source.assetVersionId === id)!
    return [id, named.get(assetIds.get(id) ?? '')?.trim() || titles.get(clip.source.nodeId)?.trim() || ''] as const
  }))
}
