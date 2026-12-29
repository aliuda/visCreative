import type { InputHTMLAttributes } from 'react'

/** An on/off control whose change applies at once. A value that waits for a Save button stays an ordinary checkbox. */
export function Switch({ className = '', ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'role'>) {
  return <input {...props} type="checkbox" role="switch" className={`vis-switch${className ? ` ${className}` : ''}`} />
}
