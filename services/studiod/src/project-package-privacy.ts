// RFC 0054 pre-export checklist: what moves, what stays, and non-blocking privacy notices. The notices only point at
// places worth a look; nothing here blocks an export, and a suspected secret is never returned in full.
import type { ExportFont, ExportPreview, ExportWarning, ExportWarningKind, FontRef, TimelineDoc } from '@vis/protocol'
import type { SpaceDb } from '@vis/storage'

const MAX_WARNINGS = 200

const SECRET = /\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,})/g
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
// Absolute local paths: drive letters, UNC shares, home shorthands and common POSIX roots. The lookbehind keeps URL
// paths (https://host/home/...) and relative fragments out.
const PATH = /(?<![\w:/\\.~-])(?:[A-Za-z]:[\\/][^\s"'<>|*?]+|\\\\[^\s\\"'<>|*?]+\\[^\s"'<>|*?]+|~\/[^\s"'<>]+|\/(?:Users|home|root|var|tmp|etc|opt|mnt|media|Volumes|private|srv|usr)\/[^\s"'<>]+)/g
const TOKEN = /[A-Za-z0-9+/_=-]{32,}/g

function entropy(value: string): number {
  const counts = new Map<string, number>()
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1)
  let bits = 0
  for (const count of counts.values()) {
    const p = count / value.length
    bits -= p * Math.log2(p)
  }
  return bits
}

/** Long random-looking tokens: mixed letters and digits with high entropy. Hex digests (one case) stay quiet. */
function looksRandom(token: string): boolean {
  return /[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token) && entropy(token) >= 4
}

function shorten(value: string, max = 48): string {
  return value.length <= max ? value : `${value.slice(0, 26)}…${value.slice(-(max - 27))}`
}

/** The excerpt names enough to find the place, never enough to reuse a secret. */
export function redact(kind: ExportWarningKind, match: string): string {
  if (kind === 'secret_like') return `${match.slice(0, 4)}… (${match.length})`
  if (kind === 'email') {
    const at = match.lastIndexOf('@')
    // A long domain must not push the excerpt past ExportWarning's 80 characters.
    return shorten(`${match.slice(0, 1)}…${match.slice(at)}`, 80)
  }
  return shorten(match)
}

export type TextFinding = { kind: ExportWarningKind; excerpt: string }

/** Scan one string; exported for tests. Overlapping matches report once, the most sensitive kind first. */
export function scanText(text: string): TextFinding[] {
  const found: TextFinding[] = []
  const taken: [number, number][] = []
  const overlaps = (start: number, end: number) => taken.some(([a, b]) => start < b && end > a)
  const add = (kind: ExportWarningKind, pattern: RegExp, accept: (match: string) => boolean = () => true) => {
    for (const match of text.matchAll(pattern)) {
      const start = match.index
      const end = start + match[0].length
      if (overlaps(start, end) || !accept(match[0])) continue
      taken.push([start, end])
      found.push({ kind, excerpt: redact(kind, match[0]) })
    }
  }
  add('secret_like', SECRET)
  add('email', EMAIL)
  add('path', PATH)
  add('secret_like', TOKEN, looksRandom)
  return found
}

const MAX_DEPTH = 64

/** Every string inside a document. Product documents are shallow; the bound keeps a deep one from exhausting the stack. */
export function* strings(value: unknown, depth = 0): Generator<string> {
  if (typeof value === 'string') yield value
  else if (depth >= MAX_DEPTH) return
  else if (Array.isArray(value)) for (const item of value) yield* strings(item, depth + 1)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) yield* strings(item, depth + 1)
}

const parse = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return value }
}

function fontRefs(doc: TimelineDoc | null): string[] {
  const ids: string[] = []
  for (const track of doc?.textTracks ?? []) {
    for (const clip of track.clips) {
      const font = clip.style.font as FontRef | undefined
      if (font && 'assetVersionId' in font) ids.push(font.assetVersionId)
    }
  }
  return ids
}

const count = (db: SpaceDb, query: string) => (db.$client.prepare(query).get() as { n: number }).n

