import type { ComponentProps, ReactNode } from 'react'
import { useZoomTrackers } from './canvas-detail'
import { NodeTitle } from './NodeTitle'

/** The line above a card: its title on the left, generation state and version badge (`children`) on the right */
export function NodeLabel({ children, ...title }: Pick<ComponentProps<typeof NodeTitle>, 'view' | 'ordinal' | 'src' | 'onApply'> & { children?: ReactNode }) {
  const { label } = useZoomTrackers()
  return <div ref={label} className="vis-node-label">
    <NodeTitle {...title} />
    <span className="vis-node-label-end">{children}</span>
  </div>
}
