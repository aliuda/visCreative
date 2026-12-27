import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { isSceneInputModel, modelOperations, type GenerationOperation, type NodeView } from '@vis/protocol'
import { useLocale, useMessages } from '@vis/ui-kit'
import { defaultParams, resolveChoice, type GenerationChoice, type ProviderCatalog } from './params'
import { controlMessages } from './messages'
import { findKnownModelNotice, findModelRetirement, retirementStatus } from './model-retirement'
import { inModelRemovedNotice, ModelParameters } from './ParamsSummary'
import { PANEL_PLACED } from './prompt-panel-bounds'
import './model-picker.css'

export const GenerationSettingsContext = createContext<{ catalog: ProviderCatalog | null; spaceId: string; onManage(section?: 'hosting'): void } | null>(null)
export function useGenerationChoice(node: NodeView, onSetGeneration?: (nodeId: string, generation: NodeView['generation']) => Promise<void>) {
  const injected = useContext(GenerationSettingsContext)
  const context = injected ?? { catalog: null, spaceId: '', onManage(_section?: 'hosting') {} }
  const kind = node.kind === 'audio' ? 'audio' : node.kind === 'video' ? 'video' : 'image'
  const saved = node.generation
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [dismissedRetirement, setDismissedRetirement] = useState<string | null>(null)
  const [saving, setSaving] = useState(0)
  const [pending, setPending] = useState<GenerationChoice | null>(null)
  const saves = useRef(Promise.resolve())
  const latest = useRef(0)
  const resolved = context.catalog ? resolveChoice(context.catalog, kind, saved) : null
  const choice = pending ?? resolved
  const provider = context.catalog?.providers.find(p => p.id === choice?.provider)
  const model = provider?.models.find(m => m.id === choice?.model)
  const fallback = Boolean(context.catalog && saved && ((saved.provider && saved.provider !== resolved?.provider) || (saved.model && saved.model !== resolved?.model)))
  const removedKey = JSON.stringify([saved?.provider, saved?.model])
  const retirement = findModelRetirement(context.catalog, choice?.provider, kind, choice?.model)
  const retirementKey = JSON.stringify([choice?.provider, choice?.model])
  const select = async (next: GenerationChoice) => {
    if (!onSetGeneration) return
    const edit = ++latest.current
    setPending(next)
    setSaving(count => count + 1)
    const save = saves.current.then(() => onSetGeneration(node.nodeId, next))
    saves.current = save.catch(() => {})
    try {
      await save
      try { localStorage.setItem(`vis.gen.last.${kind}`, JSON.stringify(next)) } catch {}
    } catch {} finally {
      if (edit === latest.current) setPending(null)
      setSaving(count => count - 1)
    }
  }
  return {
    ...context, configured: Boolean(injected), choice, provider, model, select, fallback, saving: saving > 0,
    removed: fallback && dismissed !== removedKey, dismissRemoved: () => setDismissed(removedKey),
    retirement, showRetirement: !fallback && Boolean(retirement) && dismissedRetirement !== retirementKey,
    dismissRetirement: () => setDismissedRetirement(retirementKey),
    blocked: Boolean(injected) && (!provider || !provider.available || !model || (provider.needsKey && !provider.hasKey)),
  }
}
export function ModelPicker({ kind, settings, operation, placement = 'above' }: { kind: 'image' | 'video' | 'audio'; settings: ReturnType<typeof useGenerationChoice>; operation?: GenerationOperation; /** beside: for a scrolling side column that would clip a popover above the trigger. */ placement?: 'above' | 'beside' }) {
  const { locale } = useLocale()
  const m = useMessages(controlMessages)
  const { catalog, choice, provider, model, select, blocked } = settings
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const accepts = (provider: string, model: NonNullable<typeof catalog>['providers'][number]['models'][number]) => model.kind === kind && !isSceneInputModel(provider, model.id) && (!operation || modelOperations(model).includes(operation))
  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', close)
    const yieldToNotice = (event: FocusEvent) => { if (inModelRemovedNotice(event.target)) setOpen(false) }
    document.addEventListener('focusin', yieldToNotice)
    const position = () => {
      if (!popup.current) return
      if (placement === 'beside') {
        const anchor = root.current!.getBoundingClientRect()
        popup.current.style.maxHeight = `${window.innerHeight - 16}px`
        const { width, height } = popup.current.getBoundingClientRect()
        popup.current.style.left = `${Math.max(8, anchor.left - width - 24)}px`
        popup.current.style.top = `${Math.max(8, Math.min(anchor.top, window.innerHeight - height - 8))}px`
        return
      }
      popup.current.style.left = '0px'
      const anchor = root.current!.getBoundingClientRect()
      popup.current.style.maxHeight = `min(520px, ${Math.max(0, Math.min(anchor.top, window.innerHeight) - 16)}px)`
      const rect = popup.current.getBoundingClientRect()
      popup.current.style.left = `${Math.max(8 - rect.left, Math.min(0, window.innerWidth - rect.right - 8))}px`
    }
    position()
    window.addEventListener('resize', position)
    window.addEventListener(PANEL_PLACED, position)
    if (placement === 'beside') window.addEventListener('scroll', position, true)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('focusin', yieldToNotice)
      window.removeEventListener('resize', position)
      window.removeEventListener(PANEL_PLACED, position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open, choice?.provider, choice?.model, placement])
  if (!settings.configured) return <div className="vis-prompt-parameters">{m.mockDefaultParams}</div>
  return <div ref={root} className="vis-model-picker" onKeyDown={event => { if (event.key === 'Escape') { setOpen(false); root.current?.querySelector<HTMLButtonElement>('.vis-model-trigger')?.focus(); event.stopPropagation() } }}>
    <button className="vis-model-trigger" aria-label={m.modelAndParams} aria-expanded={open} onClick={() => setOpen(!open)}><span className="vis-model-trigger-label">{blocked ? <span className="vis-model-warning">● </span> : null}{provider ? m.providerLabel(provider.id, provider.label) : m.loadingModels} · {model ? m.modelLabel(model.id, model.label) : ''}</span><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg></button>
    {open ? <div ref={popup} className={`vis-model-popover${placement === 'beside' ? ' is-beside' : ''}`} role="dialog" aria-label={m.selectModelAndParams}>
      <div className="vis-model-list">{catalog?.providers.filter(p => p.available).map(p => p.models.some(model => accepts(p.id, model)) ? <section key={p.id}><h4>{m.providerLabel(p.id, p.label)}</h4>{p.models.filter(model => accepts(p.id, model)).map(model => {
        const notice = findKnownModelNotice(catalog, p.type, kind, model.id)
        const deprecated = notice?.kind === 'deprecated'
        return <button key={model.id} className={p.needsKey && !p.hasKey ? 'is-unconfigured' : ''} title={notice ? notice.text[locale === 'zh-CN' ? 'zh' : 'en'] : undefined} aria-pressed={choice?.provider === p.id && choice?.model === model.id} onClick={() => select({ provider: p.id, model: model.id, params: defaultParams(operation ? model.operationSpecs?.[operation]?.paramsSchema ?? {} : model.paramsSchema) })}><span>{m.modelLabel(model.id, model.label)}</span>{deprecated ? <small className="is-deprecated">{retirementStatus(notice) === 'retired' ? m.modelRetiredBadge : m.modelRetiringBadge}</small> : null}{p.needsKey && !p.hasKey ? <small>{m.keyNotConfigured}</small> : null}{choice?.provider === p.id && choice?.model === model.id ? <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg> : null}</button>
      })}</section> : null)}</div>
      <ModelParameters settings={settings} />
      <button className="vis-model-manage" onClick={() => { setOpen(false); settings.onManage() }}>{m.manageGenerationServices}</button>
    </div> : null}
  </div>
}

