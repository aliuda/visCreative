import { useEffect, useRef } from 'react'

/** Saves what it can and says whether anything would still be lost if the window closed now. */
export type Saver = () => boolean | Promise<boolean>

const savers = new Set<Saver>()

export function registerSaver(save: Saver): () => void {
  savers.add(save)
  return () => { savers.delete(save) }
}

/** For components that hold input nobody else has: false, or a rejection, keeps an update from closing the window (RFC 0065). */
export function useSaver(save: Saver) {
  const latest = useRef(save)
  latest.current = save
  useEffect(() => registerSaver(() => latest.current()), [])
}

/** Goes on the root of an editor that has a saver of its own. "false" on a field inside it takes that field out again. */
export const SAVES_ITSELF = 'data-saves-itself'

const TEXT_FIELD = 'textarea, input:not([type]), input[type=text], input[type=url], input[type=email], input[type=tel]'

/**
 * The net under useSaver: text somebody typed that is still in its field and not what the field held before. A form that
 * nobody registered then keeps the window open, instead of losing its text. Searches hold nothing worth keeping.
 */
export function watchTypedText(root: Document = document) {
  // Held weakly: a form that is gone takes its fields and their text with it
  const before = new WeakMap<Element, string>()
  const remember = (event: Event) => {
    const field = event.target
    if (field instanceof Element && field.matches(TEXT_FIELD) && !before.has(field)) before.set(field, (field as HTMLInputElement).value)
  }
  // A field that gets the focus holds what it held before anybody typed
  root.addEventListener('focusin', remember, true)
  const stop = registerSaver(() => [...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(TEXT_FIELD)].every(field => !before.has(field) || field.value === before.get(field)
    || field.readOnly || ['searchbox', 'combobox'].includes(field.getAttribute('role') ?? '') || (field.closest(`[${SAVES_ITSELF}]`)?.getAttribute(SAVES_ITSELF) ?? 'false') !== 'false'))
  return () => { root.removeEventListener('focusin', remember, true); stop() }
}

/** Asks everybody, also after a refusal, so one unsaved field does not keep the others from saving. */
export async function saveEverything(): Promise<boolean> {
  const answers = await Promise.allSettled([...savers].map(async save => save()))
  return answers.every(answer => answer.status === 'fulfilled' && answer.value)
}
