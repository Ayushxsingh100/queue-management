import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hashFile, recheckBusinessHistory, tableFingerprint } from './recovery-integrity.mjs'

const [sourceArg, backupArg, restoreArg, manifestArg, targetArg] = process.argv.slice(2)
if (!sourceArg || !backupArg || !restoreArg || (targetArg && !/^--target-schema=[1-9][0-9]{0,3}$/.test(targetArg))) {
  throw new Error('Usage: node scripts/backup-restore.mjs synthetic-source.sqlite backup.sqlite isolated-restore.sqlite [manifest.json] [--target-schema=N]')
}
const source = realpathSync(sourceArg)
const destination = value => join(realpathSync(dirname(resolve(value))), resolve(value).split(/[\\/]/).at(-1))
const backup = destination(backupArg), restored = destination(restoreArg)
const manifest = manifestArg ? destination(manifestArg) : undefined
const outputs = [backup,restored,...(manifest ? [manifest] : [])]
const identity = path => process.platform==='win32' ? path.toLowerCase() : path
if (new Set([source,...outputs].map(identity)).size !== outputs.length+1 || outputs.some(file=>existsSync(file))) {
  throw new Error('Choose distinct new output files in an isolated directory')
}
const quote = value => "'" + value.replaceAll("'", "''") + "'"
const t0 = performance.now()
const db = new DatabaseSync(source,{readOnly:true})
try {
  if(db.prepare("SELECT 1 FROM businesses WHERE slug NOT LIKE 'synthetic-%' LIMIT 1").get()) throw new Error('Only synthetic tenants are accepted')
  if(db.prepare("SELECT 1 FROM account_profiles WHERE login_name NOT LIKE 'synthetic-%' LIMIT 1").get()) throw new Error('Only synthetic accounts are accepted')
  db.exec('VACUUM INTO '+quote(backup))
} finally { db.close() }
const snapshot = new DatabaseSync(backup,{readOnly:true})
let baseline
try { baseline=recheckBusinessHistory(snapshot) } finally { snapshot.close() }
const expected = hashFile(backup)
const snapshotMs = Math.round(performance.now()-t0)
const workDirectory = mkdtempSync(join(dirname(restored), '.restore-'))
const candidate = join(workDirectory, 'quarantine.sqlite')
try {
  copyFileSync(backup,candidate,constants.COPYFILE_EXCL)
  assert.equal(hashFile(candidate),expected)
  const target = new DatabaseSync(candidate)
  let appliedMigrations
  let candidateHistory
  const epoch = randomUUID()
  try {
    target.exec('PRAGMA foreign_keys=ON')
    const version=target.prepare("SELECT version FROM foundation_config WHERE key='schema_version'").get().version
    const directory=new URL('../migrations/',import.meta.url)
    const files=readdirSync(directory).filter(name=>/^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort()
    const targetVersion=targetArg ? Number(targetArg.split('=')[1]) : Number(files.at(-1).slice(0,4))
    if(targetVersion<version || !files.some(name=>Number(name.slice(0,4))===targetVersion)) {
      throw new Error('Restore target must be an available schema at or above the snapshot version')
    }
    const pending=files.filter(name=>Number(name.slice(0,4))>version && Number(name.slice(0,4))<=targetVersion)
    const schedulingChanges = version === 47 && pending.some(name=>name.startsWith('0048_')) ?
      target.prepare(`SELECT
        coalesce(sum(a.status IN ('cancelled','completed','no-show')),0) AS terminal,
        coalesce(sum(a.status NOT IN ('cancelled','completed','no-show') AND NOT EXISTS (
          SELECT 1 FROM scheduling_claims c WHERE c.business_id=x.business_id AND c.appointment_id=x.appointment_id
            AND c.resource_id=x.replacement_id)),0) AS missing
        FROM scheduling_resource_replacements x JOIN appointments a
          ON a.business_id=x.business_id AND a.id=x.appointment_id`).get() : undefined
    target.exec('BEGIN IMMEDIATE')
    try {
      for(const name of pending)target.exec(readFileSync(new URL(name,directory),'utf8'))
      const migrated=recheckBusinessHistory(target)
      const now = Date.now()
      target.prepare('INSERT INTO restore_quarantine VALUES (1,?,?,?)').run(epoch,expected,now)
      target.prepare('UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL').run(now)
      target.prepare('UPDATE recovery_credentials SET revoked_at=? WHERE revoked_at IS NULL').run(now)
      target.prepare('UPDATE webauthn_challenges SET claimed_at=? WHERE claimed_at IS NULL').run(now)
      target.prepare('UPDATE invitations SET revoked_at=? WHERE revoked_at IS NULL AND consumed_at IS NULL').run(now)
      if (migrated.version>=25) target.exec('DELETE FROM platform_demo_allowlist')
      if (migrated.version>=26) {
        target.prepare('UPDATE integration_credentials SET revoked_at=? WHERE revoked_at IS NULL').run(now)
      }
      if (migrated.version>=32) target.exec('UPDATE candidate_guest_access SET session_digest=NULL,session_expires=0,exchange_expires=0')
      if (migrated.version>=41) {
        target.exec('DELETE FROM candidate_guest_pending_exchanges')
        target.prepare("UPDATE guest_recovery_events SET status='revoked' WHERE status='issued'").run()
      }
      if (migrated.version>=34) target.exec('UPDATE local_system_job_grants SET generation=generation+1,enabled=0,lease=NULL,lease_until=NULL')
      if (migrated.version>=45) {
        target.prepare('UPDATE evaluation_sessions SET revoked_at=? WHERE revoked_at IS NULL').run(now)
        target.prepare('UPDATE evaluation_invitations SET revoked_at=? WHERE revoked_at IS NULL').run(now)
      }
      if (migrated.version>=46) target.exec('UPDATE evaluation_activation SET generation=generation+1,suspended=1')
      target.prepare('UPDATE account_profiles SET recovery_epoch=recovery_epoch+1').run()
      target.prepare('UPDATE queue_lanes SET epoch=?,version=version+1').run(epoch)
      target.exec('COMMIT')
    } catch(error) {target.exec('ROLLBACK');throw error}
    candidateHistory=recheckBusinessHistory(target)
    const queueHistory=Object.fromEntries(['queue_events','queue_outbox'].map(table=>[table,tableFingerprint(target,table,epoch)]))
    const changedCounts={platform_demo_allowlist:0,restore_quarantine:1}
    if(schedulingChanges) {
      changedCounts.scheduling_resource_replacements=baseline.counts.scheduling_resource_replacements-schedulingChanges.terminal
      changedCounts.scheduling_claims=baseline.counts.scheduling_claims+schedulingChanges.missing
    }
    for (const [table,count] of Object.entries(baseline.counts)) {
      assert.equal(queueHistory[table]?.rows??candidateHistory.counts[table],changedCounts[table]??count,
        `Restore changed row count for ${table}`)
    }
    for (const [table,fingerprint] of Object.entries(baseline.history)) {
      if (baseline.version===candidateHistory.version && !['integration_credentials','platform_demo_allowlist'].includes(table)) {
        assert.deepEqual(queueHistory[table]??candidateHistory.history[table],fingerprint,`Restore changed history in ${table}`)
      }
    }
    appliedMigrations = pending.length
  } finally {target.close()}
  copyFileSync(candidate,restored,constants.COPYFILE_EXCL)
  const proof={format:1,backupSha256:expected,restoredSha256:hashFile(restored),backupBytes:statSync(backup).size,
    restoredBytes:statSync(restored).size,sourceVersion:baseline.version,targetVersion:candidateHistory.version,
    tables:baseline.counts,history:candidateHistory.history,issuedInvoiceTenants:candidateHistory.invoiceTenants,
    appliedMigrations,integrity:'ok',epochRotated:true,quarantined:true,
    elapsedMs:{snapshotAndVerification:snapshotMs,endToEnd:Math.round(performance.now()-t0)}}
  if (manifest) writeFileSync(manifest,JSON.stringify(proof,null,2)+'\n',{flag:'wx',mode:0o600})
  console.log(JSON.stringify(proof))
} finally {rmSync(workDirectory,{recursive:true,force:true})}
