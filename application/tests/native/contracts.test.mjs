import { fork } from 'node:child_process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

const read = file => readFileSync(new URL(file, import.meta.url), 'utf8')
const identity = read('../../migrations/0001_identity_and_tenancy.sql')
const transactions = read('../../migrations/0002_audit_receipts_and_outbox.sql')
const reservationRules = read('../fixtures/reservations.sql')
const add = 'INSERT INTO reservations VALUES (?,?,?,?,?,?,?)'

const seedIdentity = `
  INSERT INTO users VALUES ('actor','active');
  INSERT INTO businesses VALUES ('alpha','alpha-fixture','active'), ('beta','beta-fixture','active');
  INSERT INTO branches (business_id,id,display_name) VALUES
    ('alpha','north','North'), ('alpha','west','West'), ('beta','north','Beta');
`
const seedResources = `
  INSERT INTO reservable_resources VALUES ('alpha','shared'), ('beta','shared'), ('alpha','separate');
  INSERT INTO resource_branches VALUES ('alpha','north','shared'), ('alpha','west','shared'),
    ('beta','north','shared'), ('alpha','north','separate');
`

function open(t) {
  const parent = resolve(tmpdir())
  const folder = mkdtempSync(join(parent, 'queue-foundation-native-'))
  assert.equal(resolve(folder, '..'), parent)
  const path = join(folder, 'test.sqlite')
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000')
  t.after(() => { db.close(); rmSync(folder, { recursive: true, force: true }) })
  return { db, path }
}

