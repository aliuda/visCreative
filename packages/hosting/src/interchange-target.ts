import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { safeBaseName, uniqueNames } from '@vis/assets'
import { VisError } from '@vis/domain'

// RFC 0058 1.4 §4.2: where an editable timeline bundle may be written, and the names it will use. Everything here
// runs at enqueue, before any file exists, so a refused export leaves nothing behind.

export const STAGING_PREFIX = '.vis-interchange-'
export const INCOMPLETE_MARKER = '.vis-incomplete'
export const stagingName = (taskId: string) => `${STAGING_PREFIX}${taskId}.partial`

const invalid = (reason: string, message: string, details: Record<string, string | number> = {}) => VisError.of('invalid_params', `interchange.${reason}`, details, message)
const folds = (platform: NodeJS.Platform) => platform === 'win32' || platform === 'darwin'

function canonical(path: string) {
  try { return realpathSync.native(path) } catch { return path }
}

/** Whether `path` equals `root` or lies inside it; case-insensitive where the file system usually is */
export function isInside(root: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = (value: string) => folds(platform) ? value.toLowerCase() : value
  const rel = relative(fold(root), fold(path))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * The canonical target folder: an existing, writable absolute directory, symlinks, junctions and subst drives
 * resolved, outside every root (the app data directory and the project directory).
 */
export function resolveInterchangeTarget(targetDir: string, roots: readonly string[], platform: NodeJS.Platform = process.platform): string {
  if (!isAbsolute(targetDir)) throw invalid('target_invalid', 'Choose an existing absolute folder')
  try {
    if (!statSync(targetDir).isDirectory()) throw new Error('not a directory')
    accessSync(targetDir, constants.R_OK | constants.W_OK | constants.X_OK)
  } catch {
    throw invalid('target_invalid', 'The folder does not exist or is not readable and writable')
  }
  const target = canonical(targetDir)
  if (roots.some(root => isInside(canonical(root), target, platform))) {
    throw invalid('target_inside_app', 'Choose a folder outside the visCreative data and project folders')
  }
  return target
}

/** Windows paths beyond classic MAX_PATH often fail in NLEs, Explorer and relink dialogs even though Node can write them */
export const pathLimit = (platform: NodeJS.Platform = process.platform) => platform === 'win32' ? 259 : 1023

export type BundlePlan = {
  /** Folder base name; a collision appends ` (2)` … ` (99)` at finalize */
  folder: string
  /** Base name of the document file */
  docBase: string
  /** Bound on media and subtitle base names, lowered until every path fits */
  nameMax: number
}

const MEDIA_STEPS = [80, 64, 48, 32, 24, 16]
const TIMELINE_STEPS = [80, 48, 32, 24]
// The longest extension the allowlist can produce (webm, webp, flac)
const EXT_UNITS = 4
/** The FCPXML document is written under this name inside the claimed bundle folder, then renamed (RFC 0058 1.4B) */
export const PARTIAL_DOCUMENT = '.vis-document.partial'
const FIXED_FILES = ['translation-report.json', 'translation-report.md', 'reference-render.mp4', 'reference-render.m4a', PARTIAL_DOCUMENT]

/**
 * Choose names that keep every bundle path within the platform limit, shortening media and subtitle names first and
 * then the timeline name; fails with interchange.path_too_long when even the shortest names do not fit.
 */
export function planBundle(input: { canonicalTarget: string; taskId: string; timelineName: string; revision: number; media: readonly string[]; textTracks: readonly string[]; format?: 'otio' | 'fcpxml'; platform?: NodeJS.Platform }): BundlePlan {
  const limit = pathLimit(input.platform)
  let needed = 0
  for (const timelineMax of TIMELINE_STEPS) {
    const docBase = safeBaseName(input.timelineName, timelineMax) || 'Timeline'
    const folder = `${docBase} r${input.revision}`
    for (const nameMax of MEDIA_STEPS) {
      const names = bundleNames({ folder, docBase, nameMax }, input.media.map(name => ({ name, ext: 'x'.repeat(EXT_UNITS) })), input.textTracks, input.format)
      const longestRelative = Math.max(...[names.document, ...FIXED_FILES, ...names.media, ...names.subtitles].map(name => name.length))
      needed = input.canonicalTarget.length + 1 + Math.max(stagingName(input.taskId).length, `${folder} (99)`.length) + 1 + longestRelative
      if (needed <= limit) return { folder, docBase, nameMax }
    }
  }
  throw invalid('path_too_long', 'The chosen folder path is too long for the bundle; choose a shorter folder', { needed, limit })
}

/** Bundle-relative names: the document, one media file per distinct source and one SRT per text track, all unique */
export function bundleNames(plan: BundlePlan, media: readonly { name: string; ext: string }[], textTracks: readonly string[], format: 'otio' | 'fcpxml' = 'otio') {
  const files = uniqueNames(media.map(m => ({ base: safeBaseName(m.name, plan.nameMax), ext: m.ext })), n => `clip-${n}`, plan.nameMax)
  const tracks = uniqueNames(textTracks.map((name, index) => ({ base: `${String(index + 1).padStart(2, '0')} ${safeBaseName(name, plan.nameMax - 3)}`.trim(), ext: 'srt' })), n => String(n).padStart(2, '0'), plan.nameMax)
  return {
    document: `${plan.docBase}.${format}`,
    mediaFiles: files,
    media: files.map(file => join('media', file)),
    subtitles: tracks.map(file => join('subtitles', file)),
  }
}
