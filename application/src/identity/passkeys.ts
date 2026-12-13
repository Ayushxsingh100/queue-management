import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON, type VerifiedRegistrationResponse,
} from '@simplewebauthn/server'
import { query, type Query, type Store } from '../persistence/d1/store'
import { abuseBudget, and, audit, DB_NOW, guardedWrite, requireFresh, sessionGuard, sessionIssue, type Session } from './authority'
import {
  CEREMONY_TTL, DAY, digest, fromBase64Url, loginName, randomSecret, Rejected,
  validSecret, type LocalIdentityConfig,
} from './protocol'

type Kind = 'signup' | 'signin' | 'add' | 'recover'
type RegistrationKind = Exclude<Kind, 'signin'>
type Profile = { user_id: string; login_name: string; user_handle: string; recovery_epoch: number }
type Challenge = {
  id: string; kind: Kind; challenge: string; user_id: string | null
  login_name: string | null; user_handle: string | null; context_digest: string | null
  recovery_epoch: number | null
}
type Credential = Profile & {
  id: string; public_key: ArrayBuffer | number[]; signature_counter: number; transports_json: string
}
const algorithms = [-7, -257]
const liveCredential = `EXISTS(SELECT 1 FROM credentials c JOIN users u ON u.id=c.user_id
  WHERE c.id=? AND c.user_id=? AND c.revoked_at IS NULL AND c.signature_counter=? AND u.status='active')`

function credentialCommand(gate: Query | undefined, user: string, info: NonNullable<VerifiedRegistrationResponse['registrationInfo']>): Query {
  const { credential, credentialDeviceType, credentialBackedUp } = info
  return query(`INSERT INTO credentials
      (id,user_id,public_key,signature_counter,created_at,transports_json,device_type,backed_up)
      SELECT ?,?,?,?,${DB_NOW},?,?,?${gate ? ` WHERE ${gate.text}` : ''}`,
  credential.id, user, Uint8Array.from(credential.publicKey).buffer, credential.counter,
  JSON.stringify(credential.transports ?? []), credentialDeviceType, Number(credentialBackedUp), ...(gate?.values ?? []))
}

export class Passkeys {
  constructor(private readonly store: Store, private readonly config: LocalIdentityConfig, private readonly clientKey: string) {}

  private async profileByName(name: string): Promise<Profile | undefined> {
    return this.store.first<Profile>(query(`SELECT p.* FROM account_profiles p JOIN users u ON u.id=p.user_id
      WHERE p.login_name=? AND u.status='active'`, name))
  }

  private challengeInsert(id: string, kind: Kind, challenge: string, profile: Profile | undefined,
    session: Session | undefined, gate?: Query, proposedLogin?: string, proposedHandle?: string) {
    return query(`INSERT INTO webauthn_challenges
      (id,kind,challenge,origin,rp_id,user_id,context_digest,login_name,user_handle,recovery_epoch,expires_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,${DB_NOW}+?${gate ? ` WHERE ${gate.text}` : ''}`,
    id, kind, challenge, this.config.origin, this.config.rpId, profile?.user_id ?? session?.userId ?? null,
    session?.digest ?? null, profile?.login_name ?? proposedLogin ?? null,
    profile?.user_handle ?? proposedHandle ?? null, kind === 'recover' ? profile?.recovery_epoch ?? null : null,
    CEREMONY_TTL, ...(gate?.values ?? []))
  }

  private async claim(id: unknown, kind: Kind, session?: Session): Promise<Challenge> {
    if (!validSecret(id)) throw new Rejected(400, 'ceremony_unavailable')
    const challenge = await this.store.first<Challenge>(query(`
      UPDATE webauthn_challenges SET claimed_at=${DB_NOW}
      WHERE id=? AND kind=? AND origin=? AND rp_id=? AND claimed_at IS NULL
        AND expires_at>${DB_NOW} AND context_digest IS ?
      RETURNING id,kind,challenge,user_id,login_name,user_handle,context_digest,recovery_epoch
    `, id, kind, this.config.origin, this.config.rpId, session?.digest ?? null))
    if (!challenge) throw new Rejected(400, 'ceremony_unavailable')
    return challenge
  }

  private registrationOptions(name: string, handle: string) {
    return generateRegistrationOptions({
      rpName: 'Queue workspace', rpID: this.config.rpId, userName: name, userID: fromBase64Url(handle),
      timeout: CEREMONY_TTL, attestationType: 'none', supportedAlgorithmIDs: algorithms,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    })
  }

  async signupOptions(name: unknown) {
    const login = loginName(name)
    if (!login) throw new Rejected(400, 'invalid_login_name')
    await abuseBudget(this.store, 'signup', this.clientKey, 20)
    const handle = randomSecret()
    const id = randomSecret()
    const options = await this.registrationOptions(login, handle)
    await this.store.batch([this.challengeInsert(id, 'signup', options.challenge, undefined, undefined, undefined, login, handle)])
    return { id, options }
  }

