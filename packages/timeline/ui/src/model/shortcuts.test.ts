import { describe, expect, it, vi } from 'vitest'
import { applyTransport, clipboardAction, editCommand, focusEditor, isTextEntry, markerShortcut, rangeAction, sourceMonitorOwns, transportAction, trimToolKey, type TransportClock } from './shortcuts'
import type { MonitorRate } from './monitor-rate'

// A stand-in element: matches() decides which selector parts it satisfies, the way Element.closest would
const element = (matches: (part: string) => boolean, isContentEditable = false) => ({
  isContentEditable,
  closest: (selector: string) => selector.split(/,\s*/).some(matches) ? {} : null,
})
const input = (type = 'text') => element(part => part.startsWith('input') && !part.includes(`[type="${type}"]`))
const textarea = element(part => part === 'textarea')
const editable = element(() => false, true)
const insideEditable = element(part => part.startsWith('[contenteditable]'))
const plainButton = element(() => false)

describe('timeline focus guard', () => {
  it('treats inputs, textareas, selects and contenteditable as text entry', () => {
    expect(isTextEntry(input())).toBe(true)
    expect(isTextEntry(input('number'))).toBe(true)
    expect(isTextEntry(textarea)).toBe(true)
    expect(isTextEntry(element(part => part === 'select'))).toBe(true)
    expect(isTextEntry(editable)).toBe(true)
    expect(isTextEntry(insideEditable)).toBe(true)
    expect(isTextEntry(element(part => part === '[role="textbox"]'))).toBe(true)
  })
  it('lets shortcuts through from sliders, buttons and the editor itself', () => {
    expect(isTextEntry(input('range'))).toBe(false)
    expect(isTextEntry(input('checkbox'))).toBe(false)
    expect(isTextEntry(plainButton)).toBe(false)
    expect(isTextEntry(null)).toBe(false)
  })
})

describe('transport keys', () => {
  it('steps one frame with comma and period, one second with Shift', () => {
    expect(transportAction({ key: ',', code: 'Comma' }, 25)).toEqual({ kind: 'step', deltaMs: -40 })
    expect(transportAction({ key: '.', code: 'Period' }, 25)).toEqual({ kind: 'step', deltaMs: 40 })
    expect(transportAction({ key: '<', code: 'Comma', shiftKey: true }, 25)).toEqual({ kind: 'step', deltaMs: -1000 })
    expect(transportAction({ key: '>', code: 'Period', shiftKey: true }, 25)).toEqual({ kind: 'step', deltaMs: 1000 })
  })
  it('keeps the arrow keys and Space', () => {
    expect(transportAction({ key: 'ArrowLeft' }, 30)).toEqual({ kind: 'step', deltaMs: -1000 / 30 })
    expect(transportAction({ key: 'ArrowRight', shiftKey: true }, 30)).toEqual({ kind: 'step', deltaMs: 1000 })
    expect(transportAction({ key: ' ', code: 'Space' }, 30)).toEqual({ kind: 'toggle' })
  })
  it('maps J to rewind, K to pause and L to shuttle, in either case; J and K return to 1x', () => {
    expect(transportAction({ key: 'j' }, 30)).toEqual({ kind: 'step', deltaMs: -1000, resetRate: true })
    expect(transportAction({ key: 'K' }, 30)).toEqual({ kind: 'pause', resetRate: true })
    expect(transportAction({ key: 'l' }, 30)).toEqual({ kind: 'shuttle' })
    // Frame and second steps keep the chosen monitoring rate
    expect(transportAction({ key: 'ArrowLeft', shiftKey: true }, 30)).not.toHaveProperty('resetRate')
  })
  it('leaves modified keys and other letters to the browser and other handlers', () => {
    expect(transportAction({ key: ',', metaKey: true }, 30)).toBeNull()
    expect(transportAction({ key: 'l', ctrlKey: true }, 30)).toBeNull()
    expect(transportAction({ key: 'j', altKey: true }, 30)).toBeNull()
    expect(transportAction({ key: 's' }, 30)).toBeNull()
  })
})

function fakeClock(playing = false, rate: MonitorRate = 1, position = 5000) {
  const state = { playing, rate, position, log: [] as string[] }
  const clock: TransportClock = {
    now: () => state.position,
    playing: () => state.playing,
    play: () => { state.playing = true; state.log.push('play') },
    pause: () => { state.playing = false; state.log.push('pause') },
    seek: ms => { state.position = ms; state.log.push(`seek:${ms}`) },
    rate: () => state.rate,
    setRate: next => { state.rate = next; state.log.push(`rate:${next}`) },
  }
  return { clock, state }
}

