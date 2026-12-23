import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser'
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'
import type { AdmissionAction } from '../api/public-admission'
import {
  getRuntimeCapabilities,
  inferAdmissionAction,
  requestAdmissionToken,
  resetCapabilitiesCache,
} from './turnstile-client'

export class ApiFailure extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

export const messages: Readonly<Record<string, string>> = {
  authentication_required: 'Sign in with a passkey to continue.',
  recent_passkey_required: 'Verify your passkey again before making this change.',
  passkey_verification_failed: 'Passkey verification failed. Try again with an active passkey.',
  ceremony_unavailable: 'This passkey request expired or was already used. Start again.',
  workspace_unavailable: 'This workspace is unavailable to your current session. Check your membership or verify your passkey again.',
  login_name_unavailable: 'This account handle is unavailable.',
  slug_unavailable: 'This public address is already reserved.',
  invalid_slug: 'Use 3–48 letters, digits or single hyphens for the public address.',
  invalid_external_url: 'Use a complete HTTPS address for external links.',
  attempt_limit: 'Security verification failed or was already used. Retry with a fresh check.',
  admission_cancelled: 'Security verification was cancelled before completion.',
  evaluation_access_required: 'An active invitation-only evaluation session is required before continuing.',
  evaluation_suspended: 'Hosted synthetic evaluation is currently suspended.',
  evaluation_synthetic_slug_required: 'Evaluation business addresses must begin with synthetic-.',
  evaluation_bootstrap_disabled: 'Hosted bootstrap is disabled or has already been removed.',
  evaluation_bootstrap_expired: 'The temporary bootstrap authorization expired.',
  evaluation_bootstrap_completed: 'Platform bootstrap was already completed.',
  evaluation_bootstrap_denied: 'Bootstrap authorization or operator passkey session was rejected.',
  last_active_owner: 'Transfer ownership before removing or deactivating the final owner.',
  last_active_passkey: 'Add another passkey before removing the last one.',
  invitation_unavailable: 'This invitation is unavailable, expired or cannot be used by this account.',
  verified_account_binding_required: 'A privileged invitation needs the recipient’s existing account handle.',
  recovery_unavailable: 'Recovery could not be started. Check the account handle and recovery code.',
  invalid_png: 'Choose a valid, non-animated PNG within the supported dimensions.',
  media_too_large: 'The image is over the upload size limit.',
  local_identity_unavailable: 'The identity service is available only at the configured local address.',
  communication_unavailable: 'These notification preferences are unavailable.',
  communication_changed: 'The visit changed. Refresh before updating its notification preferences.',
  customer_unavailable: 'This customer profile is unavailable.',
  customer_changed: 'The customer record or visit link changed. Refresh before trying again.',
  report_unavailable: 'This report is unavailable for your workspace.',
  financial_resource_unavailable: 'This record or permission is unavailable in your current workspace.',
  financial_state_conflict: 'The record changed or the amount exceeds the eligible balance. Refresh before retrying.',
  financial_command_conflict: 'This retry uses different financial details. Start a new action.',
  financial_report_too_large: 'Choose a shorter date range for this report.',
  synthetic_reference_required: 'Use a synthetic reference starting with DEMO-.',
  synthetic_destination_required: 'Use a synthetic address such as demo-merchant@sandbox.invalid.',
  finance_plan_limit: 'This subscription does not allow another resource of this type.',
  financial_claim_limit: 'You have reached the claim limit. Ask the business to review an existing claim.',
  platform_unavailable: 'Your current account does not have platform authority.',
  platform_state_conflict: 'The platform state changed or this action is not currently available.',
  platform_admission_limit: 'New business onboarding is paused by the pilot policy.',
  scheduling_conflict: 'The requested resource, seat, or capacity is no longer available. Reload scheduling and try again.',
  scheduling_unavailable: 'This scheduling record is unavailable for your active branch and permissions.',
  conversation_changed: 'The saved conversation changed or reached its turn limit. Resume it or start a new conversation.',
  conversation_unavailable: 'This conversation expired or belongs to a different session.',
  family_authority_changed: 'The invitation or family grant is no longer available.',
  document_changed: 'The document request changed or has reached its renewal limit. Refresh collection status.',
  handoff_changed: 'The assistance request changed. Refresh its status before trying again.',
  invalid_review_destination: 'Use a direct Google review link or Google Maps business link.',
  review_destination_changed: 'Another operator changed the review destination. Reload the configuration.',
}

export function describeError(error: unknown) {
  if (error instanceof ApiFailure) return messages[error.code] ?? 'The request could not be completed. Check your input and permissions.'
  if (error instanceof Error && (error.name === 'NotAllowedError' || error.message.includes('begin to time out'))) {
    return 'The passkey request was cancelled or timed out.'
  }
  if (error instanceof Error && error.message.includes('cancelled')) return messages.admission_cancelled!
  return 'The request could not be completed. Try again.'
}

export async function call<T>(path: string, init: RequestInit = {}, admissionAction?: AdmissionAction): Promise<T> {
  const headers = new Headers(init.headers)
  const method = (init.method ?? 'GET').toUpperCase()
  const resolvedAction = admissionAction ?? inferAdmissionAction(path, method, headers)
  if (resolvedAction && !headers.has('X-Admission-Proof')) {
    const caps = await getRuntimeCapabilities()
    if (caps.mode === 'evaluation' && caps.turnstileSiteKey) {
      try {
        const token = await requestAdmissionToken(resolvedAction, caps.turnstileSiteKey)
        headers.set('X-Admission-Proof', token)
      } catch (err) {
        throw new ApiFailure(499, err instanceof Error && err.message.includes('cancelled') ? 'admission_cancelled' : 'attempt_limit')
      }
    }
  }
  try {
    const response = await fetch('/api/v2' + path, { credentials: 'same-origin', cache: 'no-store', ...init, headers })
    if (path.startsWith('/evaluation/') || path === '/account/logout' || path === '/account/logout-all') resetCapabilitiesCache()
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: { code?: string } } | null
      throw new ApiFailure(response.status, body?.error?.code ?? 'request_unavailable')
    }
    return (response.status === 204 ? undefined : await response.json()) as T
  } finally {
    // Always dispose of single-use Turnstile proof after the single HTTP request completes.
    headers.delete('X-Admission-Proof')
  }
}

export function write<T>(
  path: string,
  value: unknown = {},
  method = 'POST',
  extra?: Record<string, string>,
  admissionAction?: AdmissionAction,
) {
  return call<T>(path, { method, headers: { 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(value) }, admissionAction)
}

export const supportsPasskeys = () => browserSupportsWebAuthn() && window.isSecureContext

export async function registerPasskey(path: string, value: unknown = {}) {
  const { id, options } = await write<{ id: string; options: PublicKeyCredentialCreationOptionsJSON }>(path + '/options', value)
  const response = await startRegistration({ optionsJSON: options })
  await write(path + '/verify', { id, response })
}

export async function signInWithPasskey() {
  const { id, options } = await write<{ id: string; options: PublicKeyCredentialRequestOptionsJSON }>('/auth/signin/options')
  const response = await startAuthentication({ optionsJSON: options })
  await write('/auth/signin/verify', { id, response })
}
