import { VisError } from '@vis/domain'
import { AgentDescriptor as DescriptorSchema, type AgentView, type ReadinessState } from '@vis/protocol'
import type { AgentDescriptor } from '@vis/workbench-core'
import type { AgentRuntimeFactory, AgentRuntimes } from './space-host'

export type AgentRegistration = {
  descriptor: AgentDescriptor
  runtime: AgentRuntimeFactory
  availability?: () => { available: boolean; reason?: string }
}

/** Pair metadata and runtime once; every consumer uses the descriptor's stable identifier. */
export function registerAgents(registrations: readonly AgentRegistration[]): AgentRuntimes {
  const runtimes: AgentRuntimes = Object.create(null)
  for (const registration of registrations) {
    const descriptor = DescriptorSchema.parse(registration.descriptor)
    if (Object.hasOwn(runtimes, descriptor.kind)) throw new Error(`Duplicate Agent: ${descriptor.kind}`)
    runtimes[descriptor.kind] = Object.assign(
      ((ctx) => registration.runtime(ctx)) as AgentRuntimeFactory,
      // Without a check of its own an Agent is offered as available; telemetry tells that apart from a found one (RFC 0063)
      { descriptor, ...(registration.availability ? { availability: registration.availability } : {}) },
    )
  }
  return runtimes
}

export function listAgents(runtimes: AgentRuntimes): AgentView[] {
  return Object.entries(runtimes).flatMap(([kind, runtime]) => {
    if (!runtime) return []
    // Older embedders can still supply bare runtimes; production registration always supplies metadata.
    const descriptor = runtime.descriptor ?? {
      kind, label: agentLabel(runtimes, kind), icon: [], homepage: '', install: { hint: { zh: '', en: '' } },
      envPassthrough: [], forbiddenPaths: [],
      capabilities: { resume: true, interrupt: true, models: runtime.modelsSupported ?? false, effort: runtime.modelsSupported ?? false, approvals: true },
    }
    return [{ ...descriptor, icon: [...descriptor.icon], envPassthrough: [...descriptor.envPassthrough], forbiddenPaths: [...descriptor.forbiddenPaths], ...(runtime.availability?.() ?? { available: true }) }]
  })
}

/** RFC 0064: found beats unchecked beats absent. AgentView cannot tell the first two apart: an Agent without a check is offered as available. */
export function agentReadiness(runtimes: AgentRuntimes): ReadinessState {
  const states = Object.values(runtimes).flatMap(runtime => runtime ? [runtime.availability ? runtime.availability().available ? 'detected' as const : 'missing' as const : 'unknown' as const] : [])
  return states.includes('detected') ? 'detected' : states.includes('unknown') ? 'unknown' : 'missing'
}

export function assertAgent(runtimes: AgentRuntimes, kind: string) {
  if (!Object.hasOwn(runtimes, kind) || !runtimes[kind]) throw VisError.of('unavailable', 'session.agent_unconfigured', { kind }, `${kind} Agent is not configured`)
}

export function agentLabel(runtimes: AgentRuntimes, kind: string) {
  return runtimes[kind]?.descriptor?.label ?? `${kind[0]?.toUpperCase()}${kind.slice(1)}`
}