/** A line of its own in the prompt footer: inside the picker it would widen the picker and squeeze the controls beside it. */
export function ModelRemovedNotice({ settings }: { settings: ReturnType<typeof useGenerationChoice> }) {
  const m = useMessages(controlMessages)
  if (!settings.removed) return null
  // Escape returns to the picker, as it does inside it. Let through, it would close a shot panel and drop the prompt typed there.
  return <div className="vis-model-removed" role="status" onKeyDown={event => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.vis-model-trigger')?.focus()
  }}><span>{m.modelRemoved}</span><button onClick={settings.dismissRemoved}>{m.acknowledgeModelRemoved}</button></div>
}

/** Full-width retiring/retired model guidance line above the footer controls; offers author-confirmed switch actions without rewriting config. */
export function ModelRetirementNotice({ settings, operation }: { settings: ReturnType<typeof useGenerationChoice>; operation?: GenerationOperation }) {
  const { locale } = useLocale()
  const m = useMessages(controlMessages)
  if (!settings.showRetirement || !settings.retirement || !settings.provider || !settings.model) return null
  const { retirement, provider, model, select } = settings
  const modelName = m.modelLabel(model.id, model.label)
  const headline = retirement.retiresOn
    ? (retirement.status === 'retired' ? m.modelRetiredPrompt(modelName, retirement.retiresOn) : m.modelRetiringPrompt(modelName, retirement.retiresOn))
    : m.modelDeprecatedPrompt(modelName)
  const detail = retirement.notice.text[locale === 'zh-CN' ? 'zh' : 'en']
  const configuredReplacements = retirement.replacements.filter(option => option.configured)
  const switchTo = (replacementId: string) => {
    const target = provider.models.find(item => item.id === replacementId && item.kind === model.kind)
    if (!target) return
    const schema = operation ? target.operationSpecs?.[operation]?.paramsSchema ?? {} : target.paramsSchema
    void select({ provider: provider.id, model: target.id, params: defaultParams(schema) })
  }
  return <div className="vis-model-retiring" role="status" onKeyDown={event => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.vis-model-trigger')?.focus()
  }}>
    <span title={detail}>{headline}</span>
    <div className="vis-model-retiring-actions">
      {configuredReplacements.length
        ? configuredReplacements.map(option => <button key={option.id} type="button" onClick={() => switchTo(option.id)}>{m.switchToReplacementModel(m.modelLabel(option.id, option.label))}</button>)
        : <button type="button" onClick={() => settings.onManage()}>{m.manageModelsToReplace}</button>}
      <button type="button" className="vis-model-retiring-dismiss" onClick={settings.dismissRetirement}>{m.acknowledgeModelRemoved}</button>
    </div>
  </div>
}
