import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser'
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'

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
  attempt_limit: 'Too many attempts. Wait before trying again.',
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
}

export function describeError(error: unknown) {
  if (error instanceof ApiFailure) return messages[error.code] ?? 'The request could not be completed. Check your input and permissions.'
  if (error instanceof Error && (error.name === 'NotAllowedError' || error.message.includes('begin to time out'))) {
    return 'The passkey request was cancelled or timed out.'
  }
  return 'The request could not be completed. Try again.'
}

export async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch('/api/v2' + path, { credentials: 'same-origin', cache: 'no-store', ...init })
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: { code?: string } } | null
    throw new ApiFailure(response.status, body?.error?.code ?? 'request_unavailable')
  }
  return (response.status === 204 ? undefined : await response.json()) as T
}

export function write<T>(path: string, value: unknown = {}, method = 'POST', extra?: Record<string, string>) {
  return call<T>(path, { method, headers: { 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(value) })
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
