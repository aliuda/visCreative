import { crc32, deflateRawSync } from 'node:zlib'
import { VisError } from '@vis/domain'

export type ZipEntryInput = { path: string; data: Buffer | string }

/** Without ZIP64 every size and offset is a 32-bit field; the entry count is 16-bit. */
export const ZIP_WRITE_LIMITS = { maxBytes: 0xffffffff, maxEntries: 0xffff } as const

// 1980-01-01 00:00, the earliest DOS date: archives carry no clock, so the same input gives the same bytes
const DOS_TIME = 0
const DOS_DATE = (0 << 9) | (1 << 5) | 1
// Bit 11: names are UTF-8. Version 2.0 (deflate) made by Unix, so external attributes carry a regular file mode
const FLAGS = 0x0800
const VERSION_NEEDED = 20
const VERSION_MADE_BY = (3 << 8) | 20
const FILE_ATTRIBUTES = (0o100644 << 16) >>> 0

function tooLarge(message: string): never {
  throw VisError.of('invalid_params', 'writing.zip_too_large', {}, message)
}

/**
 * A deterministic ZIP: entries in the given order, fixed timestamps, deflate at a fixed level unless storing is
 * smaller. The first entry is written as given, so `mimetype`-style ordering rules can be met by the caller.
 */
export function writeZip(entries: readonly ZipEntryInput[], options: { level?: number } = {}): Buffer {
  if (entries.length > ZIP_WRITE_LIMITS.maxEntries) tooLarge(`A ZIP holds at most ${ZIP_WRITE_LIMITS.maxEntries} entries`)
  const seen = new Set<string>()
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const path = entry.path
    if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').some(part => part === '..' || part === '.' || part === '') || /[\x00-\x1f\x7f]/.test(path)) {
      throw VisError.of('invalid_params', 'writing.zip_path_invalid', { path }, 'ZIP entry paths must be safe relative paths')
    }
    if (seen.has(path)) throw VisError.of('invalid_params', 'writing.zip_path_invalid', { path }, 'Duplicate ZIP entry path')
    seen.add(path)
    const data = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data
    if (data.length > ZIP_WRITE_LIMITS.maxBytes) tooLarge('A ZIP entry exceeds 4 GiB')
    const deflated = deflateRawSync(data, { level: options.level ?? 6 })
    const stored = deflated.length >= data.length
    const body = stored ? data : deflated
    const name = Buffer.from(path, 'utf8')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(VERSION_NEEDED, 4)
    local.writeUInt16LE(FLAGS, 6)
    local.writeUInt16LE(stored ? 0 : 8, 8)
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(VERSION_MADE_BY, 4)
    central.writeUInt16LE(VERSION_NEEDED, 6)
    central.writeUInt16LE(FLAGS, 8)
    central.writeUInt16LE(stored ? 0 : 8, 10)
    central.writeUInt16LE(DOS_TIME, 12)
    central.writeUInt16LE(DOS_DATE, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(FILE_ATTRIBUTES, 38)
    if (offset > ZIP_WRITE_LIMITS.maxBytes) tooLarge('The ZIP exceeds 4 GiB')
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    centrals.push(central, name)
    offset += local.length + name.length + body.length
  }
  const directorySize = centrals.reduce((total, part) => total + part.length, 0)
  if (offset + directorySize + 22 > ZIP_WRITE_LIMITS.maxBytes) tooLarge('The ZIP exceeds 4 GiB')
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directorySize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, end])
}
