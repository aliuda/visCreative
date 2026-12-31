import { skillKey } from '@vis/protocol'
import { forwardRef, type KeyboardEvent, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import {
  SKILL_SENTINEL,
  type ComposerSegment,
  normalizeSegments,
  reconcileExternalText,
  reconcileSelectedSkills,
  removeSkillSegment,
  replaceLinearRange,
  segmentsToLinear,
  segmentsToPlainText,
  segmentsToSendText,
} from './composerModel'
import type { SkillOption } from './WorkspaceDialog'

export type ComposerInputState = {
  segments: ComposerSegment[]
  linear: string
  caret: number
  plainText: string
  sendText: string
}

export type ComposerInputHandle = {
  element: HTMLDivElement | null
  focus(): void
  getState(): ComposerInputState
  replaceRange(start: number, end: number, replacement: readonly ComposerSegment[]): ComposerInputState
  insertSkill(skill: SkillOption, range?: { start: number; end: number } | null): ComposerInputState
  setCaret(offset: number): void
}

type ComposerInputProps = {
  sessionId: string | null
  text: string
  selectedSkills: readonly SkillOption[]
  disabled: boolean
  ariaLabel: string
  placeholder: string
  ariaControls?: string | undefined
  removeSkillLabel(name: string): string
  skillUnavailableLabel: string
  onTextChange(text: string): void
  onRemoveSkill(name: string): void
  onCaretChange(linear: string, caret: number, caretOnly: boolean): void
  onPickerKeyDown(event: KeyboardEvent<HTMLElement>): boolean
  onSend(): void
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function createSvg(width: number, height: number, paths: string[], strokeWidth: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(width))
  svg.setAttribute('height', String(height))
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', String(strokeWidth))
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }
  return svg
}

function createSkillChipElement(
  name: string,
  skill: SkillOption | undefined,
  removeLabel: string,
  unavailableLabel: string,
  disabled: boolean,
): HTMLSpanElement {
  const resolvedName = skill?.name ?? name
  const chip = document.createElement('span')
  chip.className = `vis-skill-chip${skill?.missing ? ' is-missing' : ''}`
  chip.contentEditable = 'false'
  chip.tabIndex = disabled ? -1 : -1
  chip.dataset.skillName = resolvedName
  chip.title = skill?.missing ? unavailableLabel : skill?.path ?? resolvedName

  chip.appendChild(createSvg(12, 12, ['M8 3.5C6 2 3.5 2 1.5 2.5v10C4 12 6 12.5 8 14c2-1.5 4-2 6.5-1.5v-10C12.5 2 10 2 8 3.5Zm0 0V14'], 1.3))

  const nameSpan = document.createElement('span')
  nameSpan.className = 'vis-skill-chip-name'
  nameSpan.textContent = resolvedName
  chip.appendChild(nameSpan)

  if (skill?.missing) {
    const note = document.createElement('span')
    note.className = 'vis-skill-chip-note'
    note.textContent = unavailableLabel
    chip.appendChild(note)
  }

  const removeButton = document.createElement('button')
  removeButton.type = 'button'
  removeButton.className = 'vis-icon-button vis-skill-chip-remove'
  removeButton.setAttribute('aria-label', removeLabel)
  removeButton.title = removeLabel
  removeButton.disabled = disabled
  removeButton.appendChild(createSvg(9, 9, ['M4 4l8 8M12 4l-8 8'], 1.6))
  chip.appendChild(removeButton)
  return chip
}

function syncChipElement(
  chip: HTMLElement,
  skill: SkillOption | undefined,
  removeLabel: string,
  unavailableLabel: string,
  disabled: boolean,
) {
  const resolvedName = skill?.name ?? chip.dataset.skillName ?? ''
  chip.dataset.skillName = resolvedName
  chip.classList.toggle('is-missing', Boolean(skill?.missing))
  chip.title = skill?.missing ? unavailableLabel : skill?.path ?? resolvedName
  const nameEl = chip.querySelector<HTMLElement>('.vis-skill-chip-name')
  if (nameEl && nameEl.textContent !== resolvedName) nameEl.textContent = resolvedName
  const noteEl = chip.querySelector<HTMLElement>('.vis-skill-chip-note')
  const removeBtn = chip.querySelector<HTMLButtonElement>('button.vis-skill-chip-remove')
  if (skill?.missing) {
    if (noteEl) {
      if (noteEl.textContent !== unavailableLabel) noteEl.textContent = unavailableLabel
    } else {
      const note = document.createElement('span')
      note.className = 'vis-skill-chip-note'
      note.textContent = unavailableLabel
      chip.insertBefore(note, removeBtn)
    }
  } else if (noteEl) {
    noteEl.remove()
  }
  if (removeBtn) {
    removeBtn.setAttribute('aria-label', removeLabel)
    removeBtn.title = removeLabel
    removeBtn.disabled = disabled
  }
}

