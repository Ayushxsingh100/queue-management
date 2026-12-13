import { and, DB_NOW, guardedWrite, requireFresh, sessionGuard, sessionIssue, type Session } from '../identity/authority'
import { isConstraint } from '../identity/passkeys'
import { DAY, digest, loginName, randomSecret, Rejected, validSecret } from '../identity/protocol'
import { query, type Store } from '../persistence/d1/store'
import { roles, rotateAfter, workspaceGuard, workspaceReadGuard, type Role } from './profile'

type Assignable = Exclude<Role, 'owner'>
interface Invite {
  id: string
  business_id: string
  branch_id: string | null
  role_id: Assignable
  issuer_id: string
  recipient_id: string | null
}

function assignment(value: unknown, branch: unknown): { role: Assignable; branchId: string | null } {
  if (!roles.some(role => role === value) || value === 'owner') throw new Rejected(400, 'invalid_role')
  const role = value as Assignable
  const branchId = branch === undefined || branch === null || branch === '' ? null : branch
  if ((branchId !== null && (typeof branchId !== 'string' || !/^[a-z0-9-]{1,64}$/.test(branchId))) ||
      (role === 'administrator' && branchId !== null) || (role === 'branch-member' && branchId === null)) {
    throw new Rejected(400, 'invalid_branch_assignment')
  }
  return { role, branchId }
}

export async function memberRoster(store: Store, session: Session, business: string) {
  const scope = workspaceReadGuard(session, business, true)
  const allowed = await store.first(query(`SELECT 1 WHERE ${scope.text}`, ...scope.values))
  if (!allowed) throw new Rejected(404, 'workspace_unavailable')
  const [members, invitations, events] = await Promise.all([
    store.list<{ userId: string; loginName: string; role: Role | null; status: 'active' | 'revoked'; grants: string }>(query(`
      SELECT m.user_id AS userId,p.login_name AS loginName,m.role_id AS role,m.status,
        (SELECT json_group_array(json_object('branchId',g.branch_id,'role',g.role_id))
          FROM branch_grants g WHERE g.business_id=m.business_id AND g.user_id=m.user_id) AS grants
      FROM memberships m JOIN account_profiles p ON p.user_id=m.user_id
      WHERE m.business_id=? AND ${scope.text}
      ORDER BY m.status,p.login_name LIMIT 100`, business, ...scope.values)),
    store.list(query(`SELECT id,role_id AS role,branch_id AS branchId,expires_at AS expiresAt
      FROM invitations WHERE business_id=? AND revoked_at IS NULL AND consumed_at IS NULL
        AND expires_at>${DB_NOW} AND ${scope.text} ORDER BY expires_at LIMIT 30`, business, ...scope.values)),
    store.list<{ event: string; at: number; actor: string }>(query(`
      SELECT e.event, e.happened_at AS at, p.login_name AS actor
      FROM security_events e LEFT JOIN account_profiles p ON p.user_id=e.actor_id
      WHERE e.business_id=? AND (e.event LIKE 'invitation.%' OR e.event LIKE 'membership.%' OR e.event='ownership.transferred')
        AND ${scope.text} ORDER BY e.happened_at DESC LIMIT 30`, business, ...scope.values)),
  ])
  return {
    members: members.map(m => ({ ...m, grants: JSON.parse(m.grants) as { branchId: string; role: Assignable }[] })),
    invitations, events,
  }
}