  async addOptions(session: Session) {
    requireFresh(session)
    await abuseBudget(this.store, 'add', session.userId, 15)
    const profile = await this.profileByName(session.loginName)
    if (!profile) throw new Rejected(401, 'authentication_required')
    const id = randomSecret()
    const options = await this.registrationOptions(profile.login_name, profile.user_handle)
    const result = await this.store.batch([this.challengeInsert(id, 'add', options.challenge, profile, session, sessionGuard(session, true))])
    if (result[0]?.meta.changes !== 1) throw new Rejected(403, 'recent_passkey_required')
    return { id, options }
  }

  async recoveryOptions(name: unknown, code: unknown) {
    await abuseBudget(this.store, 'recover', this.clientKey, 15)
    const login = loginName(name)
    const failure = () => new Rejected(400, 'recovery_unavailable')
    if (!login || !validSecret(code, 22)) throw failure()
    await abuseBudget(this.store, 'recover-account', await digest(login), 6)
    const profile = await this.profileByName(login)
    if (!profile) throw failure()
    const key = await digest(code)
    const id = randomSecret()
    const options = await this.registrationOptions(profile.login_name, profile.user_handle)
    const activeCode = query(`EXISTS(SELECT 1 FROM recovery_credentials r JOIN users u ON u.id=r.user_id
      WHERE r.secret_digest=? AND r.user_id=? AND r.consumed_at IS NULL AND r.revoked_at IS NULL
        AND r.expires_at>${DB_NOW} AND u.status='active')`, key, profile.user_id)
    const done = await guardedWrite(this.store, { type: 'recovery.started', actor: profile.user_id }, activeCode, gate => [
      query(`UPDATE recovery_credentials SET consumed_at=${DB_NOW} WHERE secret_digest=? AND ${gate.text}`, key, ...gate.values),
      this.challengeInsert(id, 'recover', options.challenge, profile, undefined, gate),
    ])
    if (!done) throw failure()
    return { id, options }
  }

