// RFC 0058 1.4: media references as strict RFC 3986 URIs. Pure; Node's pathToFileURL leaves [ ] ^ | ` raw, which
// some NLE parsers reject, so every segment goes through encodeURIComponent instead.

const encode = (segment: string) => encodeURIComponent(segment.normalize('NFC'))

/** A bundle-relative reference that survives moving the folder; sanitized names never contain `:` or `/` */
export function relativeMediaUrl(fileName: string): string {
  return `media/${encode(fileName)}`
}

/** Absolute file URL of a Windows drive path, a UNC path or a POSIX path */
export function fileUrl(path: string): string {
  const normalized = path.normalize('NFC')
  const unc = /^[\\/]{2}([^\\/]+)[\\/](.*)$/.exec(normalized)
  if (unc) return `file://${encode(unc[1]!)}/${split(unc[2]!).map(encode).join('/')}`
  const drive = /^([A-Za-z]:)[\\/](.*)$/.exec(normalized)
  if (drive) return `file:///${drive[1]!.toUpperCase()}/${split(drive[2]!).map(encode).join('/')}`
  return `file:///${split(normalized).map(encode).join('/')}`
}

const split = (path: string) => path.split(/[\\/]+/).filter(Boolean)
