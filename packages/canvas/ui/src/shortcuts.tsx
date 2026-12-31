import { appCovered, CloseIcon, commandSynonyms, commandText, formatShortcut, IconButton, messagesFor, useLocale, useMessages, type Command, type Locale } from '@vis/ui-kit'
import { useEffect, useId, useRef } from 'react'
import type { CanvasTool } from './CanvasToolbar'
import { historyMessages } from './history-messages'
import { controlMessages, messages } from './messages'
import { pipelineMessages } from './pipeline-messages'
import { previzMessages } from './previz-messages'
import { sceneMessages } from './scene-messages'
import { scriptMessages } from './script-messages'
import { timelineMessages } from './timeline-messages'
import { isEditing } from './VideoPlayer'

export { formatShortcut }

/** Window capture runs before the top layer can consume Escape and restore trigger focus. */
export const isCanvasEscape = (event: KeyboardEvent) => event.key === 'Escape' && !document.querySelector(':popover-open')

type Shortcut = {
  id: string
  group: string
  label: string
  labelEn: string
  keys: string
  keysEn?: string
  common?: boolean
}

function shortcutsFor(locale: Locale): readonly Shortcut[] {
  const m = messagesFor(controlMessages, locale)
  const en = messagesFor(controlMessages, 'en')
  return [
    { id: 'pan-zoom', group: m.shortcutCanvasGroup, label: m.shortcutPanZoomLabel, labelEn: en.shortcutPanZoomLabel, keys: m.shortcutPanZoomKeys, keysEn: en.shortcutPanZoomKeys, common: true },
    { id: 'zoom', group: m.shortcutCanvasGroup, label: m.shortcutZoomLabel, labelEn: en.shortcutZoomLabel, keys: m.shortcutZoomKeys, keysEn: en.shortcutZoomKeys },
    { id: 'fit', group: m.shortcutCanvasGroup, label: m.shortcutFitLabel, labelEn: en.shortcutFitLabel, keys: m.shortcutFitKeys, keysEn: en.shortcutFitKeys },
    { id: 'select', group: m.shortcutCanvasGroup, label: m.shortcutSelectLabel, labelEn: en.shortcutSelectLabel, keys: m.shortcutSelectKeys, keysEn: en.shortcutSelectKeys, common: true },
    { id: 'undo', group: m.shortcutCanvasGroup, label: m.shortcutUndoLabel, labelEn: en.shortcutUndoLabel, keys: m.shortcutUndoKeys, keysEn: en.shortcutUndoKeys, common: true },
    { id: 'clipboard', group: m.shortcutNodeGroup, label: m.shortcutClipboardLabel, labelEn: en.shortcutClipboardLabel, keys: m.shortcutClipboardKeys, keysEn: en.shortcutClipboardKeys, common: true },
    { id: 'delete', group: m.shortcutNodeGroup, label: m.shortcutDeleteLabel, labelEn: en.shortcutDeleteLabel, keys: m.shortcutDeleteKeys, keysEn: en.shortcutDeleteKeys, common: true },
    { id: 'move', group: m.shortcutNodeGroup, label: m.shortcutMoveLabel, labelEn: en.shortcutMoveLabel, keys: m.shortcutMoveKeys, keysEn: en.shortcutMoveKeys },
    { id: 'leave-frame', group: m.shortcutNodeGroup, label: m.shortcutLeaveFrameLabel, labelEn: en.shortcutLeaveFrameLabel, keys: m.shortcutLeaveFrameKeys, keysEn: en.shortcutLeaveFrameKeys },
    { id: 'frame-selection', group: m.shortcutNodeGroup, label: m.shortcutFrameSelectionLabel, labelEn: en.shortcutFrameSelectionLabel, keys: m.shortcutFrameSelectionKeys, keysEn: en.shortcutFrameSelectionKeys },
    { id: 'suspend-snap', group: m.shortcutNodeGroup, label: m.shortcutSuspendSnapLabel, labelEn: en.shortcutSuspendSnapLabel, keys: m.shortcutSuspendSnapKeys, keysEn: en.shortcutSuspendSnapKeys },
    { id: 'preview', group: m.shortcutNodeGroup, label: m.shortcutPreviewLabel, labelEn: en.shortcutPreviewLabel, keys: m.shortcutPreviewKeys, keysEn: en.shortcutPreviewKeys, common: true },
    { id: 'versions', group: m.shortcutNodeGroup, label: m.shortcutVersionsLabel, labelEn: en.shortcutVersionsLabel, keys: m.shortcutVersionsKeys, keysEn: en.shortcutVersionsKeys },
    { id: 'save-text', group: m.shortcutNodeGroup, label: m.shortcutSaveTextLabel, labelEn: en.shortcutSaveTextLabel, keys: m.shortcutSaveTextKeys, keysEn: en.shortcutSaveTextKeys },
    { id: 'preview-switch', group: m.shortcutNodeGroup, label: m.shortcutPreviewSwitchLabel, labelEn: en.shortcutPreviewSwitchLabel, keys: m.shortcutPreviewSwitchKeys, keysEn: en.shortcutPreviewSwitchKeys },
    { id: 'preview-zoom', group: m.shortcutNodeGroup, label: m.shortcutPreviewZoomLabel, labelEn: en.shortcutPreviewZoomLabel, keys: m.shortcutPreviewZoomKeys, keysEn: en.shortcutPreviewZoomKeys },
    { id: 'playback', group: m.shortcutNodeGroup, label: m.shortcutPlaybackLabel, labelEn: en.shortcutPlaybackLabel, keys: m.shortcutPlaybackKeys, keysEn: en.shortcutPlaybackKeys },
    { id: 'video-seek', group: m.shortcutNodeGroup, label: m.shortcutVideoSeekLabel, labelEn: en.shortcutVideoSeekLabel, keys: m.shortcutVideoSeekKeys, keysEn: en.shortcutVideoSeekKeys },
    { id: 'video-frame', group: m.shortcutNodeGroup, label: m.shortcutVideoFrameLabel, labelEn: en.shortcutVideoFrameLabel, keys: m.shortcutVideoFrameKeys, keysEn: en.shortcutVideoFrameKeys },
    { id: 'video-mute', group: m.shortcutNodeGroup, label: m.shortcutVideoMuteLabel, labelEn: en.shortcutVideoMuteLabel, keys: m.shortcutVideoMuteKeys, keysEn: en.shortcutVideoMuteKeys },
    { id: 'session-panel', group: m.shortcutSessionGroup, label: m.shortcutSessionPanelLabel, labelEn: en.shortcutSessionPanelLabel, keys: m.shortcutSessionPanelKeys, keysEn: en.shortcutSessionPanelKeys, common: true },
    { id: 'library', group: m.shortcutSessionGroup, label: m.shortcutLibraryLabel, labelEn: en.shortcutLibraryLabel, keys: m.shortcutLibraryKeys, keysEn: en.shortcutLibraryKeys },
    { id: 'send', group: m.shortcutSessionGroup, label: m.shortcutSendLabel, labelEn: en.shortcutSendLabel, keys: m.shortcutSendKeys, keysEn: en.shortcutSendKeys },
    { id: 'palette', group: m.shortcutViewGroup, label: m.shortcutPaletteLabel, labelEn: en.shortcutPaletteLabel, keys: m.shortcutPaletteKeys, keysEn: en.shortcutPaletteKeys },
    { id: 'board', group: m.shortcutViewGroup, label: m.shortcutBoardLabel, labelEn: en.shortcutBoardLabel, keys: m.shortcutBoardKeys, keysEn: en.shortcutBoardKeys, common: true },
    { id: 'settings', group: m.shortcutViewGroup, label: m.shortcutSettingsLabel, labelEn: en.shortcutSettingsLabel, keys: m.shortcutSettingsKeys, keysEn: en.shortcutSettingsKeys },
    { id: 'help', group: m.shortcutViewGroup, label: m.shortcutHelpLabel, labelEn: en.shortcutHelpLabel, keys: m.shortcutHelpKeys, keysEn: en.shortcutHelpKeys },
    { id: 'close', group: m.shortcutViewGroup, label: m.shortcutCloseLabel, labelEn: en.shortcutCloseLabel, keys: m.shortcutCloseKeys, keysEn: en.shortcutCloseKeys },
  ]
}

