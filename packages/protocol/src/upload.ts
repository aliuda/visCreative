import extensions from '../fixtures/upload-kinds.json'
import type { AssetKind } from './common'

export type UploadKind = AssetKind
const uploadKinds = new Map(Object.entries(extensions) as [string, UploadKind][])

export function classifyUploadName(name: string): UploadKind | null {
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? uploadKinds.get(base.slice(dot).toLowerCase()) ?? null : null
}

export const CLOUD_FILE_LIMITS = Object.freeze({
  image: 50 * 2 ** 20, video: 2 * 2 ** 30, audio: 300 * 2 ** 20,
  font: 30 * 2 ** 20, model: 32 * 2 ** 20,
} satisfies Record<UploadKind, number>)
