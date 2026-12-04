import { VisError } from '@vis/domain'
import { ProviderError, providerHttpStatus, providerTransportError, transportReasons } from '@vis/generation'

const reasons = new Set([
  ...transportReasons,
  'provider.not_found', 'provider.test_unsupported', 'provider.region_invalid', 'provider.endpoint_invalid',
  'provider.endpoint_required', 'provider.model_kind_invalid', 'provider.settings_invalid',
  'generation.provider_key_unreadable', 'generation.provider_auth_failed', 'generation.provider_not_configured',
  'generation.kind_unsupported', 'generation.model_unavailable', 'generation.invalid_params',
  'generation.operation_unsupported', 'generation.subject_required', 'generation.prompt_required',
  'generation.frame_mode_unsupported', 'generation.provider_input_unsupported', 'generation.provider_input_too_large',
  'generation.svg_reference_unsupported', 'generation.submit_failed', 'generation.daily_limit', 'generation.agent_daily_limit',
  'generation.provider_balance', 'generation.moderation_rejected', 'generation.provider_request_too_large',
  'generation.provider_verification_required', 'generation.provider_request_rejected', 'generation.provider_endpoint_missing',
])

export function diagnosticFamily(value: unknown): 'openai' | 'gemini' | undefined {
  return value === 'openai' || value === 'gemini' ? value : undefined
}

function providerDiagnostic(error: unknown, fallback: string) {
  const candidate = error instanceof VisError ? error.details?.reason : error instanceof ProviderError ? error.reason : undefined
  const params = error instanceof VisError ? error.details?.params : error instanceof ProviderError ? error.params : undefined
  const reason = typeof candidate === 'string' && reasons.has(candidate) ? candidate : fallback
  const httpStatus = params && typeof params === 'object' && 'httpStatus' in params ? providerHttpStatus(params.httpStatus) : undefined
  return { reason, httpStatus }
}

export function safeProviderFailure(stage: 'provider.test' | 'generation.submit', error: unknown) {
  const test = stage === 'provider.test'
  const message = test ? 'Generation service connection check failed' : 'Could not start generation'
  const failure = error instanceof ProviderError || error instanceof VisError ? error : providerTransportError('rejected', message, error)
  const { reason, httpStatus } = providerDiagnostic(failure, test ? 'generation.transport_unknown' : 'generation.submit_failed')
  return VisError.of('unavailable', !test && reason === 'generation.transport_unknown' ? 'generation.submit_failed' : reason,
    httpStatus ? { httpStatus } : {}, message)
}

export function logProviderFailure(write: (line: string) => void, family: 'openai' | 'gemini', stage: 'provider.test' | 'generation.submit', error: unknown) {
  const { reason, httpStatus } = providerDiagnostic(error, 'generation.submit_failed')
  try { write(`${family} ${stage} ${reason}${httpStatus ? ` ${httpStatus}` : ''}`) }
  catch { /* Logging cannot change the request result. */ }
}
