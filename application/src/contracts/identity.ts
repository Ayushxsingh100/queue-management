export type Principal = Readonly<{ userId: string }>

export interface IdentityResolver {
  authenticate(request: Request): Promise<Principal | undefined>
}

// Phase 2 implements credential verification and session lifecycle behind this port.
export interface SessionRecord {
  readonly userId: string
  readonly tokenDigest: string
  readonly expiresAt: number
  readonly revokedAt: number | null
}

export interface CredentialRecord {
  readonly credentialId: string
  readonly userId: string
  readonly publicKey: Uint8Array
  readonly signatureCounter: number
  readonly revokedAt: number | null
}

export interface RecoveryCredential {
  readonly userId: string
  readonly secretDigest: string
  readonly expiresAt: number
  readonly consumedAt: number | null
  readonly revokedAt: number | null
}