describe('issue #35 J/K/L shuttle with a monitoring rate', () => {
  const press = (clock: TransportClock, key: string) => applyTransport(clock, transportAction({ key }, 30)!)
  it('L from pause plays at 1x even after another speed was picked', () => {
    const { clock, state } = fakeClock(false, 2)
    press(clock, 'l')
    expect(state).toMatchObject({ playing: true, rate: 1 })
  })
  it('L while playing steps 1x -> 2x -> 4x and stays at 4x', () => {
    const { clock, state } = fakeClock(true, 1)
    const rates = [1, 2, 3].map(() => { press(clock, 'l'); return state.rate })
    expect(rates).toEqual([2, 4, 4])
    expect(state.playing).toBe(true)
  })
  it('F2: K pauses and resets to 1x; J also rewinds one second', () => {
    const { clock, state } = fakeClock(true, 4)
    press(clock, 'k')
    expect(state).toMatchObject({ playing: false, rate: 1, position: 5000 })
    state.rate = 2
    press(clock, 'j')
    expect(state).toMatchObject({ playing: false, rate: 1, position: 4000 })
  })
  it('Space and frame steps keep the monitoring rate', () => {
    const { clock, state } = fakeClock(false, 1.5)
    press(clock, ' ')
    expect(state).toMatchObject({ playing: true, rate: 1.5 })
    press(clock, '.')
    expect(state).toMatchObject({ playing: false, rate: 1.5 })
  })
})

describe('issue #35 In/Out keys', () => {
  it('maps I, O and Alt+X by physical key, leaving other modifiers alone', () => {
    expect(rangeAction({ key: 'i' })).toBe('in')
    expect(rangeAction({ key: 'O' })).toBe('out')
    expect(rangeAction({ key: '≈', code: 'KeyX', altKey: true })).toBe('clear')
    expect(rangeAction({ key: 'x', code: 'KeyX' })).toBeNull()
    expect(rangeAction({ key: 'i', metaKey: true })).toBeNull()
    expect(rangeAction({ key: 'o', ctrlKey: true })).toBeNull()
    expect(rangeAction({ key: 'I', shiftKey: true })).toBeNull()
    expect(rangeAction({ key: 'x', code: 'KeyX', altKey: true, shiftKey: true })).toBeNull()
  })
  it('never fire inside text entry: the editor checks isTextEntry first', () => {
    // The guard the editor applies before rangeAction; typing i/o/x in fields stays text
    expect(isTextEntry(input())).toBe(true)
    expect(isTextEntry(textarea)).toBe(true)
    expect(isTextEntry(editable)).toBe(true)
  })
})

describe('refocusing the editor after a notice action', () => {
  it('finds the editor root before the clicked button unmounts and focuses it without scrolling', () => {
    const root = { focus: vi.fn() }
    const button = { closest: vi.fn((selector: string) => selector === '.vis-tl-editor' ? root : null) }
    const refocus = focusEditor(button)
    button.closest.mockReturnValue(null)
    refocus()
    expect(root.focus).toHaveBeenCalledWith({ preventScroll: true })
  })
  it('does nothing outside an editor', () => {
    expect(() => focusEditor(null)()).not.toThrow()
  })
})

describe('clipboard keys', () => {
  it('copies and pastes clips with Cmd or Ctrl and nothing else held', () => {
    expect(clipboardAction({ key: 'c', metaKey: true, target: plainButton }, '')).toBe('copy')
    expect(clipboardAction({ key: 'V', ctrlKey: true, target: plainButton }, '')).toBe('paste')
    expect(clipboardAction({ key: 'c', target: plainButton }, '')).toBeNull()
    expect(clipboardAction({ key: 'v', metaKey: true, shiftKey: true, target: plainButton }, '')).toBeNull()
    expect(clipboardAction({ key: 'c', ctrlKey: true, altKey: true, target: plainButton }, '')).toBeNull()
    expect(clipboardAction({ key: 'x', metaKey: true, target: plainButton }, '')).toBeNull()
  })
  it('leaves native copy and paste to text fields and selected page text', () => {
    expect(clipboardAction({ key: 'c', metaKey: true, target: input() }, '')).toBeNull()
    expect(clipboardAction({ key: 'v', metaKey: true, target: textarea }, '')).toBeNull()
    expect(clipboardAction({ key: 'v', ctrlKey: true, target: editable }, '')).toBeNull()
    expect(clipboardAction({ key: 'c', metaKey: true, target: plainButton }, 'Copied 1 clip')).toBeNull()
    expect(clipboardAction({ key: 'v', metaKey: true, target: plainButton }, 'selected label')).toBeNull()
    // Sliders take no text, so the timeline still owns the key there
    expect(clipboardAction({ key: 'c', metaKey: true, target: input('range') }, '')).toBe('copy')
  })
})

