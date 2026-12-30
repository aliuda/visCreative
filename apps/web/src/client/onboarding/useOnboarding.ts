import type { MethodParams, OnboardingReadiness, OnboardingStep } from '@vis/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { RpcError } from '../rpc'
import { isSampleOpen, type SpaceConnection, type SpaceView } from '../space'
import { placedNode, showsAsset } from './placement'

type Progress = { step: OnboardingStep; completedSteps: OnboardingStep[] }
const FIRST: Progress = { step: 1, completedSteps: [] }
const NOT_READY: OnboardingReadiness = { provider: 'missing', agent: 'missing', targetProviderId: null }

export type Guide = {
  /** Asked for by its own question first: the guide waits until the one about usage data is settled */
  visible: boolean
  step: OnboardingStep
  readiness: OnboardingReadiness
  /** Step 3: the umbrella is on the canvas */
  placed: boolean
  advance(step: OnboardingStep, options?: { skippedSetup?: boolean }): void
  finish(outcome: 'completed' | 'dismissed'): void
  recheck(): Promise<void>
}

/**
 * RFC 0064: the guide as this window shows it. A first run keeps its step in the daemon, shared by every window; a replay is
 * this window's own and leaves the record, and every other window, alone.
 */
export function useOnboarding({ conn, view, consentSettled, onError }: {
  conn: SpaceConnection; view: SpaceView; consentSettled: boolean; onError(error: unknown): void
}): { sample: boolean; available: boolean; guide: Guide; replay(): Promise<void> } {
  const state = view.onboarding?.state
  const sample = isSampleOpen(view)
  const [replayed, setReplayed] = useState<Progress | null>(null)
  // Leaving the sample ends a replay
  useEffect(() => { if (!sample) setReplayed(null) }, [sample])
  const progress = replayed ?? (state?.status === 'in_progress' ? state : null)
  const active = sample && view.ready && !!progress
  const { step, completedSteps } = progress ?? FIRST
  const umbrella = state?.sampleUmbrellaAssetVersionId

  const failed = useRef(onError)
  failed.current = onError
  const call = useCallback(async <M extends 'onboarding.advance' | 'onboarding.finish'>(method: M, params: Omit<MethodParams<M>, 'expectedRevision'>) => {
    const revision = conn.getView().onboarding?.state.revision
    if (revision === undefined) return
    try { await conn.callOnboarding?.(method, { ...params, expectedRevision: revision } as MethodParams<M>) }
    catch (error) {
      // Another window was faster, and its step is already on its way to this one
      if (!(error instanceof RpcError) || error.code !== 'revision_conflict') failed.current(error)
    }
  }, [conn])

  const move = useCallback((next: OnboardingStep, completed: OnboardingStep | undefined, options: { skippedSetup?: boolean } = {}) => {
    if (!replayed) return call('onboarding.advance', { step: next, ...(completed ? { completedStep: completed } : {}), ...options })
    setReplayed({ step: next, completedSteps: completed && !replayed.completedSteps.includes(completed) ? [...replayed.completedSteps, completed] : replayed.completedSteps })
    return Promise.resolve()
  }, [replayed, call])
  const advance = useCallback((next: OnboardingStep, options?: { skippedSetup?: boolean }) => void move(next, step === next ? undefined : step, options), [move, step])
  const finish = useCallback((outcome: 'completed' | 'dismissed') => {
    if (replayed) setReplayed(null)
    else void call('onboarding.finish', { outcome })
  }, [replayed, call])

  // Step 3 is done by the card itself, dragged, clicked or placed by the guide. A live event answers at once; what is on the
  // canvas already answers when the step begins and after a reconnect.
  const placing = active && step === 3
  const placed = completedSteps.includes(3)
  const nodes = view.state.nodes
  const completing = useRef(false)
  const complete = useRef(() => {})
  complete.current = () => {
    if (!placing || placed || completing.current) return
    completing.current = true
    void move(3, 3).finally(() => { completing.current = false })
  }
  useEffect(() => {
    if (placing && !placed && [...nodes.values()].some(node => showsAsset(node, umbrella))) complete.current()
  }, [placing, placed, umbrella, nodes])
  useEffect(() => {
    if (!placing || placed) return
    return conn.onEvent?.(event => { if (placedNode(event, umbrella)) complete.current() })
  }, [conn, placing, placed, umbrella])

  const recheck = useCallback(async () => {
    try { await conn.callOnboarding?.('onboarding.readiness', {}) } catch (error) { failed.current(error) }
  }, [conn])
  const checking = active && step === 2
  useEffect(() => {
    if (!checking) return
    void recheck()
    return conn.rpc.onProvidersChanged?.(() => void recheck())
  }, [checking, conn, recheck])

  const replay = useCallback(async () => {
    await conn.openSample?.()
    if (conn.getView().onboarding?.state.status !== 'in_progress') setReplayed(FIRST)
  }, [conn])
  return {
    sample, available: !!view.onboarding && !!conn.openSample, replay,
    guide: { visible: active && consentSettled, step, readiness: view.onboarding?.readiness ?? NOT_READY, placed, advance, finish, recheck },
  }
}