/** Everything the export dialog shows, read in one snapshot of the project. */
export function scanProjectForExport(db: SpaceDb, input: { projectName: string; series: boolean }): ExportPreview {
  return db.transaction(() => {
    const client = db.$client
    const warnings: ExportWarning[] = []
    const seen = new Set<string>()
    let truncated = false
    const report = (source: ExportWarning['source'], id: string, label: string, history: boolean, text: string | null | undefined) => {
      if (!text) return
      for (const finding of scanText(text)) {
        const key = `${source}\0${id}\0${finding.kind}\0${finding.excerpt}`
        if (seen.has(key)) continue
        seen.add(key)
        if (warnings.length >= MAX_WARNINGS) { truncated = true; return }
        warnings.push({ source, id, label: shorten(label, 40), history, ...finding })
      }
    }

    const nodes = client.prepare(`SELECT id, kind, title, category, json_extract(frame, '$.title') AS frameTitle, generation FROM nodes WHERE deleted_at IS NULL ORDER BY created_at, id`).all() as { id: string; kind: string; title: string | null; category: string | null; frameTitle: string | null; generation: string | null }[]
    const labels = new Map(nodes.map(node => [node.id, node.title ?? node.frameTitle ?? node.kind]))
    for (const node of nodes) {
      report('node', node.id, labels.get(node.id)!, false, node.title)
      report('node', node.id, labels.get(node.id)!, false, node.category)
      report('node', node.id, labels.get(node.id)!, false, node.frameTitle)
      // Generation settings move with the node and can carry prompts or reference notes.
      if (node.generation !== null) for (const text of strings(parse(node.generation))) report('node', node.id, labels.get(node.id)!, false, text)
    }
    const revisions = client.prepare(`SELECT n.id AS nodeId, r.revision = s.current_revision AS current, r.text_body AS body, r.script_doc AS script,
      r.timeline_doc AS timeline, r.previz_doc AS previz, r.scene_doc AS scene
      FROM slot_revisions r JOIN slots s ON s.id = r.slot_id JOIN nodes n ON n.id = s.node_id
      WHERE s.deleted_at IS NULL AND n.deleted_at IS NULL ORDER BY current DESC, n.created_at, r.revision DESC`).iterate() as Iterable<{ nodeId: string; current: number; body: string | null; script: string | null; timeline: string | null; previz: string | null; scene: string | null }>
    const usedFonts = new Set<string>()
    for (const row of revisions) {
      const label = labels.get(row.nodeId) ?? row.nodeId
      const history = !row.current
      report('node', row.nodeId, label, history, row.body)
      for (const doc of [row.script, row.timeline, row.previz, row.scene]) {
        if (doc === null) continue
        const parsed = parse(doc)
        for (const text of strings(parsed)) report('node', row.nodeId, label, history, text)
        if (doc === row.timeline && row.current) for (const id of fontRefs(parsed as TimelineDoc)) usedFonts.add(id)
      }
    }
    for (const entity of client.prepare(`SELECT id, name, description FROM entities WHERE deleted_at IS NULL ORDER BY created_at, id`).all() as { id: string; name: string; description: string }[]) {
      report('entity', entity.id, entity.name, false, entity.name)
      report('entity', entity.id, entity.name, false, entity.description)
    }
    for (const asset of client.prepare(`SELECT a.id, a.kind, a.display_name AS name, a.category, (SELECT group_concat(tag, ' ') FROM asset_tags t WHERE t.asset_id = a.id) AS tags
      FROM assets a ORDER BY a.created_at, a.id`).all() as { id: string; kind: string; name: string | null; category: string | null; tags: string | null }[]) {
      const label = asset.name ?? asset.kind
      report('asset', asset.id, label, false, asset.name)
      report('asset', asset.id, label, false, asset.category)
      report('asset', asset.id, label, false, asset.tags)
    }

    const fonts: ExportFont[] = []
    const fontRows = client.prepare(`SELECT a.id AS assetId, a.display_name AS label, v.id AS versionId, v.font_family AS family
      FROM assets a JOIN asset_versions v ON v.asset_id = a.id WHERE a.kind = 'font' ORDER BY a.created_at, a.id, v.version DESC`).all() as { assetId: string; label: string | null; versionId: string; family: string | null }[]
    const byAsset = new Map<string, ExportFont>()
    for (const row of fontRows) {
      const font = byAsset.get(row.assetId) ?? { assetId: row.assetId, family: row.family ?? '', label: row.label ?? row.family ?? row.assetId, usedByTimelines: false }
      if (usedFonts.has(row.versionId)) font.usedByTimelines = true
      if (!byAsset.has(row.assetId)) { byAsset.set(row.assetId, font); fonts.push(font) }
    }

    const liveSlots = `FROM slots s JOIN nodes n ON n.id = s.node_id WHERE s.deleted_at IS NULL AND n.deleted_at IS NULL`
    return {
      projectName: input.projectName,
      moves: {
        nodes: count(db, `SELECT count(*) AS n FROM nodes WHERE deleted_at IS NULL AND kind <> 'frame'`),
        frames: count(db, `SELECT count(*) AS n FROM nodes WHERE deleted_at IS NULL AND kind = 'frame'`),
        slots: count(db, `SELECT count(*) AS n ${liveSlots}`),
        currentVersions: count(db, `SELECT count(*) AS n FROM slot_revisions r JOIN slots s ON s.id = r.slot_id JOIN nodes n ON n.id = s.node_id WHERE s.deleted_at IS NULL AND n.deleted_at IS NULL AND r.revision = s.current_revision`),
        olderVersions: count(db, `SELECT count(*) AS n FROM slot_revisions r JOIN slots s ON s.id = r.slot_id JOIN nodes n ON n.id = s.node_id WHERE s.deleted_at IS NULL AND n.deleted_at IS NULL AND r.revision <> s.current_revision`),
        assets: count(db, `SELECT count(*) AS n FROM assets`),
        assetVersions: count(db, `SELECT count(*) AS n FROM asset_versions`),
        entities: count(db, `SELECT count(*) AS n FROM entities WHERE deleted_at IS NULL`),
        fonts: fonts.length,
      },
      stays: {
        sessions: count(db, `SELECT count(*) AS n FROM sessions`),
        workItems: count(db, `SELECT count(*) AS n FROM work_items`),
        workMessages: count(db, `SELECT count(*) AS n FROM work_messages`),
        generationJobs: count(db, `SELECT count(*) AS n FROM generation_jobs`),
        mediaTasks: count(db, `SELECT count(*) AS n FROM media_tasks`),
        scriptBatches: count(db, `SELECT count(*) AS n FROM script_batches`),
        proposals: count(db, `SELECT (SELECT count(*) FROM entity_proposals) + (SELECT count(*) FROM text_proposals) + (SELECT count(*) FROM scene_proposals) + (SELECT count(*) FROM organize_proposals) AS n`),
        libraryRuns: count(db, `SELECT count(*) AS n FROM library_runs`),
        events: count(db, `SELECT count(*) AS n FROM events`),
        undoEntries: count(db, `SELECT count(*) AS n FROM undo_entries`),
      },
      blobBytes: count(db, `SELECT coalesce(sum(byte_size), 0) AS n FROM blobs WHERE hash IN (SELECT blob_hash FROM asset_versions)`),
      fonts,
      warnings,
      warningsTruncated: truncated,
      series: input.series,
    }
  })
}
