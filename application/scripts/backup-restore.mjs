import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const [sourceArg, backupArg, restoreArg] = process.argv.slice(2)
if (!sourceArg || !backupArg || !restoreArg) throw new Error('Usage: node scripts/backup-restore.mjs synthetic-source.sqlite backup.sqlite isolated-restore.sqlite')
const source = realpathSync(sourceArg)
const destination = value => join(realpathSync(dirname(resolve(value))), resolve(value).split(/[\\/]/).at(-1))
const backup = destination(backupArg), restored = destination(restoreArg)
if (new Set([source, backup, restored]).size !== 3 || existsSync(backup) || existsSync(restored)) {
  throw new Error('Choose two new output files in an isolated directory')
}
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const quote = value => "'" + value.replaceAll("'", "''") + "'"
const checks = db => {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  const mismatch = db.prepare("SELECT count(*) AS n FROM queue_entries e JOIN appointments a ON a.business_id=e.business_id AND a.id=e.appointment_id "+
    "WHERE (e.status='completed' AND a.status<>'completed') OR (e.status='serving' AND a.status<>'serving')").get()
  assert.equal(mismatch.n, 0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM queue_counters c WHERE c.last_token < coalesce((SELECT max(e.token) FROM queue_entries e "+
    "WHERE e.business_id=c.business_id AND e.lane_id=c.lane_id AND e.local_day=c.local_day),0)").get().n, 0)
}
const tables=['users','sessions','credentials','businesses','appointments','queue_entries','queue_counters','security_events']
const counts = db => Object.fromEntries(tables.map(table=>[table,db.prepare('SELECT count(*) AS n FROM '+table).get().n]))
const db = new DatabaseSync(source,{readOnly:true})
try {
  if(db.prepare("SELECT 1 FROM businesses WHERE slug NOT LIKE 'synthetic-%' LIMIT 1").get()) throw new Error('Only synthetic tenants are accepted')
  if(db.prepare("SELECT 1 FROM account_profiles WHERE login_name NOT LIKE 'synthetic-%' LIMIT 1").get()) throw new Error('Only synthetic accounts are accepted')
  db.exec('VACUUM INTO '+quote(backup))
} finally { db.close() }
const snapshot = new DatabaseSync(backup,{readOnly:true})
let baseline
try { checks(snapshot); baseline=counts(snapshot) } finally { snapshot.close() }
const expected = hash(backup)
const workDirectory = mkdtempSync(join(dirname(restored), '.restore-'))
const candidate = join(workDirectory, 'quarantine.sqlite')
try {
  copyFileSync(backup,candidate,constants.COPYFILE_EXCL)
  assert.equal(hash(candidate),expected)
  const target = new DatabaseSync(candidate)
  let appliedMigrations
  try {
    target.exec('PRAGMA foreign_keys=ON')
    const version=target.prepare("SELECT version FROM foundation_config WHERE key='schema_version'").get().version
    const directory=new URL('../migrations/',import.meta.url)
    const pending=readdirSync(directory).filter(name=>/^\d{4}_[a-z0-9_]+\.sql$/.test(name)&&Number(name.slice(0,4))>version).sort()
    target.exec('BEGIN IMMEDIATE')
    try {
      for(const name of pending)target.exec(readFileSync(new URL(name,directory),'utf8'))
      const epoch = randomUUID()
      const now = Date.now()
      target.prepare('INSERT INTO restore_quarantine VALUES (1,?,?,?)').run(epoch,expected,now)
      target.prepare('UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL').run(now)
      target.prepare('UPDATE recovery_credentials SET revoked_at=? WHERE revoked_at IS NULL').run(now)
      target.prepare('UPDATE webauthn_challenges SET claimed_at=? WHERE claimed_at IS NULL').run(now)
      target.prepare('UPDATE invitations SET revoked_at=? WHERE revoked_at IS NULL AND consumed_at IS NULL').run(now)
      target.prepare('UPDATE account_profiles SET recovery_epoch=recovery_epoch+1').run()
      target.prepare('UPDATE queue_lanes SET epoch=?,version=version+1').run(epoch)
      target.exec('COMMIT')
    } catch(error) {target.exec('ROLLBACK');throw error}
    checks(target)
    assert.deepEqual(counts(target),baseline)
    appliedMigrations = pending.length
  } finally {target.close()}
  copyFileSync(candidate,restored,constants.COPYFILE_EXCL)
  console.log(JSON.stringify({backupSha256:expected,tables:baseline,appliedMigrations,integrity:'ok',epochRotated:true,quarantined:true}))
} finally {rmSync(workDirectory,{recursive:true,force:true})}