export async function invitation(store: Store, session: Session, business: string, input: Record<string, unknown>) {
  requireFresh(session)
  const { role, branchId } = assignment(input.role, input.branchId)
  const authority = workspaceGuard(session, business, role === 'administrator' ? 'owner' : 'manager')
  if (!await store.first(query(`SELECT 1 WHERE ${authority.text}`, ...authority.values))) {
    throw new Rejected(404, 'workspace_unavailable')
  }
  let recipient: string | null = null
  if (role === 'administrator' || input.recipient) {
    const login = loginName(input.recipient)
    if (!login) throw new Rejected(400, 'verified_account_binding_required')
    const user = await store.first<{ id: string }>(query(`SELECT u.id FROM users u JOIN account_profiles p ON p.user_id=u.id
      WHERE p.login_name=? AND u.status='active'`, login))
    if (!user) throw new Rejected(400, 'verified_account_binding_required')
    recipient = user.id
  }
  const id = crypto.randomUUID()
  const code = randomSecret()
  const codeDigest = await digest(code)
  const branch = branchId === null ? query('1') : query('EXISTS(SELECT 1 FROM operation_branches WHERE business_id=? AND id=? AND active=1)', business, branchId)
  const cap = query(`20>(SELECT count(*) FROM invitations WHERE business_id=? AND consumed_at IS NULL AND revoked_at IS NULL
    AND expires_at>${DB_NOW})`, business)
  const issued = await guardedWrite(store, { type: 'invitation.created', actor: session.userId, business, subject: recipient ?? undefined },
    and(authority, branch, cap), gate => [
      query(`INSERT INTO invitations (id,code_digest,business_id,branch_id,role_id,issuer_id,recipient_id,expires_at)
        SELECT ?,?,?,?,?,?,?,${DB_NOW}+? WHERE ${gate.text}`,
      id, codeDigest, business, branchId, role, session.userId, recipient, DAY, ...gate.values),
    ])
  if (!issued) throw new Rejected(403, 'invitation_unavailable')
  return { id, code }
}

export async function revokeInvitation(store: Store, session: Session, business: string, id: string) {
  requireFresh(session)
  const invite = await store.first<{ role_id: Assignable }>(query(`
    SELECT role_id FROM invitations WHERE id=? AND business_id=? AND consumed_at IS NULL AND revoked_at IS NULL
      AND ${workspaceReadGuard(session, business, true).text}
  `, id, business, ...workspaceReadGuard(session, business, true).values))
  if (!invite) throw new Rejected(404, 'invitation_unavailable')
  const pending = query('EXISTS(SELECT 1 FROM invitations WHERE id=? AND business_id=? AND consumed_at IS NULL AND revoked_at IS NULL)',
    id, business)
  const done = await guardedWrite(store, { type: 'invitation.revoked', actor: session.userId, business },
    and(workspaceGuard(session, business, invite.role_id === 'administrator' ? 'owner' : 'manager'), pending), gate => [
      query(`UPDATE invitations SET revoked_at=${DB_NOW} WHERE id=? AND business_id=? AND ${gate.text}`,
        id, business, ...gate.values),
    ])
  if (!done) throw new Rejected(404, 'invitation_unavailable')
}

