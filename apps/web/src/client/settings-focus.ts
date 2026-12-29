const CANDIDATES = 'a[href], button, input, select, textarea, summary, [tabindex]'

/** Whether Tab could land here now: enabled, shown, and not below a closed disclosure, a hidden page or an inert layer. */
export function isFocusable(element: HTMLElement): boolean {
  if (element.tabIndex < 0 || element.matches(':disabled') || element.closest('[inert]')) return false
  // Content of a closed <details> keeps its boxes in Chromium, so client rects alone would count it
  return typeof element.checkVisibility === 'function' ? element.checkVisibility({ visibilityProperty: true }) : element.getClientRects().length > 0
}
export const focusables = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(CANDIDATES)].filter(isFocusable)

/** Keeps Tab inside root. A focus that was lost, or sits on something Tab would not reach, starts again at the first control. */
export function wrapTab(event: { shiftKey: boolean; preventDefault(): void }, root: HTMLElement) {
  const controls = focusables(root)
  if (!controls.length) { event.preventDefault(); return }
  const first = controls[0]!
  const last = controls.at(-1)!
  const active = document.activeElement
  const outside = !(active instanceof HTMLElement) || active === root || !root.contains(active)
  if (outside || (event.shiftKey ? active === first : active === last)) {
    event.preventDefault()
    ;(event.shiftKey ? last : first).focus()
  }
}
