import { defineMessages } from '@vis/ui-kit'

const onMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

/** The shortcuts as this platform writes them, and as aria-keyshortcuts wants them */
export const historyKeys = (mac = onMac()) => mac
  ? { undo: '⌘Z', redo: '⌘⇧Z', undoAria: 'Meta+Z', redoAria: 'Meta+Shift+Z' }
  : { undo: 'Ctrl+Z', redo: 'Ctrl+Shift+Z', undoAria: 'Control+Z', redoAria: 'Control+Shift+Z' }

export const historyMessages = defineMessages({
  history: '剪辑历史',
  undo: '撤销',
  redo: '重做',
  undoTitle: (keys: string) => `撤销（${keys}）`,
  redoTitle: (keys: string) => `重做（${keys}）`,
}, {
  history: 'Timeline history',
  undo: 'Undo',
  redo: 'Redo',
  undoTitle: (keys: string) => `Undo (${keys})`,
  redoTitle: (keys: string) => `Redo (${keys})`,
})
