import { useEffect, useState, type FormEvent } from 'react'
import { Button, Input } from './components'
import { call, describeError, write } from './identity-client'

interface RoleOptions { owner: boolean; branches: { id: string; name: string }[]; prefix: string }

export function AssignmentFields({ owner, branches, prefix }: RoleOptions) {
  return <>
    <label className="phase-field" htmlFor={prefix + '-role'}>Role
      <select className="ui-input" name="role" id={prefix + '-role'}>
        <option value="staff">Staff member</option><option value="receptionist">Receptionist</option>
        <option value="branch-member">Branch member</option>
        {prefix!=='invite' && <option value="branch-administrator">Branch administrator (choose a branch)</option>}
        {owner && <option value="administrator">Business administrator</option>}
      </select>
    </label>
    <label className="phase-field" htmlFor={prefix + '-branch'}>Branch scope
      <select className="ui-input" name="branchId" id={prefix + '-branch'}>
        <option value="">All business branches</option>
        {branches.map(branch => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
      </select>
    </label>
  </>
}

type Member = { userId: string; loginName: string; role: string | null; status: string; grants: { branchId: string; role: string }[] }
type Roster = {
  members: Member[]; invitations: { id: string; role: string; expiresAt: number }[]
  events: { event: string; at: number; actor: string | null }[]
}

export function Members({ id, owner, loginName, branches, refreshWorkspace }: {
  id: string; owner: boolean; loginName: string; branches: RoleOptions['branches']; refreshWorkspace: () => void
}) {
  const [data, setData] = useState<Roster>()
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [code, setCode] = useState<string>()
  const [revision, setRevision] = useState(0)
  const base = '/workspaces/' + id
  useEffect(() => {
    let current = true
    void call<Roster>(base + '/roster').then(value => { if (current) setData(value) })
      .catch(error => { if (current) setStatus(describeError(error)) })
    return () => { current = false }
  }, [base, revision])

  async function act(fn: () => Promise<void>, success: string) {
    setStatus(''); setBusy(true)
    try { await fn(); setStatus(success); setRevision(value => value + 1) }
    catch (error) { setStatus(describeError(error)) }
    finally { setBusy(false) }
  }

  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = Object.fromEntries(new FormData(event.currentTarget))
    setCode(undefined)
    void act(async () => { setCode((await write<{ code: string }>(base + '/invitations', data)).code) }, 'Invitation created.')
  }

  function change(member: Member, operation: 'assign' | 'transfer' | 'revoke' | 'branch-assign' | 'branch-revoke', fields = {}) {
    if (operation === 'transfer' && !window.confirm('Transfer ownership to ' + member.loginName + '? You will become an administrator.')) return
    if (operation === 'revoke' && !window.confirm('Revoke this membership?')) return
    if (operation === 'branch-revoke' && !window.confirm('Remove access to this branch?')) return
    void act(async () => {
      await write(base + '/members/' + member.userId, { operation, ...fields })
      if (operation === 'transfer') refreshWorkspace()
    }, 'Membership updated.')
  }

  return (
    <>
      <section className="panel">
        <h2 className="phase-section-heading">Invite a member</h2>
        <form className="phase-form" onSubmit={invite}>
          <AssignmentFields owner={owner} branches={branches} prefix="invite" />
          <Input label="Recipient account handle (required for administrator)" id="recipient" name="recipient" maxLength={32} />
          <Button disabled={busy}>Create invitation</Button>
        </form>
        {code && <div className="phase-secret mt-4">
          <p>Share this one-time code securely. It expires in 24 hours.</p>
          <code aria-label="New invitation code">{code}</code>
          <Button className="mt-2" onClick={() => setCode(undefined)}>Hide invitation code</Button>
        </div>}
        {data && <ul className="phase-rows mt-4">
          {data.invitations.map(invite => <li key={invite.id}><span>{invite.role} · {new Date(invite.expiresAt).toLocaleString()}</span>
            <Button disabled={busy || (!owner && invite.role === 'administrator')} onClick={() => void act(
              () => call(base + '/invitations/' + invite.id, { method: 'DELETE' }), 'Invitation revoked.',
            )}>Revoke invitation</Button></li>)}
        </ul>}
      </section>
      <section className="panel">
        <h2 className="phase-section-heading">Members and branch grants</h2>
        {!data && !status && <p role="status">Loading members…</p>}
        <ul className="phase-rows mt-4">
          {data?.members.map(member => (
            <li className="member-row" key={member.userId}>
              <div><strong>{member.loginName}</strong> · {member.role ?? 'Branch-scoped'} · {member.status}
                {member.grants.length > 0 && <p className="muted">{member.grants.map(grant => grant.branchId + ' (' + grant.role + ')').join(', ')}</p>}
              </div>
              {member.loginName !== loginName && member.status === 'active' &&
                (owner || !['administrator','owner'].includes(member.role ?? '')) && <>
                {member.role !== 'owner' && <form className="phase-form" onSubmit={event => {
                  event.preventDefault(); change(member, 'assign', Object.fromEntries(new FormData(event.currentTarget)))
                }}>
                  <AssignmentFields owner={owner} branches={branches} prefix={member.userId} />
                  <Button disabled={busy}>Update role or branch</Button>
                </form>}
                {member.role===null && <details><summary>Manage individual branch access</summary>
                  <form className="phase-form" onSubmit={event=>{
                    event.preventDefault();change(member,'branch-assign',Object.fromEntries(new FormData(event.currentTarget)))
                  }}>
                    <label className="phase-field">Individual branch<select className="ui-input" name="branchId" required>
                      <option value="">Choose a branch</option>{branches.map(branch=><option key={branch.id} value={branch.id}>{branch.name}</option>)}
                    </select></label>
                    <label className="phase-field">Individual branch role<select className="ui-input" name="role">
                      <option value="staff">Staff member</option><option value="receptionist">Receptionist</option>
                      <option value="branch-member">Branch member</option>
                      {owner && <option value="branch-administrator">Branch administrator</option>}
                    </select></label>
                    <Button disabled={busy}>Save this branch role</Button>
                  </form>
                  <div className="phase-actions">{[...new Set(member.grants.map(grant=>grant.branchId))].map(branchId=>
                    <Button key={branchId} disabled={busy} onClick={()=>change(member,'branch-revoke',{branchId})}>
                      Remove {branches.find(branch=>branch.id===branchId)?.name??branchId} access</Button>)}</div>
                </details>}
                <div className="phase-actions">
                  <Button disabled={busy} onClick={() => change(member, 'revoke')}>Revoke membership</Button>
                  {owner && member.role !== 'owner' && <Button disabled={busy} onClick={() => change(member, 'transfer')}>Transfer ownership</Button>}
                </div>
              </>}
            </li>
          ))}
        </ul>
      </section>
      <section className="panel">
        <h2 className="phase-section-heading">Membership audit</h2>
        {data?.events.length === 0 && <p className="muted mt-2">No membership changes recorded.</p>}
        <ul className="phase-rows mt-3">{data?.events.map((event, index) => <li key={index}>
          <span>{event.event.replace(/[._]/g, ' ')} · {event.actor ?? 'Account'}</span><span>{new Date(event.at).toLocaleString()}</span>
        </li>)}</ul>
      </section>
      <p role="status" className="phase-feedback">{status}</p>
    </>
  )
}
