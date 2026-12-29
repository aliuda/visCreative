import { ChevronDownIcon } from '@vis/ui-kit'
import type { SelectHTMLAttributes } from 'react'

/** A native select with the shared chevron, which follows the text color where an image in the style sheet cannot. */
export function SettingsSelect({ children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <span className="settings-select"><select {...props}>{children}</select><ChevronDownIcon /></span>
}