  async register(kind: RegistrationKind, id: unknown, response: unknown, session?: Session) {
    if (kind === 'add' && !session) throw new Rejected(401, 'authentication_required')
    const challenge = await this.claim(id, kind, kind === 'add' ? session : undefined)
    const failed = () => new Rejected(400, 'passkey_verification_failed')
    let info: VerifiedRegistrationResponse['registrationInfo']
    try {
      const result = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON, expectedChallenge: challenge.challenge,
        expectedOrigin: this.config.origin, expectedRPID: this.config.rpId,
        requireUserVerification: true, supportedAlgorithmIDs: algorithms,
      })
      if (result.verified) info = result.registrationInfo
    } catch { throw failed() }
    if (!info) throw failed()

    if (kind === 'signup' && challenge.login_name && challenge.user_handle) {
      const user = crypto.randomUUID()
      const issued = await sessionIssue(user)
      try {
        await this.store.batch([
          query("INSERT INTO users VALUES(?, 'active')", user),
          query(`INSERT INTO account_profiles(user_id,login_name,user_handle,created_at) VALUES(?,?,?,${DB_NOW})`,
            user, challenge.login_name, challenge.user_handle),
          credentialCommand(undefined, user, info),
          issued.statement(),
          audit(crypto.randomUUID(), 'account.enrolled', user, null, null),
        ])
      } catch (error) {
        if (isConstraint(error, 'account_profiles.login_name')) throw new Rejected(409, 'login_name_unavailable')
        throw error
      }
      return issued
    }

    if (kind === 'add' && session && challenge.user_id === session.userId) {
      const user = session.userId
      const cap = query('8>(SELECT count(*) FROM credentials WHERE user_id=? AND revoked_at IS NULL)', user)
      const added = await guardedWrite(this.store, { type: 'passkey.added', actor: user },
        and(sessionGuard(session, true), cap), gate => [credentialCommand(gate, user, info)])
      if (!added) throw new Rejected(403, 'credential_change_denied')
      return undefined
    }

    if (kind === 'recover' && challenge.user_id) {
      const user = challenge.user_id
      const active = query(`EXISTS(SELECT 1 FROM users u JOIN account_profiles p ON p.user_id=u.id
        WHERE u.id=? AND u.status='active' AND p.recovery_epoch=?)`, user, challenge.recovery_epoch)
      const applied = await guardedWrite(this.store, { type: 'recovery.completed', actor: user }, active, gate => [
        credentialCommand(gate, user, info),
        query(`UPDATE account_profiles SET recovery_epoch=recovery_epoch+1 WHERE user_id=? AND ${gate.text}`, user, ...gate.values),
        query(`UPDATE credentials SET revoked_at=${DB_NOW} WHERE user_id=? AND id<>? AND revoked_at IS NULL
          AND ${gate.text}`, user, info.credential.id, ...gate.values),
        query(`UPDATE sessions SET revoked_at=${DB_NOW} WHERE user_id=? AND revoked_at IS NULL AND ${gate.text}`, user, ...gate.values),
        query(`UPDATE recovery_credentials SET revoked_at=${DB_NOW} WHERE user_id=? AND revoked_at IS NULL
          AND consumed_at IS NULL AND ${gate.text}`, user, ...gate.values),
        query(`UPDATE webauthn_challenges SET claimed_at=${DB_NOW} WHERE user_id=? AND claimed_at IS NULL
          AND ${gate.text}`, user, ...gate.values),
      ])
      if (!applied) throw failed()
      return undefined
    }
    throw failed()
  }

  async signInOptions(session?: Session) {
    await abuseBudget(this.store, 'signin', this.clientKey, 120)
    const options = await generateAuthenticationOptions({
      rpID: this.config.rpId, userVerification: 'required', timeout: CEREMONY_TTL,
    })
    const id = randomSecret()
    await this.store.batch([this.challengeInsert(id, 'signin', options.challenge, undefined, session)])
    return { id, options }
  }

  async authenticate(id: unknown, input: unknown, session?: Session) {
    const challenge = await this.claim(id, 'signin', session)
    const failed = () => new Rejected(400, 'passkey_verification_failed')
    const response = input as AuthenticationResponseJSON | undefined
    if (!response || typeof response.id !== 'string' || response.id.length > 2048 ||
        !/^[A-Za-z0-9_-]+$/.test(response.id)) throw failed()
    const credential = await this.store.first<Credential>(query(`
      SELECT c.id,c.public_key,c.signature_counter,c.transports_json,p.*
      FROM credentials c JOIN users u ON u.id=c.user_id JOIN account_profiles p ON p.user_id=c.user_id
      WHERE c.id=? AND c.revoked_at IS NULL AND u.status='active'
    `, response.id))
    if (!credential || (challenge.user_id && credential.user_id !== challenge.user_id) ||
        response.response?.userHandle !== credential.user_handle) throw failed()
    let counter: number
    try {
      const result = await verifyAuthenticationResponse({
        response, expectedChallenge: challenge.challenge, expectedOrigin: this.config.origin,
        expectedRPID: this.config.rpId, requireUserVerification: true,
        credential: {
          id: credential.id, publicKey: new Uint8Array(Uint8Array.from(
            credential.public_key instanceof ArrayBuffer ? new Uint8Array(credential.public_key) : credential.public_key,
          )),
          counter: credential.signature_counter, transports: JSON.parse(credential.transports_json),
        },
      })
      if (!result.verified) throw failed()
      counter = result.authenticationInfo.newCounter
    } catch { throw failed() }
    const user = credential.user_id
    const eligible = query(liveCredential, credential.id, user, credential.signature_counter)
    const slots = query(`12>(SELECT count(*) FROM sessions WHERE user_id=? AND public_id IS NOT NULL
      AND revoked_at IS NULL AND expires_at>${DB_NOW} AND idle_until>${DB_NOW} AND token_digest<>?)`,
      user, session?.digest ?? '')
    const issued = await sessionIssue(user,Date.now(),session?.expiresAt)
    const done = await guardedWrite(this.store, { type: 'passkey.authenticated', actor: user },
      session ? and(eligible, slots, sessionGuard(session)) : and(eligible, slots), gate => [
      query(`UPDATE credentials SET signature_counter=? WHERE id=? AND ${gate.text} AND signature_counter<>?`,
        counter, credential.id, ...gate.values, counter),
      ...(session ? [query(`UPDATE sessions SET revoked_at=${DB_NOW} WHERE token_digest=? AND ${gate.text}`,
        session.digest, ...gate.values)] : []),
      issued.statement(gate),
    ])
    if (!done) throw failed()
    return issued
  }

  async issueRecoveryCodes(session: Session) {
    requireFresh(session)
    await abuseBudget(this.store, 'reissue-recovery', session.userId, 8)
    const codes = Array.from({ length: 6 }, () => randomSecret(16))
    const secrets = await Promise.all(codes.map(digest))
    const done = await guardedWrite(this.store, { type: 'recovery.codes_replaced', actor: session.userId },
      sessionGuard(session, true), gate => [
        query(`UPDATE account_profiles SET recovery_epoch=recovery_epoch+1 WHERE user_id=? AND ${gate.text}`, session.userId, ...gate.values),
        query(`UPDATE recovery_credentials SET revoked_at=${DB_NOW} WHERE user_id=? AND revoked_at IS NULL
          AND consumed_at IS NULL AND ${gate.text}`, session.userId, ...gate.values),
        ...secrets.map(key => query(`INSERT INTO recovery_credentials
          (secret_digest,user_id,issued_at,expires_at) SELECT ?,?,${DB_NOW},${DB_NOW}+? WHERE ${gate.text}`,
        key, session.userId, 90 * DAY, ...gate.values)),
      ])
    if (!done) throw new Rejected(403, 'recent_passkey_required')
    return codes
  }
}

export function isConstraint(error: unknown, field: string): boolean {
  let cause = error
  for (let depth = 0; cause instanceof Error && depth < 5; depth++, cause = cause.cause) {
    if (cause.message.includes(field)) return true
  }
  return false
}
