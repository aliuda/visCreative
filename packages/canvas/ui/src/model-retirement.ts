import { modelOperations, type GenerationOperation, type MediaKind, type ModelNotice } from '@vis/protocol'
import type { ProviderCatalog } from './params'

export type ModelRetirementStatus = 'retired' | 'retiring'

export type ModelReplacementOption = {
  id: string
  label: string
  configured: boolean
}

export type ModelRetirementInfo = {
  notice: ModelNotice
  status: ModelRetirementStatus
  retiresOn?: string
  replacements: ModelReplacementOption[]
}

export function localTodayIso(now = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function retirementStatus(notice: ModelNotice, today = localTodayIso()): ModelRetirementStatus {
  return notice.retiresOn && today >= notice.retiresOn ? 'retired' : 'retiring'
}

export function findKnownModelNotice(
  catalog: ProviderCatalog | null | undefined,
  providerType: string | undefined,
  kind: MediaKind,
  modelId: string | undefined,
): ModelNotice | undefined {
  if (!catalog || !providerType || !modelId) return undefined
  return catalog.providerTypes
    .find(type => type.type === providerType)
    ?.knownModels.find(model => model.kind === kind && model.id === modelId)
    ?.notice
}

export function findModelRetirement(
  catalog: ProviderCatalog | null | undefined,
  providerId: string | undefined,
  kind: MediaKind,
  modelId: string | undefined,
  options?: { today?: string; operation?: GenerationOperation },
): ModelRetirementInfo | null {
  if (!catalog || !providerId || !modelId) return null
  const provider = catalog.providers.find(item => item.id === providerId)
  if (!provider) return null
  const descriptor = catalog.providerTypes.find(type => type.type === provider.type)
  const notice = descriptor?.knownModels.find(model => model.kind === kind && model.id === modelId)?.notice
  if (!notice || notice.kind !== 'deprecated') return null
  const configured = new Map(
    provider.models
      .filter(model => model.kind === kind && (!options?.operation || modelOperations(model).includes(options.operation)))
      .map(model => [model.id, model]),
  )
  const known = new Map(descriptor?.knownModels.filter(model => model.kind === kind).map(model => [model.id, model]) ?? [])
  const replacements: ModelReplacementOption[] = []
  for (const id of notice.replacements ?? []) {
    if (id === modelId) continue
    const saved = configured.get(id)
    const listed = known.get(id)
    if (!saved && !listed) continue
    replacements.push({ id, label: saved?.label ?? listed?.label ?? id, configured: Boolean(saved) })
  }
  return {
    notice,
    status: retirementStatus(notice, options?.today),
    ...(notice.retiresOn ? { retiresOn: notice.retiresOn } : {}),
    replacements,
  }
}
