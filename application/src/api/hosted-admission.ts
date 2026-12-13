/** Provider response boundary only. Hosted site verification remains unwired. */
export interface ChallengeAssessment {
  success: boolean
  hostname?: string
  action?: string
}

export type AssessChallenge = (token: string) => Promise<unknown>

export async function approvedChallenge(
  token: unknown,
  expected: Readonly<{ hostname: string; action: string }>,
  assess: AssessChallenge,
) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048 || /[\p{Cc}\p{Cf}\s]/u.test(token)) return false
  try {
    const value = await assess(token)
    if (!value || typeof value !== 'object') return false
    const assessment = value as Partial<ChallengeAssessment>
    return assessment.success === true && assessment.hostname === expected.hostname && assessment.action === expected.action
  } catch {
    return false
  }
}