export async function acceptInvitation(store: Store, session: Session, code: unknown, confirmed: unknown) {
  requireFresh(session)
  if (confirmed !== true || !validSecret(code)) throw new Rejected(400, 'explicit_invitation_acceptance_required')
  const failure = () => new Rejected(404, 'invitation_unavailable')
  const key = await digest(code)
  const invite = await store.first<Invite>(query(`SELECT id,business_id,branch_id,role_id,issuer_id,recipient_id FROM invitations
    WHERE code_digest=? AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at>${DB_NOW}
      AND (recipient_id IS NULL OR recipient_id=?)`, key, session.userId))
  if (!invite) throw failure()
  const { business_id: business, branch_id: branchId, role_id: role } = invite
  const valid = query(`EXISTS(
    SELECT 1 FROM invitations i JOIN businesses b ON b.id=i.business_id
    JOIN memberships m ON m.business_id=i.business_id AND m.user_id=i.issuer_id
    JOIN users u ON u.id=m.user_id
    WHERE i.id=? AND i.business_id=? AND (i.recipient_id IS NULL OR i.recipient_id=?)
      AND i.consumed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at>${DB_NOW}
      AND b.status='active' AND m.status='active' AND u.status='active'
      AND (m.role_id='owner' OR (m.role_id='administrator' AND i.role_id<>'administrator'))
      AND (i.branch_id IS NULL OR EXISTS(SELECT 1 FROM operation_branches ob
        WHERE ob.business_id=i.business_id AND ob.id=i.branch_id AND ob.active=1))
  ) AND NOT EXISTS(SELECT 1 FROM memberships WHERE business_id=? AND user_id=? AND status='active')
    AND 80>(SELECT count(*) FROM memberships WHERE business_id=? AND status='active')`,
  invite.id, business, session.userId, business, session.userId, business)
  const rotated = await sessionIssue(session.userId, session.authAt, session.expiresAt)
  const accepted = await guardedWrite(store, { type: 'invitation.accepted', actor: session.userId, business },
    and(sessionGuard(session, true), valid), gate => [
      query(`UPDATE invitations SET consumed_at=${DB_NOW} WHERE id=? AND ${gate.text}`, invite.id, ...gate.values),
      query(`INSERT INTO memberships(business_id,user_id,role_id,status,authority_since)
        SELECT ?,?,?,'active',0 WHERE ${gate.text}
        ON CONFLICT(business_id,user_id) DO UPDATE SET role_id=excluded.role_id,status='active',authority_since=0`,
        business, session.userId, branchId === null ? role : null, ...gate.values),
      query(`DELETE FROM branch_grants WHERE business_id=? AND user_id=? AND ${gate.text}`, business, session.userId, ...gate.values),
      ...(branchId ? [query(`INSERT INTO branch_grants SELECT ?,?,?,? WHERE ${gate.text}`,
        business, branchId, session.userId, role, ...gate.values)] : []),
      ...rotateAfter(gate, session, rotated, true),
    ])
  if (!accepted) throw failure()
  return { businessId: business, issued: rotated }
}

export async function changeMember(store: Store, session: Session, business: string, target: string, input: Record<string, unknown>) {
  requireFresh(session)
  if (target === session.userId) throw new Rejected(403, 'self_membership_change_denied')
  const operation = input.operation
  if(operation==='branch-assign'||operation==='branch-revoke') {
    await updateBranchGrant(store,session,business,target,input,operation)
    return
  }
  if (operation !== 'assign' && operation !== 'revoke' && operation !== 'transfer') throw new Rejected(400, 'invalid_membership_change')
  const branchAdmin=input.role==='branch-administrator' && operation==='assign'
  const assigned = operation === 'assign' ? assignment(branchAdmin ? 'branch-member' : input.role, input.branchId) : null
  const authority = workspaceGuard(session, business, operation === 'transfer' || assigned?.role === 'administrator' || branchAdmin ? 'owner' : 'manager')
  const eligible = query(`EXISTS(
    SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
    JOIN memberships actor ON actor.business_id=m.business_id AND actor.user_id=?
    WHERE m.business_id=? AND m.user_id=? AND m.status='active' AND u.status='active'
      AND (actor.role_id='owner' OR m.role_id IS NULL OR m.role_id NOT IN ('owner','administrator'))
      AND (m.role_id IS NOT 'owner' OR ?='revoke')
  )`, session.userId, business, target, operation)
  const branch = assigned?.branchId ? query('EXISTS(SELECT 1 FROM operation_branches WHERE business_id=? AND id=? AND active=1)', business, assigned.branchId) : query('1')
  const rotated = operation === 'transfer' ? await sessionIssue(session.userId, session.authAt, session.expiresAt) : undefined

  let done: boolean
  try {
    done = await guardedWrite(store, { type: operation === 'transfer' ? 'ownership.transferred' : 'membership.' + operation,
      actor: session.userId, business, subject: target }, and(authority, eligible, branch), gate => {
      const role = operation === 'transfer' ? 'owner' : assigned?.branchId ? null : assigned?.role ?? null
      const update = operation === 'revoke'
        ? query(`UPDATE memberships SET status='revoked',authority_since=${DB_NOW}
            WHERE business_id=? AND user_id=? AND ${gate.text}`, business, target, ...gate.values)
        : query(`UPDATE memberships SET role_id=?,authority_since=${DB_NOW}
            WHERE business_id=? AND user_id=? AND ${gate.text}`, role, business, target, ...gate.values)
      return [
        update,
        query(`UPDATE invitations SET revoked_at=${DB_NOW}
          WHERE business_id=? AND issuer_id=? AND consumed_at IS NULL AND revoked_at IS NULL AND ${gate.text}`,
          business, target, ...gate.values),
        query(`DELETE FROM branch_grants WHERE business_id=? AND user_id=? AND ${gate.text}`, business, target, ...gate.values),
        ...(branchAdmin ? [query(`INSERT INTO roles SELECT ?,'branch-administrator','Branch administrator' WHERE ${gate.text}
          ON CONFLICT(business_id,id) DO NOTHING`,business,...gate.values)] : []),
        ...(assigned?.branchId ? [query(`INSERT INTO branch_grants SELECT ?,?,?,? WHERE ${gate.text}`,
          business, assigned.branchId, target, branchAdmin ? 'branch-administrator' : assigned.role, ...gate.values)] : []),
        ...(rotated ? [
          query(`UPDATE memberships SET role_id='administrator' WHERE business_id=? AND user_id=? AND ${gate.text}`,
            business, session.userId, ...gate.values),
          query(`UPDATE invitations SET revoked_at=${DB_NOW}
            WHERE business_id=? AND issuer_id=? AND consumed_at IS NULL AND revoked_at IS NULL AND ${gate.text}`,
            business, session.userId, ...gate.values),
          ...rotateAfter(gate, session, rotated),
        ] : []),
      ]
    })
  } catch (error) {
    if (isConstraint(error, 'last_active_owner')) throw new Rejected(409, 'last_active_owner')
    throw error
  }
  if (!done) throw new Rejected(404, 'membership_change_unavailable')
  return rotated
}

