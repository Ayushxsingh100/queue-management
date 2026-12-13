import { fork } from 'node:child_process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

const read = file => readFileSync(new URL(file, import.meta.url), 'utf8')
const migrations = ['0001_identity_and_tenancy.sql','0002_audit_receipts_and_outbox.sql',
  '0003_identity_lifecycle.sql','0004_business_and_branding.sql'].map(file => read('../../migrations/' + file))
const now = "CAST(unixepoch('subsec')*1000 AS INTEGER)"

function fresh(t, baselineOnly = false) {
  const parent = resolve(tmpdir())
  const directory = mkdtempSync(join(parent, 'queue-identity-native-'))
  assert.equal(resolve(directory, '..'), parent)
  const file = join(directory, 'test.sqlite')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000')
  db.exec(migrations.slice(0, baselineOnly ? 2 : 4).join('\n'))
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  return { db, file }
}

async function independent(file, statements) {
  const childProcesses = statements.map(statement => {
    const child = fork(new URL('./connection-worker.mjs', import.meta.url), [file], { silent: true })
    child.stderr.resume(); child.stdout.resume()
    const exit = once(child, 'exit')
    const answer = () => Promise.race([
      once(child, 'message').then(([value]) => value),
      exit.then(([code]) => { throw new Error('SQLite child exited early with ' + code) }),
    ])
    return { ready: answer(), answer, child, statement, exit }
  })
  try {
    await Promise.all(childProcesses.map(worker => worker.ready))
    return await Promise.all(childProcesses.map(worker => {
      const result = worker.answer()
      worker.child.send(worker.statement)
      return result
    }))
  } finally {
    for (const { child } of childProcesses) if (child.connected) child.disconnect()
    await Promise.all(childProcesses.map(worker => worker.exit))
  }
}

const tenant = `
  INSERT INTO users VALUES('native-first','active'),('native-second','active');
  INSERT INTO businesses VALUES('alpha','alpha-native','active'),('beta','beta-native','active');
  INSERT INTO business_profiles VALUES('alpha','{}',0,1,0),('beta','{}',0,1,0);
  INSERT INTO branches(business_id,id,display_name) VALUES ('alpha','main','Main');
  INSERT INTO roles VALUES ('alpha','owner','Owner'),('alpha','staff','Staff'),('beta','owner','Owner'),('beta','staff','Staff');
  INSERT INTO memberships(business_id,user_id,role_id,status)
    VALUES ('alpha','native-first','owner','active'),('alpha','native-second','owner','active'),('beta','native-first','owner','active');
`