export const SHORTCUTS = shortcutsFor('zh-CN')

export type CanvasZoomKey = 'in' | 'out' | 'reset' | 'fit' | 'fitSelection'

/** RFC 0060: Mod with + - 0, and Shift with the 1 and 2 keys, which type other characters on most layouts */
export function canvasZoomKey(event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing'>): CanvasZoomKey | null {
  if (event.isComposing || event.altKey) return null
  if (event.metaKey !== event.ctrlKey) {
    // + takes Shift on most layouts, so Shift is not looked at
    if (event.key === '=' || event.key === '+') return 'in'
    if (event.key === '-' || event.key === '_') return 'out'
    return event.key === '0' && !event.shiftKey ? 'reset' : null
  }
  if (event.metaKey || !event.shiftKey) return null
  return event.code === 'Digit1' ? 'fit' : event.code === 'Digit2' ? 'fitSelection' : null
}

/** On screen and not under an editor, a dialog or a cloud project's frozen snapshot */
export const canvasVisible = (canvas: HTMLElement | null) => !!canvas && canvas.getClientRects().length > 0 && !canvas.closest('[inert]') && !appCovered()

/** The zoom keys while the canvas is on screen; text fields keep them, and the browser zooms the page there */
export function useCanvasZoomKeys(canvas: { readonly current: HTMLElement | null }, active: boolean, zoom: (key: CanvasZoomKey) => void) {
  const run = useRef(zoom)
  useEffect(() => { run.current = zoom })
  useEffect(() => {
    if (!active) return
    const keydown = (event: KeyboardEvent) => {
      const key = canvasZoomKey(event)
      if (!key || event.defaultPrevented || isEditing(event.target) || (event.target instanceof HTMLElement && event.target.isContentEditable) || !canvasVisible(canvas.current)) return
      event.preventDefault()
      run.current(key)
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [active, canvas])
}

const toolText: Record<string, ((locale: Locale, tool: CanvasTool) => Pick<Command, 'label' | 'keywords'>) | undefined> = {
  writing: locale => commandText(messages, 'importWriting', locale, commandSynonyms.importText),
  text: locale => commandText(messages, 'text', locale, commandSynonyms.text),
  script: locale => commandText(scriptMessages, 'createScript', locale, commandSynonyms.script),
  previz: locale => commandText(previzMessages, 'create', locale, commandSynonyms.previz),
  scene: locale => commandText(sceneMessages, 'create', locale, commandSynonyms.scene),
  timeline: locale => commandText(timelineMessages, 'timeline', locale, commandSynonyms.timeline),
  image: locale => commandText(messages, 'generateImage', locale, commandSynonyms.image),
  audio: locale => commandText(messages, 'generateAudio', locale, commandSynonyms.audio),
  video: locale => commandText(messages, 'generateVideo', locale, commandSynonyms.video),
  organize: locale => commandText(messages, 'organize', locale, commandSynonyms.organize),
  'organize-layouts': locale => commandText(pipelineMessages, 'more', locale, commandSynonyms.organize),
  working: locale => commandText(messages, 'showWorking', locale, commandSynonyms.working),
  upload: locale => commandText(messages, 'upload', locale, commandSynonyms.upload),
  'zoom-in': locale => commandText(messages, 'zoomInCanvas', locale, commandSynonyms.zoomIn),
  'zoom-out': locale => commandText(messages, 'zoomOutCanvas', locale, commandSynonyms.zoomOut),
  minimap: (locale, tool) => commandText(messages, tool.label === messagesFor(messages, locale).showMinimap ? 'showMinimap' : 'hideMinimap', locale, commandSynonyms.minimap),
  shortcuts: locale => commandText(messages, 'shortcuts', locale, commandSynonyms.shortcuts),
  // The host names its library; the synonyms carry the other language
  library: (_locale, tool) => ({ label: tool.label, keywords: commandSynonyms.library }),
}
const toolShortcuts: Record<string, string | undefined> = { 'zoom-in': 'Mod +', 'zoom-out': 'Mod -', shortcuts: '?' }

/** RFC 0060: the canvas as commands. Every one runs what its button or key already runs. */
export function canvasCommands({ tools, locale, visible, zoom, history, selection }: {
  tools: readonly CanvasTool[]; locale: Locale; visible(): boolean; zoom(key: CanvasZoomKey): void
  history: { undo(): void; redo(): void } | undefined
  /** `frame` is absent where the author cannot edit */
  selection: { count: number; duplicate(): void; delete(): void; frame?: (() => void) | undefined }
}): Command[] {
  const canvas = (id: string, text: Pick<Command, 'label' | 'keywords'>, run: () => void, options: { shortcut?: string | undefined; enabled?: boolean } = {}): Command =>
    ({ id: `canvas.${id}`, scope: 'canvas', ...text, ...(options.shortcut ? { shortcut: options.shortcut } : {}), enabled: () => (options.enabled ?? true) && visible(), run })
  const selected = selection.count > 0
  return [
    ...(history ? [
      canvas('undo', commandText(historyMessages, 'undo', locale, commandSynonyms.undo), () => history.undo(), { shortcut: 'Mod Z' }),
      canvas('redo', commandText(historyMessages, 'redo', locale, commandSynonyms.redo), () => history.redo(), { shortcut: 'Mod ⇧ Z' }),
    ] : []),
    ...tools.map(tool => canvas(tool.id, toolText[tool.id]?.(locale, tool) ?? { label: tool.label, keywords: '' }, tool.run, { shortcut: toolShortcuts[tool.id], enabled: !tool.disabled })),
    canvas('zoom-reset', commandText(messages, 'resetZoom', locale, commandSynonyms.zoomReset), () => zoom('reset'), { shortcut: 'Mod 0' }),
    canvas('fit', commandText(messages, 'fitCanvas', locale, commandSynonyms.fit), () => zoom('fit'), { shortcut: 'Shift 1' }),
    canvas('fit-selection', commandText(controlMessages, 'fitSelection', locale, commandSynonyms.fitSelection), () => zoom('fitSelection'), { shortcut: 'Shift 2', enabled: selected }),
    canvas('duplicate', commandText(messages, 'duplicate', locale, commandSynonyms.duplicate), selection.duplicate, { shortcut: 'Mod D', enabled: selected }),
    ...(selection.frame ? [canvas('frame-selection', commandText(messages, 'frameSelection', locale, commandSynonyms.frame), selection.frame, { shortcut: 'Mod G', enabled: selected })] : []),
    canvas('delete', commandText(messages, 'delete', locale, commandSynonyms.delete), selection.delete, { shortcut: 'Delete', enabled: selected }),
  ]
}

const KEYCAP = /^(?:[⌘⇧⌥⌃←→↑↓]+|Mod|Ctrl|Shift|Alt|Option|Cmd|Space|Enter|Esc|Escape|Tab|Delete|Backspace|Home|End|F\d{1,2}|[A-Z0-9+\-=?\\[\],.])$/

/** Draws the keys in a shortcut as keycaps and leaves gestures and separators as text, so the wording reads the same either way */
export function shortcutParts(keys: string): { text: string; key: boolean }[] {
  return keys.split(/(\s+)/).filter(Boolean).map(text => ({ text, key: KEYCAP.test(text) }))
}

function ShortcutKeys({ keys }: { keys: string }) {
  return <kbd>{shortcutParts(keys).map((part, index) => part.key ? <span key={index} className="vis-keycap">{part.text}</span> : part.text)}</kbd>
}

function ShortcutList({ shortcuts }: { shortcuts: readonly Shortcut[] }) {
  return <dl className="vis-shortcut-list">{shortcuts.map(shortcut => <div key={shortcut.id}><dt>{shortcut.label}</dt><dd><ShortcutKeys keys={formatShortcut(shortcut.keys)} /></dd></div>)}</dl>
}

export function EmptyShortcuts() {
  const m = useMessages(controlMessages)
  const { locale } = useLocale()
  return <section className="vis-empty-shortcuts" aria-label={m.canvasShortcuts} style={{ pointerEvents: 'none' }}>
    <h2>{m.canvasShortcuts}</h2>
    <p>{m.dropMediaHint}</p>
    <ShortcutList shortcuts={shortcutsFor(locale).filter(shortcut => shortcut.common)} />
    <p>{m.allShortcutsHint}</p>
  </section>
}

/** Mount on opening; the canvas restores focus after closing. */
export function ShortcutDialog({ onClose, onRestoreFocus }: { onClose(): void; onRestoreFocus(): void }) {
  const m = useMessages(controlMessages)
  const { locale } = useLocale()
  const shortcuts = shortcutsFor(locale)
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => { dialog.close(); onRestoreFocus() }
  }, [])
  return <dialog ref={ref} className="vis-dialog vis-shortcut-dialog" aria-labelledby={titleId} onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose() }} onKeyDown={event => event.stopPropagation()} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <header className="vis-dialog-header"><h2 id={titleId}>{m.canvasShortcuts}</h2><IconButton type="button" label={m.closeShortcuts} onClick={onClose}><CloseIcon /></IconButton></header>
    <div className="vis-dialog-body vis-shortcut-groups">{[m.shortcutCanvasGroup, m.shortcutNodeGroup, m.shortcutSessionGroup, m.shortcutViewGroup].map(group => <section key={group}><h3>{group}</h3><ShortcutList shortcuts={shortcuts.filter(shortcut => shortcut.group === group)} /></section>)}</div>
  </dialog>
}