function isBlockElement(node: Node): node is HTMLElement {
  return node instanceof HTMLElement && (node.tagName === 'DIV' || node.tagName === 'P')
}

function isSkillChip(node: Node): node is HTMLElement {
  return node instanceof HTMLElement && node.classList.contains('vis-skill-chip') && typeof node.dataset.skillName === 'string'
}

function isSentinelBr(node: Node): boolean {
  return node instanceof HTMLBRElement && node.dataset.composerSentinel === 'true'
}

function readDomSegments(root: HTMLElement): ComposerSegment[] {
  const segments: ComposerSegment[] = []
  const pushText = (text: string) => {
    const cleaned = text.replace(/\u200B/g, '')
    if (!cleaned) return
    const prev = segments.at(-1)
    if (prev?.kind === 'text') prev.text += cleaned
    else segments.push({ kind: 'text', text: cleaned })
  }
  const walk = (parent: Node) => {
    const children = [...parent.childNodes]
    children.forEach((child, index) => {
      if (child.nodeType === Node.TEXT_NODE) {
        pushText(child.textContent ?? '')
      } else if (isSkillChip(child)) {
        segments.push({ kind: 'skill', name: child.dataset.skillName! })
      } else if (child instanceof HTMLBRElement) {
        if (isSentinelBr(child)) return
        // Browser-inserted placeholder <br> inside an otherwise empty block does not add a second newline
        if (parent !== root && children.length === 1 && isBlockElement(parent)) return
        pushText('\n')
      } else if (isBlockElement(child)) {
        if (index > 0 || segments.length > 0) pushText('\n')
        walk(child)
      } else if (child instanceof HTMLElement) {
        walk(child)
      }
    })
  }
  walk(root)
  return normalizeSegments(segments)
}

function linearLengthOf(node: Node, root: HTMLElement): number {
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').replace(/\u200B/g, '').length
  if (isSkillChip(node)) return 1
  if (node instanceof HTMLBRElement) {
    if (isSentinelBr(node)) return 0
    const parent = node.parentNode
    if (parent && parent !== root && parent.childNodes.length === 1 && isBlockElement(parent)) return 0
    return 1
  }
  let total = 0
  const children = [...node.childNodes]
  children.forEach((child, index) => {
    if (isBlockElement(child) && (index > 0 || total > 0)) total += 1
    total += linearLengthOf(child, root)
  })
  return total
}

function linearOffsetAt(root: HTMLElement, targetNode: Node, targetOffset: number): number | null {
  if (!root.contains(targetNode) && targetNode !== root) return null
  let offset = 0
  let found = false
  const walk = (parent: Node) => {
    if (parent === targetNode) {
      if (parent.nodeType === Node.TEXT_NODE) {
        offset += (parent.textContent ?? '').slice(0, targetOffset).replace(/\u200B/g, '').length
      } else {
        const children = [...parent.childNodes]
        for (let i = 0; i < Math.min(targetOffset, children.length); i++) {
          const child = children[i]!
          if (isBlockElement(child) && (i > 0 || offset > 0)) offset += 1
          offset += linearLengthOf(child, root)
        }
      }
      found = true
      return
    }
    const children = [...parent.childNodes]
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!
      if (isBlockElement(child) && (i > 0 || offset > 0)) offset += 1
      if (child === targetNode || child.contains(targetNode)) {
        if (isSkillChip(child)) {
          offset += targetOffset > 0 ? 1 : 0
          found = true
          return
        }
        walk(child)
        return
      }
      offset += linearLengthOf(child, root)
    }
  }
  walk(root)
  return found ? offset : null
}

