type ModalRoot = Pick<Document, 'body' | 'querySelector'>

/**
 * Reports whether a modal dialog is open anywhere in the document: `onChange(true)` when the first opens and
 * `onChange(false)` once none is left, whether the last one closed or was removed while still open. Removal leaves the
 * `open` attribute alone (a script editor's portal unmounts its dialog), so while one is open the observer also watches
 * the tree; while none is, it watches only `open` attributes and costs nothing as cards mount and unmount.
 */
export function watchModalDialogs(root: ModalRoot, onChange: (open: boolean) => void): () => void {
  let open = false
  const observer = new MutationObserver(() => sync())
  // Observing the same target again replaces its options.
  const observe = () => observer.observe(root.body, { subtree: true, attributes: true, attributeFilter: ['open'], childList: open })
  function sync() {
    const now = root.querySelector('dialog:modal') !== null
    if (now === open) return
    open = now
    observe()
    onChange(open)
  }
  observe()
  sync()
  return () => observer.disconnect()
}
