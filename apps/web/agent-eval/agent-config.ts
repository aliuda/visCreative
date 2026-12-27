import type { AgentModelOption, SessionSummary } from '@vis/protocol'
import { requestId, type Call } from './fixtures'
import type { Options } from './safety'

type Config = SessionSummary['agentConfig']

/** Applies --model and --effort before the first prompt; studiod refuses ids the Agent does not declare. */
export async function pinAgentConfig(call: Call, session: SessionSummary, options: Pick<Options, 'model' | 'effort'>): Promise<SessionSummary> {
  if (options.model === undefined && options.effort === undefined) return session
  const { model, effort, serviceTier } = session.agentConfig
  return call('session.setAgentConfig', { requestId: requestId(), sessionId: session.sessionId, model: options.model ?? model, effort: options.effort ?? effort, serviceTier })
}

/** What a turn runs with according to the Agent's own catalog. The runtime does not report back which model answered. */
export function describeAgentConfig(configured: Config, models: readonly AgentModelOption[], options: Pick<Options, 'model' | 'effort'>) {
  const model = models.find(option => configured.model === null ? option.isDefault : option.id === configured.model)
  return {
    requested: { model: options.model ?? null, effort: options.effort ?? null },
    configured,
    effective: { model: configured.model ?? model?.id ?? null, effort: configured.effort ?? model?.defaultEffort ?? null, serviceTier: configured.serviceTier },
    source: { model: configured.model === null ? 'catalog_default' : 'session', effort: configured.effort === null ? 'catalog_default' : 'session' },
  }
}
