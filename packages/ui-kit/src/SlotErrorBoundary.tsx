import { Component, type ReactNode } from 'react'

type Props = {
  /** The failed slot is tried again when this changes, such as after a new choice in Settings */
  resetKey?: string | number | undefined
  /** Told once per failure, so the host can note it where the author looks for problems */
  onError?: (() => void) | undefined
  children?: ReactNode
}

/** Holds one small display inside a larger surface. When it breaks, only that display disappears and everything around it stays. */
export class SlotErrorBoundary extends Component<Props, { failed: boolean; resetKey: Props['resetKey'] }> {
  override state = { failed: false, resetKey: this.props.resetKey }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps(props: Props, state: { resetKey: Props['resetKey'] }) {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey }
  }

  override componentDidCatch() {
    this.props.onError?.()
  }

  override render() {
    return this.state.failed ? null : this.props.children
  }
}