function readSelectionOffsets(root: HTMLElement): { start: number; end: number; collapsed: boolean } | null {
  const selection = window.getSelection()
  if (!selection || !selection.rangeCount) return null
  const range = selection.getRangeAt(0)
  const start = linearOffsetAt(root, range.startContainer, range.startOffset)
  const end = linearOffsetAt(root, range.endContainer, range.endOffset)
  if (start === null || end === null) return null
  return { start: Math.min(start, end), end: Math.max(start, end), collapsed: range.collapsed }
}

function setSelectionOffset(root: HTMLElement, target: number) {
  const selection = window.getSelection()
  if (!selection) return
  const range = document.createRange()
  const children = [...root.childNodes].filter(child => !isSentinelBr(child))
  let offset = 0
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!
    if (child.nodeType === Node.TEXT_NODE) {
      const len = (child.textContent ?? '').length
      if (target <= offset + len) {
        range.setStart(child, Math.max(0, target - offset))
        range.collapse(true)
        selection.removeAllRanges()
        selection.addRange(range)
        return
      }
      offset += len
    } else if (isSkillChip(child) || child instanceof HTMLBRElement) {
      if (target <= offset) {
        range.setStart(root, i)
        range.collapse(true)
        selection.removeAllRanges()
        selection.addRange(range)
        return
      }
      offset += 1
      if (target === offset) {
        const next = children[i + 1]
        if (next && next.nodeType === Node.TEXT_NODE) range.setStart(next, 0)
        else range.setStart(root, i + 1)
        range.collapse(true)
        selection.removeAllRanges()
        selection.addRange(range)
        return
      }
    }
  }
  range.setStart(root, children.length)
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
}

function renderDom(
  root: HTMLElement,
  segments: readonly ComposerSegment[],
  skillsByKey: ReadonlyMap<string, SkillOption>,
  removeSkillLabel: (name: string) => string,
  skillUnavailableLabel: string,
  disabled: boolean,
) {
  root.replaceChildren()
  let endsWithNewline = false
  for (const seg of segments) {
    if (seg.kind === 'skill') {
      const skill = skillsByKey.get(skillKey(seg.name))
      const resolvedName = skill?.name ?? seg.name
      root.appendChild(createSkillChipElement(resolvedName, skill, removeSkillLabel(resolvedName), skillUnavailableLabel, disabled))
      endsWithNewline = false
    } else if (seg.text) {
      root.appendChild(document.createTextNode(seg.text))
      endsWithNewline = seg.text.endsWith('\n')
    }
  }
  if (endsWithNewline) {
    const sentinel = document.createElement('br')
    sentinel.dataset.composerSentinel = 'true'
    root.appendChild(sentinel)
  }
  root.classList.toggle('is-empty', segments.length === 0)
}