async function updateBranchGrant(store:Store,session:Session,business:string,target:string,input:Record<string,unknown>,
  operation:'branch-assign'|'branch-revoke') {
  const branchAdmin=input.role==='branch-administrator'
  const assigned=assignment(operation==='branch-revoke'||branchAdmin?'branch-member':input.role,input.branchId)
  const branch=assigned.branchId
  if(!branch||assigned.role==='administrator') throw new Rejected(400,'invalid_branch_assignment')
  const role=branchAdmin?'branch-administrator':assigned.role
  const eligible=query(`EXISTS(SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
    WHERE m.business_id=? AND m.user_id=? AND m.status='active' AND m.role_id IS NULL AND u.status='active')
    AND EXISTS(SELECT 1 FROM operation_branches WHERE business_id=? AND id=? AND active=1)`,business,target,business,branch)
  const exists=operation==='branch-revoke'?query(
    'EXISTS(SELECT 1 FROM branch_grants WHERE business_id=? AND branch_id=? AND user_id=?)',business,branch,target):query('1')
  const done=await guardedWrite(store,{type:'membership.'+operation,actor:session.userId,business,subject:target},
    and(workspaceGuard(session,business,branchAdmin?'owner':'manager'),eligible,exists),gate=>[
      query(`UPDATE memberships SET authority_since=${DB_NOW} WHERE business_id=? AND user_id=? AND ${gate.text}`,business,target,...gate.values),
      ...(branchAdmin?[query(`INSERT INTO roles SELECT ?,'branch-administrator','Branch administrator' WHERE ${gate.text}
        ON CONFLICT(business_id,id) DO NOTHING`,business,...gate.values)]:[]),
      query('DELETE FROM branch_grants WHERE business_id=? AND branch_id=? AND user_id=? AND '+gate.text,business,branch,target,...gate.values),
      ...(operation==='branch-assign'?[query(`INSERT INTO branch_grants SELECT ?,?,?,? WHERE ${gate.text}`,
        business,branch,target,role,...gate.values)]:[]),
    ])
  if(!done) throw new Rejected(404,'membership_change_unavailable')
}
