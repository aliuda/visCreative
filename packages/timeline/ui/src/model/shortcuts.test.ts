import { describe, expect, it, vi } from 'vitest'
import { applyTransport, clipboardAction, focusEditor, isTextEntry, rangeAction, transportAction, type TransportClock } from './shortcuts'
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