describe('RFC 0058 2.1 edit commands and trim tools', () => {
  it('maps W, D, ; and \' to the three-point and range commands', () => {
    expect(editCommand({ key: 'w' })).toBe('insert')
    expect(editCommand({ key: 'D' })).toBe('overwrite')
    expect(editCommand({ key: ';', code: 'Semicolon' })).toBe('lift')
    expect(editCommand({ key: "'", code: 'Quote' })).toBe('extract')
  })
  it('maps V, N, Y and U to the tools', () => {
    expect(['v', 'N', 'y', 'u', 's'].map(key => trimToolKey({ key }))).toEqual(['select', 'roll', 'slip', 'slide', null])
  })
  it('leaves modified keys alone: Cmd+D duplicates, Cmd+V pastes, Shift+; is a colon', () => {
    for (const modifier of ['metaKey', 'ctrlKey', 'altKey', 'shiftKey'] as const) {
      for (const key of ['w', 'd', ';', "'"]) expect(editCommand({ key, [modifier]: true })).toBeNull()
      for (const key of ['v', 'n', 'y', 'u']) expect(trimToolKey({ key, [modifier]: true })).toBeNull()
    }
  })
  it('never fires while typing', () => {
    for (const target of [input(), textarea, editable]) {
      expect(editCommand({ key: 'w', target })).toBeNull()
      expect(trimToolKey({ key: 'v', target })).toBeNull()
    }
    expect(editCommand({ key: 'w', target: input('range') })).toBe('insert')
  })
  it('follows the physical punctuation keys without taking a letter or a frame step', () => {
    // German: the Semicolon key types an umlaut, Quote another one
    expect(editCommand({ key: '\u00f6', code: 'Semicolon' })).toBe('lift')
    expect(editCommand({ key: 'Dead', code: 'Quote' })).toBe('extract')
    // AZERTY: Semicolon types M, the marker key, and ; sits on Comma, which steps a frame
    expect(editCommand({ key: 'm', code: 'Semicolon' })).toBeNull()
    expect(markerShortcut({ key: 'm', code: 'Semicolon' })).toBe(true)
    expect(editCommand({ key: ';', code: 'Comma' })).toBeNull()
  })
  it('gives no key to two owners: transport, range and marker keys stay free', () => {
    for (const key of [' ', 'j', 'k', 'l', ',', '.', 'i', 'o', 'm', 's', 'ArrowLeft', 'Delete']) {
      expect(editCommand({ key })).toBeNull()
      expect(trimToolKey({ key })).toBeNull()
    }
  })
})

describe('RFC 0058 2.1 source monitor keys', () => {
  const inside = element(part => part === '.vis-tl-source-monitor')
  it('keeps every key pressed in the source monitor from the timeline, except W, D, undo and redo', () => {
    for (const key of ['s', 'm', 'Delete', 'Backspace', ' ', 'j', 'i', 'o', 'v', 'n', ';', "'", 'Escape', 'ArrowLeft']) expect(sourceMonitorOwns({ key, target: inside }), key).toBe(true)
    expect(sourceMonitorOwns({ key: 'w', target: inside })).toBe(false)
    expect(sourceMonitorOwns({ key: 'D', target: inside })).toBe(false)
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) for (const shiftKey of [false, true]) expect(sourceMonitorOwns({ key: shiftKey ? 'Z' : 'z', shiftKey, ...modifier, target: inside })).toBe(false)
    // A bare Z means nothing on the timeline; duplicate and nudges are edits of its selection, not of the source
    expect(sourceMonitorOwns({ key: 'z', target: inside })).toBe(true)
    expect(sourceMonitorOwns({ key: 'd', metaKey: true, target: inside })).toBe(true)
    expect(sourceMonitorOwns({ key: 'ArrowRight', altKey: true, target: inside })).toBe(true)
  })
  it('owns nothing elsewhere', () => {
    expect(sourceMonitorOwns({ key: 's', target: plainButton })).toBe(false)
    expect(sourceMonitorOwns({ key: 's', target: null })).toBe(false)
  })
})
