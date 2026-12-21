// RFC 0058 1.4: readable, safe and unique file names for the bundle. Pure; no input segment reaches a path join
// without passing through here.

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** Cut to at most `units` UTF-16 code units without splitting a surrogate pair */
export function truncateUnits(text: string, units: number): string {
  if (text.length <= units) return text
  const cut = text.slice(0, units)
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}

/** A display name as a file base name: no extension, no reserved characters or names, at most `max` units */
export function safeBaseName(name: string, max = 80): string {
  let base = name.normalize('NFC').replace(/\.[A-Za-z0-9]{1,5}$/, '')
  base = base.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '')
  if (RESERVED.test(base)) base = `${base}_`
  return truncateUnits(base, max).replace(/[. ]+$/, '')
}

/**
 * Unique names, case-insensitively, keeping order: `Shot`, `Shot (2)`, …. `bases` are already safe; an empty base
 * takes `fallback(index)`. The suffix counts toward `max`, so a deduplicated name never exceeds it.
 */
export function uniqueNames(bases: readonly { base: string; ext: string }[], fallback: (index: number) => string, max = 80): string[] {
  const used = new Set<string>()
  return bases.map((entry, index) => {
    const base = entry.base || fallback(index + 1)
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : ` (${n})`
      const name = `${truncateUnits(base, max - suffix.length).replace(/[. ]+$/, '')}${suffix}${entry.ext ? `.${entry.ext}` : ''}`
      if (used.has(name.toLowerCase())) continue
      used.add(name.toLowerCase())
      return name
    }
  })
}

const MIME_EXT: Record<'video' | 'image' | 'audio', Record<string, string>> = {
  video: { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/x-matroska': 'mkv' },
  image: { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' },
  audio: { 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac' },
}
const BRAND_EXT: Record<string, string> = { qt: 'mov', isom: 'mp4', mp41: 'mp4', mp42: 'mp4', m4v: 'mp4', m4a: 'm4a' }
const KIND_DEFAULT = { video: 'mp4', image: 'png', audio: 'm4a' } as const

/**
 * The file extension of a copied blob from a fixed allowlist: the registered MIME, then the container's major brand,
 * then a default for the kind (guessed). format_name (`mov,mp4,m4a,…`) is ambiguous and never used.
 */
export function mediaExtension(kind: 'video' | 'image' | 'audio', mime: string, majorBrand?: string): { ext: string; guessed: boolean } {
  const fromMime = MIME_EXT[kind][mime.toLowerCase().split(';')[0]!.trim()]
  if (fromMime) return { ext: fromMime, guessed: false }
  const fromBrand = majorBrand ? BRAND_EXT[majorBrand.trim().toLowerCase()] : undefined
  if (fromBrand && (kind !== 'image')) return { ext: fromBrand, guessed: false }
  return { ext: KIND_DEFAULT[kind], guessed: true }
}
