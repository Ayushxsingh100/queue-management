import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { hashFile, recheckBusinessHistory } from './recovery-integrity.mjs'

const [file, checkpointFile, expectedCheckpointSha, recoveryManifest] = process.argv.slice(2)
if (!file || !checkpointFile || !/^[a-f0-9]{64}$/.test(expectedCheckpointSha ?? '')) {
  throw new Error('Supply an isolated synthetic restore, an independently held synthetic checkpoint and its SHA-256')
}
const bytes=readFileSync(checkpointFile)
assert.equal(createHash('sha256').update(bytes).digest('hex'),expectedCheckpointSha)
const checkpoint=JSON.parse(bytes.toString('utf8'))
assert.ok(Array.isArray(checkpoint.trustedCredentialIds) && checkpoint.trustedCredentialIds.length<=500)
assert.ok(Array.isArray(checkpoint.trustedMemberships) && checkpoint.trustedMemberships.length<=500)
const proof=recoveryManifest ? JSON.parse(readFileSync(recoveryManifest,'utf8')) : undefined
if (proof) {
  assert.equal(proof.format,1)
  assert.equal(hashFile(file),proof.restoredSha256,'Restored database no longer matches its manifest')
}
const db=new DatabaseSync(file,{readOnly:true})
try {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  assert.ok(db.prepare('SELECT 1 FROM restore_quarantine WHERE id=1').get())
  assert.equal(db.prepare("SELECT count(*) AS n FROM businesses WHERE slug NOT LIKE 'synthetic-%'").get().n,0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM account_profiles WHERE login_name NOT LIKE 'synthetic-%'").get().n,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions WHERE revoked_at IS NULL').get().n,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM recovery_credentials WHERE revoked_at IS NULL').get().n,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM webauthn_challenges WHERE claimed_at IS NULL').get().n,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM invitations WHERE revoked_at IS NULL AND consumed_at IS NULL').get().n,0)
  const history=recheckBusinessHistory(db)
  if (proof) {
    assert.deepEqual(history.history,proof.history)
    assert.equal(db.prepare('SELECT snapshot_sha256 FROM restore_quarantine WHERE id=1').get().snapshot_sha256,proof.backupSha256)
  }
  if (history.version>=26) assert.equal(db.prepare('SELECT count(*) AS n FROM integration_credentials WHERE revoked_at IS NULL').get().n,0)
  if (history.version>=25) assert.equal(db.prepare('SELECT count(*) AS n FROM platform_demo_allowlist').get().n,0)
  const credentialIds=new Set(checkpoint.trustedCredentialIds)
  const memberships=new Set(checkpoint.trustedMemberships.map(item=>JSON.stringify([item.businessId,item.userId,item.role])))
  const credentialsNeedingRevalidation=db.prepare('SELECT id FROM credentials WHERE revoked_at IS NULL').all()
    .filter(row=>!credentialIds.has(row.id)).length
  const membershipsNeedingRevalidation=db.prepare("SELECT business_id,user_id,role_id FROM memberships WHERE status='active'").all()
    .filter(row=>!memberships.has(JSON.stringify([row.business_id,row.user_id,row.role_id]))).length
  const financeGrants=db.prepare('SELECT count(*) AS n FROM finance_grants').get().n
  const platformTable=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='platform_authorities'").get()
  const platformGrants=platformTable ? db.prepare('SELECT count(*) AS n FROM platform_authorities').get().n : 0
  console.log(JSON.stringify({quarantined:true,credentialsNeedingRevalidation,membershipsNeedingRevalidation,financeGrants,
    platformGrants,manifestVerified:Boolean(proof),action:'Reissue authority in a separate verified binding after operator approval'}))
} finally { db.close() }
