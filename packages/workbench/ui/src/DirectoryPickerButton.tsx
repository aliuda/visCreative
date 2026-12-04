import { useState } from 'react'

export function DirectoryPickerButton({ label, busyLabel, disabled, onPick }: {
  label: string
  busyLabel: string
  disabled: boolean
  onPick(): Promise<void>
}) {
  const [picking, setPicking] = useState(false)
  const choose = async () => {
    setPicking(true)
    try { await onPick() }
    finally { setPicking(false) }
  }
  return <button type="button" className="vis-directory-picker-button" aria-busy={picking} disabled={disabled || picking} onClick={() => void choose()}>
    <span aria-hidden={picking}>{label}</span>
    <span aria-hidden={!picking}>{busyLabel}</span>
  </button>
}