function apply(db, statements) {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(statements)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

async function inParallel(path, operations) {
  const agents = operations.map(operation => {
    const worker = fork(new URL('./connection-worker.mjs', import.meta.url), [path], { silent: true })
    worker.stderr.resume()
    worker.stdout.resume()
    const exit = once(worker, 'exit')
    const ready = Promise.race([
      once(worker, 'message'),
      exit.then(([code]) => { throw new Error('SQLite child exited before ready: ' + code) }),
    ])
    return { operation, worker, ready, exit }
  })
  try {
    await Promise.all(agents.map(agent => agent.ready))
    const results = agents.map(async ({ worker, operation, exit }) => {
      const result = Promise.race([
        once(worker, 'message'),
        exit.then(([code]) => { throw new Error('SQLite child exited before result: ' + code) }),
      ])
      worker.send(operation)
      const [reply] = await result
      return reply
    })
    return await Promise.all(results)
  } finally {
    for (const { worker } of agents) if (worker.connected) worker.disconnect()
    await Promise.all(agents.map(agent => agent.exit))
  }
}

test('fresh schema and transactional upgrade retain prior rows and enforce tenant relationships', t => {
  const fresh = open(t).db
  apply(fresh, identity + transactions)
  assert.equal(fresh.prepare('SELECT version FROM foundation_config').get().version, 2)

  const { db } = open(t)
  apply(db, identity)
  db.exec(seedIdentity)
  db.exec("INSERT INTO roles VALUES ('alpha','owner','Owner'),('beta','foreign','Foreign')")
  assert.throws(() => db.exec("INSERT INTO memberships VALUES ('alpha','actor','foreign','active')"), /FOREIGN KEY/i)
  db.exec("INSERT INTO memberships VALUES ('alpha','actor','owner','active')")
  assert.throws(() => db.exec("INSERT INTO branch_grants VALUES ('beta','north','actor','foreign')"), /FOREIGN KEY/i)
  assert.throws(() => apply(db, "UPDATE foundation_config SET version=99; INSERT INTO impossible VALUES (1);"))
  assert.equal(db.prepare('SELECT version FROM foundation_config').get().version, 1)
  apply(db, transactions)
  assert.equal(db.prepare('SELECT version FROM foundation_config').get().version, 2)
  assert.equal(db.prepare('SELECT count(*) AS n FROM branches').get().n, 3)
  assert.equal(db.prepare('SELECT role_id FROM memberships').get().role_id, 'owner')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('reservation INSERT and UPDATE guard half-open windows, states, shared resources and tenants', t => {
  const { db } = open(t)
  apply(db, identity + seedIdentity + reservationRules + seedResources)
  const write = (...args) => db.prepare(add).run(...args)
  write('alpha','existing','north','shared',10,20,'booked')
  write('alpha','adjacent','west','shared',20,30,'held')
  write('alpha','draft','north','shared',12,15,'draft')
  write('alpha','different','north','separate',12,15,'booked')
  write('beta','existing','north','shared',12,15,'booked')
  assert.throws(() => write('alpha','overlap','west','shared',19,21,'booked'), /reservation_overlap/)
  assert.throws(() => db.exec("UPDATE reservations SET starts_at=18 WHERE business_id='alpha' AND id='adjacent'"), /reservation_overlap/)
  assert.throws(() => db.exec("UPDATE reservations SET resource_id='shared' WHERE business_id='alpha' AND id='different'"), /reservation_overlap/)
  assert.throws(() => db.exec("UPDATE reservations SET state='held' WHERE business_id='alpha' AND id='draft'"), /reservation_overlap/)
  assert.throws(() => db.exec("UPDATE reservations SET branch_id='west' WHERE business_id='alpha' AND id='different'"), /FOREIGN KEY/i)
  assert.throws(() => db.exec("UPDATE reservations SET business_id='beta' WHERE business_id='alpha' AND id='draft'"), /reservation_identity_immutable/)
  const restored = db.prepare("SELECT starts_at, ends_at, state FROM reservations WHERE business_id='alpha' AND id='adjacent'").get()
  assert.deepEqual({ ...restored }, { starts_at: 20, ends_at: 30, state: 'held' })
  db.exec("UPDATE reservations SET state='cancelled' WHERE business_id='alpha' AND id='existing'")
  db.exec("UPDATE reservations SET state='booked' WHERE business_id='alpha' AND id='draft'")
  assert.equal(db.prepare("SELECT count(*) AS n FROM reservations WHERE state='booked'").get().n, 3)
})

test('independent SQLite processes serialize competing insert, reschedule and resource reassignment', { timeout: 30_000 }, async t => {
  const { db, path } = open(t)
  apply(db, identity + seedIdentity + reservationRules + seedResources)
  db.prepare(add).run('alpha','reschedule','west','shared',1,3,'booked')
  db.prepare(add).run('alpha','reassign','north','separate',20,28,'booked')
  const results = await inParallel(path, [
    { query: add, params: ['alpha','new','north','shared',20,30,'booked'] },
    { query: "UPDATE reservations SET starts_at=20, ends_at=30 WHERE business_id='alpha' AND id='reschedule'", params: [] },
    { query: "UPDATE reservations SET resource_id='shared' WHERE business_id='alpha' AND id='reassign'", params: [] },
  ])
  assert.equal(results.filter(r => r.ok).length, 1)
  for (const failure of results.filter(r => !r.ok)) assert.match(failure.message, /reservation_overlap/)
  assert.equal(db.prepare("SELECT count(*) AS n FROM reservations WHERE resource_id='shared' AND starts_at=20").get().n, 1)

  const insertRace = await inParallel(path, [
    { query: add, params: ['alpha','later-a','north','shared',40,50,'held'] },
    { query: add, params: ['alpha','later-b','west','shared',45,55,'booked'] },
  ])
  assert.equal(insertRace.filter(r => r.ok).length, 1)
  for (const failure of insertRace.filter(r => !r.ok)) assert.match(failure.message, /reservation_overlap/)
})

test('independent native processes reproduce the preserved Phase 0 token allocation and retries', { timeout: 45_000 }, async t => {
  const { db, path } = open(t)
  apply(db, read('../../../phase0-poc/migrations/0000_blushing_steve_rogers.sql') +
    read('../../../phase0-poc/migrations/0001_atomic_invariants.sql') + read('../../../phase0-poc/fixtures/seed.sql'))
  const query = `INSERT INTO queue_entries (tenant_id, branch_id, lane_id, request_id, token)
    SELECT tenant_id, branch_id, id, ?, version + 1 FROM lanes
    WHERE tenant_id='alpha' AND branch_id='north' AND id='general'
    ON CONFLICT (tenant_id, request_id) DO NOTHING RETURNING token`
  const allocated = await inParallel(path, Array.from({ length: 24 }, (_, index) => ({ query, params: ['unique-' + index] })))
  assert.ok(allocated.every(result => result.ok))
  assert.deepEqual(allocated.map(result => result.rows[0].token).sort((a,b) => a - b), Array.from({ length: 24 }, (_, i) => i + 1))
  const repeated = await inParallel(path, Array.from({ length: 6 }, () => ({ query, params: ['repeat'] })))
  assert.ok(repeated.every(result => result.ok))
  assert.deepEqual(repeated.flatMap(result => result.rows.map(row => row.token)), [25])
  assert.equal(db.prepare("SELECT token FROM queue_entries WHERE tenant_id='alpha' AND request_id='repeat'").get().token, 25)
})