export const ComposerInput = forwardRef<ComposerInputHandle, ComposerInputProps>(function ComposerInput(p, ref) {
  const editorRef = useRef<HTMLDivElement>(null)
  const segmentsRef = useRef<ComposerSegment[]>([])
  const segmentsBySession = useRef<Map<string, ComposerSegment[]>>(new Map())
  const lastSessionId = useRef<string | null>(p.sessionId)
  const savedCaret = useRef<number>(0)
  const composing = useRef(false)
  const lastReportedText = useRef<string | null>(null)

  const skillsByKey = new Map<string, SkillOption>()
  for (const skill of p.selectedSkills) {
    const key = skillKey(skill.name)
    if (!skillsByKey.has(key)) skillsByKey.set(key, skill)
  }

  const buildState = useCallback((segments: ComposerSegment[], caret: number): ComposerInputState => ({
    segments,
    linear: segmentsToLinear(segments),
    caret,
    plainText: segmentsToPlainText(segments),
    sendText: segmentsToSendText(segments),
  }), [])

  const applySegments = useCallback((next: ComposerSegment[], nextCaret: number, focus = false, extraSkill?: SkillOption): ComposerInputState => {
    const normalized = normalizeSegments(next)
    segmentsRef.current = normalized
    if (p.sessionId) segmentsBySession.current.set(p.sessionId, normalized)
    const root = editorRef.current
    if (root) {
      const mergedSkills = extraSkill ? new Map([...skillsByKey, [skillKey(extraSkill.name), extraSkill]]) : skillsByKey
      renderDom(root, normalized, mergedSkills, p.removeSkillLabel, p.skillUnavailableLabel, p.disabled)
      const clamped = Math.max(0, Math.min(nextCaret, segmentsToLinear(normalized).length))
      savedCaret.current = clamped
      if (focus || document.activeElement === root) {
        if (focus) root.focus()
        setSelectionOffset(root, clamped)
      }
    }
    const plain = segmentsToPlainText(normalized)
    lastReportedText.current = plain
    if (plain !== p.text) p.onTextChange(plain)
    const state = buildState(normalized, savedCaret.current)
    return state
  }, [p.sessionId, p.text, p.onTextChange, p.removeSkillLabel, p.skillUnavailableLabel, p.disabled, skillsByKey, buildState])

  // Reconcile session switches, external text updates, and external skill metadata updates
  useLayoutEffect(() => {
    const root = editorRef.current
    if (!root) return
    const switchedSession = lastSessionId.current !== p.sessionId
    if (switchedSession) {
      if (lastSessionId.current) segmentsBySession.current.set(lastSessionId.current, segmentsRef.current)
      lastSessionId.current = p.sessionId
      segmentsRef.current = (p.sessionId ? segmentsBySession.current.get(p.sessionId) : undefined) ?? []
    }

    const selectedNames = p.selectedSkills.map(skill => skill.name)
    let next = reconcileSelectedSkills(segmentsRef.current, selectedNames)
    if (switchedSession || p.text !== lastReportedText.current) {
      next = reconcileExternalText(next, p.text)
      lastReportedText.current = p.text
    }

    const sameStructure =
      !switchedSession &&
      next.length === segmentsRef.current.length &&
      next.every((seg, i) => {
        const prev = segmentsRef.current[i]
        return prev && prev.kind === seg.kind && (seg.kind === 'text' ? prev.kind === 'text' && prev.text === seg.text : prev.kind === 'skill' && skillKey(prev.name) === skillKey(seg.name))
      })

    segmentsRef.current = next
    if (p.sessionId) segmentsBySession.current.set(p.sessionId, next)

    if (sameStructure && root.childNodes.length === 0 === (next.length === 0)) {
      // Update chip metadata (path, missing status, spelling) in-place without disturbing caret or IME
      root.querySelectorAll<HTMLElement>('.vis-skill-chip').forEach(chip => {
        const name = chip.dataset.skillName ?? ''
        const skill = skillsByKey.get(skillKey(name))
        syncChipElement(chip, skill, p.removeSkillLabel(skill?.name ?? name), p.skillUnavailableLabel, p.disabled)
      })
      root.classList.toggle('is-empty', next.length === 0)
      return
    }

    const wasFocused = document.activeElement === root
    const prevSel = wasFocused ? readSelectionOffsets(root) : null
    renderDom(root, next, skillsByKey, p.removeSkillLabel, p.skillUnavailableLabel, p.disabled)
    const maxOffset = segmentsToLinear(next).length
    const restored = switchedSession ? maxOffset : Math.min(prevSel?.end ?? savedCaret.current, maxOffset)
    savedCaret.current = restored
    if (wasFocused) setSelectionOffset(root, restored)
  }, [p.sessionId, p.text, p.selectedSkills, p.disabled, p.removeSkillLabel, p.skillUnavailableLabel])

  const syncFromDom = useCallback((caretOnly = false) => {
    const root = editorRef.current
    if (!root) return
    const next = readDomSegments(root)
    const prevSkills = segmentsRef.current.filter((seg): seg is { kind: 'skill'; name: string } => seg.kind === 'skill')
    const nextKeys = new Set(next.filter((seg): seg is { kind: 'skill'; name: string } => seg.kind === 'skill').map(seg => skillKey(seg.name)))
    segmentsRef.current = next
    if (p.sessionId) segmentsBySession.current.set(p.sessionId, next)
    root.classList.toggle('is-empty', next.length === 0)

    for (const removed of prevSkills) {
      if (!nextKeys.has(skillKey(removed.name))) p.onRemoveSkill(removed.name)
    }

    const sel = readSelectionOffsets(root)
    const caret = sel ? sel.end : segmentsToLinear(next).length
    savedCaret.current = caret

    if (!caretOnly) {
      const plain = segmentsToPlainText(next)
      lastReportedText.current = plain
      if (plain !== p.text) p.onTextChange(plain)
    }

    if (!composing.current) p.onCaretChange(segmentsToLinear(next), caret, caretOnly)
  }, [p.sessionId, p.text, p.onTextChange, p.onRemoveSkill, p.onCaretChange])

  // Track caret moves from arrow keys and clicks inside the editor so @ and / pickers stay accurate
  useEffect(() => {
    const onSelectionChange = () => {
      const root = editorRef.current
      if (!root || composing.current) return
      const active = document.activeElement
      if (active !== root) return
      const sel = readSelectionOffsets(root)
      if (!sel) return
      savedCaret.current = sel.end
      p.onCaretChange(segmentsToLinear(segmentsRef.current), sel.end, true)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => document.removeEventListener('selectionchange', onSelectionChange)
  }, [p.onCaretChange])

  const removeChipElement = useCallback((chip: HTMLElement) => {
    const root = editorRef.current
    const name = chip.dataset.skillName
    if (!root || !name) return
    const chipOffset = linearOffsetAt(root, chip, 0) ?? savedCaret.current
    const next = removeSkillSegment(segmentsRef.current, name)
    p.onRemoveSkill(name)
    applySegments(next, chipOffset, true)
    p.onCaretChange(segmentsToLinear(next), Math.min(chipOffset, segmentsToLinear(next).length), false)
  }, [applySegments, p.onRemoveSkill, p.onCaretChange])

  useImperativeHandle(ref, () => ({
    get element() { return editorRef.current },
    focus() {
      const root = editorRef.current
      if (!root) return
      root.focus()
      const maxOffset = segmentsToLinear(segmentsRef.current).length
      setSelectionOffset(root, Math.min(savedCaret.current, maxOffset))
    },
    getState() {
      const root = editorRef.current
      const sel = root ? readSelectionOffsets(root) : null
      const caret = sel ? sel.end : Math.min(savedCaret.current, segmentsToLinear(segmentsRef.current).length)
      return buildState(segmentsRef.current, caret)
    },
    replaceRange(start, end, replacement) {
      const { segments: next, caret } = replaceLinearRange(segmentsRef.current, start, end, replacement)
      return applySegments(next, caret, true)
    },
    setCaret(offset) {
      const root = editorRef.current
      if (!root) return
      const clamped = Math.max(0, Math.min(offset, segmentsToLinear(segmentsRef.current).length))
      savedCaret.current = clamped
      root.focus()
      setSelectionOffset(root, clamped)
    },
    insertSkill(skill, range) {
      const key = skillKey(skill.name)
      const current = segmentsRef.current
      const maxOffset = segmentsToLinear(current).length
      let start = range ? Math.max(0, Math.min(range.start, maxOffset)) : Math.max(0, Math.min(savedCaret.current, maxOffset))
      let end = range ? Math.max(start, Math.min(range.end, maxOffset)) : start
      // If this skill is already inline, move it cleanly to the newly chosen position
      const withoutDup: ComposerSegment[] = []
      let offset = 0
      for (const seg of current) {
        if (seg.kind === 'skill') {
          if (skillKey(seg.name) === key) {
            if (offset < start) start -= 1
            if (offset < end) end -= 1
          } else {
            withoutDup.push(seg)
          }
          offset += 1
        } else {
          withoutDup.push(seg)
          offset += seg.text.length
        }
      }
      const { segments: next, caret } = replaceLinearRange(withoutDup, start, end, [{ kind: 'skill', name: skill.name }])
      return applySegments(next, caret, true, skill)
    },
  }), [applySegments, buildState])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const root = editorRef.current
    if (!root || p.disabled) return

    // Keyboard deletion and arrow escape when an inline skill capsule itself is focused
    const focusedChip = document.activeElement instanceof HTMLElement && root.contains(document.activeElement)
      ? document.activeElement.closest<HTMLElement>('.vis-skill-chip')
      : null
    if (focusedChip) {
      if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault()
        event.stopPropagation()
        removeChipElement(focusedChip)
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        event.stopPropagation()
        const chipOffset = linearOffsetAt(root, focusedChip, 0) ?? 0
        const target = event.key === 'ArrowLeft' ? chipOffset : chipOffset + 1
        root.focus()
        setSelectionOffset(root, target)
        savedCaret.current = target
        p.onCaretChange(segmentsToLinear(segmentsRef.current), target, true)
        return
      }
      return
    }

    if (p.onPickerKeyDown(event)) return

    const composingNow = composing.current || event.nativeEvent.isComposing
    if (composingNow) return

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      p.onSend()
      return
    }

    if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault()
      const sel = readSelectionOffsets(root)
      const start = sel?.start ?? savedCaret.current
      const end = sel?.end ?? savedCaret.current
      const { segments: next, caret } = replaceLinearRange(segmentsRef.current, start, end, [{ kind: 'text', text: '\n' }])
      applySegments(next, caret, true)
      p.onCaretChange(segmentsToLinear(next), caret, false)
      return
    }

    if ((event.key === 'Backspace' || event.key === 'Delete') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const sel = readSelectionOffsets(root)
      if (!sel || !sel.collapsed) return
      const linear = segmentsToLinear(segmentsRef.current)
      let targetIndex = event.key === 'Backspace' ? sel.start - 1 : sel.start
      // When the message has no text yet and the caret sits right after the trailing capsule, Delete also removes it
      if (event.key === 'Delete' && targetIndex === linear.length && !segmentsToPlainText(segmentsRef.current).length && linear[targetIndex - 1] === SKILL_SENTINEL) {
        targetIndex -= 1
      }
      if (targetIndex >= 0 && targetIndex < linear.length && linear[targetIndex] === SKILL_SENTINEL) {
        event.preventDefault()
        // Ignore held-key repeats so erasing adjacent text never accidentally eats an inline skill capsule
        if (event.repeat) return
        const { segments: next, caret } = replaceLinearRange(segmentsRef.current, targetIndex, targetIndex + 1, [])
        const prevSkills = segmentsRef.current.filter((seg): seg is { kind: 'skill'; name: string } => seg.kind === 'skill')
        const nextKeys = new Set(next.filter((seg): seg is { kind: 'skill'; name: string } => seg.kind === 'skill').map(seg => skillKey(seg.name)))
        for (const removed of prevSkills) {
          if (!nextKeys.has(skillKey(removed.name))) p.onRemoveSkill(removed.name)
        }
        applySegments(next, caret, true)
        p.onCaretChange(segmentsToLinear(next), caret, false)
      }
    }
  }

  return (
    <div
      ref={editorRef}
      className="vis-composer-editor is-empty"
      role="textbox"
      aria-multiline="true"
      aria-label={p.ariaLabel}
      aria-placeholder={p.placeholder}
      aria-disabled={p.disabled ? 'true' : undefined}
      aria-controls={p.ariaControls}
      data-placeholder={p.placeholder}
      contentEditable={!p.disabled}
      suppressContentEditableWarning
      spellCheck
      onInput={() => syncFromDom(false)}
      onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={() => { composing.current = false; syncFromDom(false) }}
      onKeyDown={onKeyDown}
      onPaste={event => {
        if (event.clipboardData.files.length) return
        event.preventDefault()
        const plain = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n')
        const root = editorRef.current
        if (!root || !plain) return
        const sel = readSelectionOffsets(root)
        const start = sel?.start ?? savedCaret.current
        const end = sel?.end ?? savedCaret.current
        const { segments: next, caret } = replaceLinearRange(segmentsRef.current, start, end, [{ kind: 'text', text: plain }])
        applySegments(next, caret, true)
        p.onCaretChange(segmentsToLinear(next), caret, false)
      }}
      onMouseDown={event => {
        const target = event.target as HTMLElement | null
        if (target?.closest('button.vis-skill-chip-remove')) {
          event.preventDefault()
          return
        }
        const chip = target?.closest<HTMLElement>('.vis-skill-chip')
        if (chip && !p.disabled) {
          event.preventDefault()
          chip.focus()
        }
      }}
      onClick={event => {
        const target = event.target as HTMLElement | null
        const removeBtn = target?.closest<HTMLButtonElement>('button.vis-skill-chip-remove')
        if (removeBtn) {
          event.preventDefault()
          event.stopPropagation()
          const chip = removeBtn.closest<HTMLElement>('.vis-skill-chip')
          if (chip && !p.disabled) removeChipElement(chip)
        }
      }}
    />
  )
})