test('additive native upgrade preserves Phase 1 foreign keys and isolates replay expiry from security history', t => {
  const { db } = fresh(t, true)
  db.exec(`INSERT INTO users VALUES ('legacy-user','active');
    INSERT INTO businesses VALUES('legacy','legacy-native','active');
    INSERT INTO branches (business_id,id,display_name) VALUES('legacy','main','Legacy');
    INSERT INTO roles VALUES('legacy','owner','Owner');
    INSERT INTO memberships VALUES('legacy','legacy-user','owner','active');
    INSERT INTO command_receipts VALUES('legacy','main','legacy-user','branch.rename.v1','legacy-key','legacy-command','legacy-hash','{}',0);
    INSERT INTO audit_records VALUES('legacy','main','legacy-command','branch.rename.v1',0);
    INSERT INTO outbox (business_id,branch_id,event_id,kind,payload_json,available_at)
      VALUES('legacy','main','legacy-command','branch.renamed.v1','{}',0);`)
  db.exec('BEGIN IMMEDIATE; ' + migrations.slice(2).join('\n') + '\nCOMMIT;')
  assert.equal(db.prepare('SELECT version FROM foundation_config').get().version, 4)
  assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n, 1)
  assert.throws(() => db.exec('DELETE FROM command_receipts'), /FOREIGN KEY/i)
  assert.throws(() => db.exec('DELETE FROM memberships'), /FOREIGN KEY/i)
  db.exec(`INSERT INTO onboarding_receipts VALUES('legacy-user','native-key','native-hash','native-id','legacy','legacy-native',0);
    INSERT INTO security_events VALUES('event-native','legacy-user','legacy',NULL,'native.audit',0);`)
  db.exec(read('../../operations/cleanup.sql'))
  assert.equal(db.prepare('SELECT count(*) AS n FROM onboarding_receipts WHERE expires_at>?').get(now).n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM onboarding_receipts').get().n, 1)
  assert.throws(()=>db.exec("INSERT INTO onboarding_receipts VALUES('legacy-user','native-key','different','retry','legacy','legacy-native',0)"),
    /UNIQUE constraint failed/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM security_events').get().n, 1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM audit_records').get().n, 1)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('independent owner-removal writes cannot make a tenant ownerless', { timeout: 30_000 }, async t => {
  const { db, file } = fresh(t)
  db.exec(tenant)
  const results = await independent(file, [
    { query: "UPDATE memberships SET status='revoked' WHERE business_id='alpha' AND user_id='native-first' RETURNING user_id", params: [] },
    { query: "UPDATE memberships SET status='revoked' WHERE business_id='alpha' AND user_id='native-second' RETURNING user_id", params: [] },
  ])
  assert.equal(results.filter(result => result.ok).length, 1)
  assert.match(results.find(result => !result.ok).message, /last_active_owner/)
  assert.equal(db.prepare("SELECT count(*) AS n FROM memberships WHERE business_id='alpha' AND status='active'").get().n, 1)
  assert.throws(() => db.exec("UPDATE users SET status='disabled' WHERE id='native-first'"), /last_active_owner/)
  assert.throws(() => db.exec("INSERT INTO invitations(id,code_digest,business_id,role_id,issuer_id,expires_at) VALUES('x','synthetic-digest','beta','staff','native-second',0)"), /FOREIGN KEY/i)
})

test('independent revocation and active-session-gated mutation serialize; stale authority cannot write afterward', { timeout: 30_000 }, async t => {
  const { db, file } = fresh(t)
  db.exec(tenant)
  db.exec(`INSERT INTO sessions(token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at)
    VALUES('synthetic-digest','native-first',${now},${now}+200000,'native-session',${now},${now}+200000,${now})`)
  const gate = `INSERT INTO security_events(id,actor_id,business_id,event,happened_at)
    SELECT ?,'native-first','alpha','native.sensitive',${now}
    WHERE EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE s.token_digest='synthetic-digest' AND s.user_id='native-first' AND s.public_id IS NOT NULL
      AND s.revoked_at IS NULL AND s.expires_at>${now} AND s.idle_until>${now} AND u.status='active')
    RETURNING id`
  const results = await independent(file, [
    { query: gate, params: ['native-before-revocation'] },
    { query: `UPDATE sessions SET revoked_at=${now} WHERE public_id='native-session' RETURNING public_id`, params: [] },
  ])
  assert.ok(results.every(result => result.ok))
  assert.equal(results[1].rows.length, 1)
  assert.equal(db.prepare(gate).all('native-stale').length, 0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM security_events WHERE event='native.sensitive'").get().n, results[0].rows.length)
})

test('independent one-use claims admit only one winner for challenges, recovery digests and invitation codes', { timeout: 30_000 }, async t => {
  const { db, file } = fresh(t)
  db.exec(tenant)
  db.exec(`INSERT INTO webauthn_challenges(id,kind,challenge,origin,rp_id,expires_at)
    VALUES('native-claim','signin','synthetic-challenge','http://localhost:8793','localhost',${now}+200000);
    INSERT INTO recovery_credentials(secret_digest,user_id,issued_at,expires_at)
    VALUES('native-recovery','native-first',${now},${now}+200000);
    INSERT INTO invitations(id,code_digest,business_id,role_id,issuer_id,expires_at)
    VALUES('native-invite','native-invite-digest','alpha','staff','native-first',${now}+200000);`)
  const statements = [
    `UPDATE webauthn_challenges SET claimed_at=${now} WHERE id='native-claim' AND claimed_at IS NULL AND expires_at>${now} RETURNING id`,
    `UPDATE recovery_credentials SET consumed_at=${now} WHERE secret_digest='native-recovery' AND consumed_at IS NULL AND expires_at>${now} RETURNING user_id`,
    `UPDATE invitations SET consumed_at=${now} WHERE id='native-invite' AND consumed_at IS NULL AND expires_at>${now} RETURNING id`,
  ]
  for (const query of statements) {
    const result = await independent(file, [{ query, params: [] }, { query, params: [] }])
    assert.ok(result.every(entry => entry.ok))
    assert.equal(result.flatMap(entry => entry.rows).length, 1)
  }
})
