import type { GenerationOperation, NodeView } from '@vis/protocol'
import { useForgetNodeState, useNodeState } from './node-state'
import { CloseIcon, IconButton, useMessages } from '@vis/ui-kit'
import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { CanvasActions } from './CanvasView'
import { GenerationSettingsContext, ModelPicker, ModelRetirementNotice, type useGenerationChoice } from './ModelPicker'
import { findModelRetirement } from './model-retirement'
import { ModelParameters, ParamsSummary } from './ParamsSummary'
import { PromptRefInput, type PromptRefInputHandle } from './PromptRefInput'
import { ReferenceStrip } from './ReferenceStrip'
import { messages } from './messages'
import { operationChoiceKey, operationSpec, operationSubmitDisabled, resolveOperationChoice } from './operation-panel'
import { readChoice, type GenerationChoice } from './params'
import { promptMessages } from './prompt-messages'
import { hasBrokenReferences, numberedReferences } from './prompt-references'
import { usePromptPanelBounds } from './prompt-panel-bounds'
import { isCanvasEscape } from './shortcuts'
import { toolbarMessages } from './toolbar-messages'

/** Node-state prefix of the open operation panel and everything chosen in it; the media card forgets it when the panel closes. */
export const OPERATION_STATE = 'operation'

export function OperationPromptPanel({ view, operation, actions, assetUrl, posterUrl, onClose }: {
  view: NodeView
  operation: GenerationOperation
  actions: CanvasActions
  assetUrl(id: string): string
  posterUrl(id: string): string
  /** Closes the panel; a settled submission passes its operation so it cannot close another one opened meanwhile. */
  onClose(settled?: GenerationOperation): void
}) {
  const context = useContext(GenerationSettingsContext)
  const p = useMessages(promptMessages)
  const m = useMessages(messages)
  const t = useMessages(toolbarMessages)
  const catalog = context?.catalog ?? null
  const key = operationChoiceKey(context?.spaceId ?? '', operation)
  // The prompt, the model the author picked and a submission in flight outlive the card leaving the viewport.
  const session = `${OPERATION_STATE}:${operation}`
  const [initialChoice] = useState(() => resolveOperationChoice(catalog, view.kind, operation, readChoice(key), view.generation))
  const [picked, setPicked] = useNodeState<GenerationChoice | null>(`${session}:choice`, null)
  const selected = picked ?? initialChoice
  const choice = resolveOperationChoice(catalog, view.kind, operation, selected, view.generation)
  const provider = catalog?.providers.find(provider => provider.id === choice?.provider)
  const selectedModel = provider?.models.find(model => model.id === choice?.model && model.kind === view.kind)
  const spec = operationSpec(selectedModel, operation)
  const [dismissedRetirement, setDismissedRetirement] = useState<string | null>(null)
  const kind = view.kind === 'video' ? 'video' : 'image'
  const retirement = findModelRetirement(catalog, choice?.provider, kind, choice?.model, { operation })
  const retirementKey = JSON.stringify([choice?.provider, choice?.model])
  const settings: ReturnType<typeof useGenerationChoice> = {
    catalog, spaceId: context?.spaceId ?? '', onManage: () => context?.onManage(), configured: Boolean(context),
    choice, provider, model: selectedModel ? { ...selectedModel, paramsSchema: spec.paramsSchema } : undefined,
    select: async next => setPicked(next), fallback: false, saving: false, removed: false, dismissRemoved() {},
    retirement, showRetirement: Boolean(retirement) && dismissedRetirement !== retirementKey,
    dismissRetirement: () => setDismissedRetirement(retirementKey),
    blocked: !choice || !provider?.available || !selectedModel || Boolean(provider.needsKey && !provider.hasKey),
  }
  const [text, setText] = useNodeState(`${session}:prompt`, '')
  // The token of the submission in flight, so a card back in view cannot send the same paid request again.
  const [sending, setSending, , readSending] = useNodeState<string | null>(`${session}:sending`, null)
  const forget = useForgetNodeState()
  const [composing, setComposing] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<PromptRefInputHandle>(null)
  const references = useMemo(() => numberedReferences([view.nodeId], [view]), [view])
  const main = view.slots.find(slot => slot.slotKey === 'main')
  const broken = spec.prompt !== 'none' && hasBrokenReferences(text, references)
  const disabled = !actions.onSubmitOperation || operationSubmitDisabled(spec.prompt, text, {
    blocked: settings.blocked, sending: sending !== null, composing, broken, hasSubject: main?.content.type === 'asset',
  })
  usePromptPanelBounds(dialog, true)
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      // A canvas hidden behind the board keeps its draft; let open pickers and footer notices handle Escape first.
      if (!isCanvasEscape(event) || !dialog.current?.getClientRects().length) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.vis-model-popover, .vis-model-removed, .vis-model-retiring')
        || (dialog.current.querySelector('.vis-model-popover') && target?.closest('.vis-model-picker, .vis-params-summary'))) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onClose()
    }
    window.addEventListener('keydown', close, true)
    return () => window.removeEventListener('keydown', close, true)
  }, [onClose])
  const submit = async () => {
    if (readSending() !== null || disabled || !choice || !actions.onSubmitOperation) return
    const token = crypto.randomUUID()
    setSending(token)
    // The answer belongs to this submission only while the author still has it open: a panel closed meanwhile was
    // already forgotten, and a newer one must keep its prompt.
    const current = () => readSending() === token
    try {
      await actions.onSubmitOperation(view.nodeId, { operation, ...choice, prompt: spec.prompt === 'none' ? '' : text })
      try { localStorage.setItem(key, JSON.stringify(choice)) } catch {}
      if (current()) {
        forget(session)
        onClose(operation)
      }
    } catch {} finally {
      if (current()) setSending(null)
    }
  }
  return <dialog ref={dialog} className="vis-dialog vis-prompt-shell" onPointerDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
    <section className="vis-node-prompt vis-prompt-panel is-inline vis-operation-panel nodrag nopan nowheel" aria-label={t[operation]} style={{ '--vis-prompt-width': `${view.w}px` } as CSSProperties}>
      <div className="vis-operation-heading">
        <h4 aria-label={t[operation]}>{t[operation]}<span className="vis-operation-paid" aria-label={t.providerHint} /></h4>
        <IconButton label={p.closeOperation} onClick={() => onClose()}><CloseIcon /></IconButton>
      </div>
      <div aria-label={p.operationSubject}>
        <ReferenceStrip references={references} assetUrl={assetUrl} posterUrl={posterUrl} onInsert={nodeId => input.current?.insert(nodeId)} />
      </div>
      <ModelParameters settings={settings} />
      {spec.prompt !== 'none' ? <PromptRefInput ref={input} value={text} references={references} assetUrl={assetUrl} posterUrl={posterUrl}
        placeholder={kind === 'video' ? m.videoPrompt : m.imagePrompt} readOnly={sending !== null} onChange={setText}
        onCommit={() => {}} onReset={() => onClose()} onComposing={setComposing} /> : null}
      {broken ? <div className="vis-prompt-broken" role="status">{p.brokenReferenceHint}</div> : null}
      <div className="vis-prompt-footer">
        <ModelRetirementNotice settings={settings} operation={operation} />
        <div className="vis-prompt-settings"><ModelPicker kind={kind} settings={settings} operation={operation} /><ParamsSummary settings={settings} /></div>
        <button className="is-primary" aria-label={t[operation]} title={settings.blocked ? m.configureKey : t.providerHint} disabled={disabled}
          onMouseDown={event => event.preventDefault()} onClick={() => void submit()}>{t[operation]}</button>
      </div>
    </section>
  </dialog>
}
