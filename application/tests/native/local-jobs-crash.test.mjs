import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { getPlatformProxy } from 'wrangler'

// Use the compiler pinned by the existing Wrangler dependency.
const { build } = createRequire(import.meta.resolve('wrangler'))('esbuild')

const root = fileURLToPath(new URL('../..', import.meta.url))
const migrationsDir = resolve(root, 'migrations')
const runnerScript = resolve(root, 'scripts/run-local-jobs.mjs')
const env = { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' }

async function applyAllMigrations(persistDir) {
  const storage = resolve(persistDir, 'v3')
  const proxy = await getPlatformProxy({ configPath: resolve(root, 'wrangler.scheduler.jsonc'), persist: { path: storage } })
  try {
    await proxy.env.DB.prepare('SELECT 1').first()
  } finally {
    await proxy.dispose()
  }
  const d1Dir = resolve(storage, 'd1', 'miniflare-D1DatabaseObject')
  const sqliteName = readdirSync(d1Dir).find(name => name.endsWith('.sqlite'))
  assert.ok(sqliteName, 'Expected Miniflare D1 SQLite file')
  const db = new DatabaseSync(resolve(d1Dir, sqliteName))
  try {
    db.exec('PRAGMA foreign_keys=ON')
    const files = readdirSync(migrationsDir).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort()
    db.exec('BEGIN; ' + files.map(name => readFileSync(join(migrationsDir, name), 'utf8')).join('\n') + '\nCOMMIT;')
  } finally {
    db.close()
  }
}

function seedFixture(proxy) {
  return proxy.env.DB.batch([
    proxy.env.DB.prepare("INSERT INTO businesses VALUES('crash-biz','synthetic-crash-biz','active')"),
    proxy.env.DB.prepare("INSERT INTO business_profiles VALUES('crash-biz','{}',1,1,0)"),
    proxy.env.DB.prepare("INSERT INTO branches(business_id,id,display_name) VALUES('crash-biz','main','Main')"),
    proxy.env.DB.prepare("INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone,active) VALUES('crash-biz','main','UTC',1)"),
    proxy.env.DB.prepare("INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active) VALUES('crash-biz','st1','Staff 1','','','[]','[]',1)"),
    proxy.env.DB.prepare(`INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
      price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
      VALUES('crash-biz','svc1','Svc','','appointment',15,0,0,0,'INR',0,1440,'','[]',1)`),
    proxy.env.DB.prepare("INSERT INTO operation_staff_branches VALUES('crash-biz','st1','main')"),
    proxy.env.DB.prepare("INSERT INTO operation_service_staff VALUES('crash-biz','svc1','st1')"),
    proxy.env.DB.prepare("INSERT INTO operation_service_branches VALUES('crash-biz','svc1','main')"),
    proxy.env.DB.prepare("INSERT INTO appointment_job_policy VALUES('crash-biz','main',1,0)"),
    proxy.env.DB.prepare("INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES('crash-biz','main','appointment-no-show',1)"),
    proxy.env.DB.prepare("INSERT INTO appointments VALUES('crash-biz','overdue-1','main','svc1','st1',1,900001,1,900001,'1970-01-01','confirmed','Crash Victim 1','','','{}',printf('%043d',0),0,1)"),
    proxy.env.DB.prepare("INSERT INTO appointments VALUES('crash-biz','overdue-2','main','svc1','st1',1000001,1900001,1000001,1900001,'1970-01-01','confirmed','Crash Victim 2','','','{}',printf('%043d',0),0,1)"),
  ])
}

test('PUB-05: independent process crash recovery (SIGKILL after claim), lease expiry, stale fencing, policy revocation, suspension and DB failure', { timeout: 120_000 }, async t => {
  const persistDir = mkdtempSync(join(tmpdir(), 'queue-pub05-crash-'))
  t.after(() => rmSync(persistDir, { recursive: true, force: true }))
  await applyAllMigrations(persistDir)

  const storage = resolve(persistDir, 'v3')
  {
    const proxy = await getPlatformProxy({ configPath: resolve(root, 'wrangler.scheduler.jsonc'), persist: { path: storage } })
    try { await seedFixture(proxy) } finally { await proxy.dispose() }
  }

  const bundle = join(persistDir, 'pub05-scheduler.mjs')
  await build({
    stdin: { contents: "export { claimLocalJob, finishLocalJob, runLocalScheduler } from './src/business/local-system-jobs';"
      + "export { Store } from './src/persistence/d1/store';", resolveDir: root },
    bundle: true, platform: 'node', format: 'esm', target: 'node24', outfile: bundle,
  })
  function runChild(label, ...extra) {
    const started = performance.now()
    const result = spawnSync(process.execPath,
      [runnerScript, persistDir, '--synthetic-local', '--once', 'appointment-no-show', '--precompiled-test', ...extra],
      { cwd: root, encoding: 'utf8', env, timeout: 45_000 })
    if (env.SAMAYVO_LOCAL_JOB_TRACE === '1' || result.error) {
      t.diagnostic(JSON.stringify({ child:label, elapsedMs:Math.round(performance.now()-started),
        status:result.status,signal:result.signal,error:result.error?.code,stderr:result.stderr }))
    }
    assert.ifError(result.error)
    return result
  }

  // 1. Real child process #1 killed abruptly after persisting generation 1.
  const crashRun = runChild('claim-crash', '--crash-after-claim')
  assert.notEqual(crashRun.status, 0)
  if (process.platform === 'win32') assert.equal(crashRun.status, 1)
  else assert.equal(crashRun.signal, 'SIGKILL')
  assert.match(crashRun.stdout, /"event":"claimed_before_crash"/, crashRun.error?.message ?? crashRun.stderr)
  const claimLine = JSON.parse(crashRun.stdout.trim().split(/\r?\n/).find(line => line.includes('claimed_before_crash')))
  assert.equal(claimLine.claim.generation, 1)

  {
    const check = await getPlatformProxy({ configPath: resolve(root, 'wrangler.scheduler.jsonc'), persist: { path: storage } })
    try {
      const a1 = await check.env.DB.prepare("SELECT status FROM appointments WHERE id='overdue-1'").first()
      assert.equal(a1.status, 'confirmed')
      const runs = await check.env.DB.prepare('SELECT count(*) AS n FROM local_system_job_runs').first()
      assert.equal(runs.n, 0)
    } finally { await check.dispose() }
  }

  // 2. Real child process #2 while generation 1 lease is still active must NOT preempt
  const blockedRun = runChild('blocked')
  assert.equal(blockedRun.status, 0, blockedRun.stderr)
  assert.deepEqual(JSON.parse(blockedRun.stdout.trim().split(/\r?\n/).pop()), { claimed: false, completed: false, capability: 'appointment-no-show' })

  // 3. Expire lease_until in persisted SQLite -> independent child process #3 recovers generation 2
  {
    const expire = await getPlatformProxy({ configPath: resolve(root, 'wrangler.scheduler.jsonc'), persist: { path: storage } })
    try { await expire.env.DB.prepare('UPDATE local_system_job_grants SET lease_until=1').run() } finally { await expire.dispose() }
  }
  const recoveryRun = runChild('recovery')
  assert.equal(recoveryRun.status, 0, recoveryRun.stderr)
  const recoveryJson = JSON.parse(recoveryRun.stdout.trim().split(/\r?\n/).pop())
  assert.equal(recoveryJson.claimed, true)
  assert.equal(recoveryJson.completed, true)
  assert.equal(recoveryJson.capability, 'appointment-no-show')

  // 4. Verify appointments transitioned, generation = 2, duplicate run makes 0 changes, policy revocation & suspension fence future work, and DB error rolls back cleanly
  {
    const verify = await getPlatformProxy({ configPath: resolve(root, 'wrangler.scheduler.jsonc'), persist: { path: storage } })
    try {
      const rows = await verify.env.DB.prepare('SELECT id,status FROM appointments ORDER BY id').all()
      assert.deepEqual(rows.results, [
        { id: 'overdue-1', status: 'no-show' },
        { id: 'overdue-2', status: 'no-show' },
      ])
      const grant = await verify.env.DB.prepare("SELECT generation,failures FROM local_system_job_grants WHERE business_id='crash-biz'").first()
      assert.equal(grant.generation, 2)
      assert.equal(grant.failures, 0)
      const { finishLocalJob, Store } = await import(pathToFileURL(bundle).href)
      assert.equal(await finishLocalJob(new Store(verify.env.DB),claimLine.claim), false)
      assert.equal((await verify.env.DB.prepare('SELECT count(*) AS n FROM local_system_job_runs').first()).n,1)
    } finally { await verify.dispose() }
  }

  // Duplicate execution on empty queue yields no claim and 0 run records added
  const dupRun = runChild('dup')
  assert.equal(dupRun.status, 0, dupRun.stderr)
  assert.deepEqual(JSON.parse(dupRun.stdout.trim().split(/\r?\n/).pop()), { claimed: false, completed: false, capability: 'appointment-no-show' })

  // Policy revocation and business suspension prevent new overdue processing in fresh child processes
  {
    const mutate = await getPlatformProxy({ configPath: resolve(root, 'wrangler.scheduler.jsonc'), persist: { path: storage } })
    try {
      await mutate.env.DB.batch([
        mutate.env.DB.prepare("INSERT INTO appointments VALUES('crash-biz','overdue-3','main','svc1','st1',2000001,2900001,2000001,2900001,'1970-01-01','confirmed','Crash Victim 3','','','{}',printf('%043d',0),0,1)"),
        mutate.env.DB.prepare("UPDATE local_system_job_grants SET next_at=0 WHERE business_id='crash-biz'"),
        mutate.env.DB.prepare("UPDATE appointment_job_policy SET mark_no_show=0 WHERE business_id='crash-biz'"),
      ])
    } finally { await mutate.dispose() }
  }
  const policyRevokedRun = runChild('policyRevoked')
  assert.equal(policyRevokedRun.status, 0, policyRevokedRun.stderr)
  assert.deepEqual(JSON.parse(policyRevokedRun.stdout.trim().split(/\r?\n/).pop()), { claimed: false, completed: false, capability: 'appointment-no-show' })

  {
    const suspend = await getPlatformProxy({ configPath: resolve(root, 'wrangler.scheduler.jsonc'), persist: { path: storage } })
    try {
      await suspend.env.DB.batch([
        suspend.env.DB.prepare("UPDATE appointment_job_policy SET mark_no_show=1 WHERE business_id='crash-biz'"),
        suspend.env.DB.prepare("UPDATE businesses SET status='suspended' WHERE id='crash-biz'"),
      ])
    } finally { await suspend.dispose() }
  }
  const suspendedRun = runChild('suspended')
  assert.equal(suspendedRun.status, 0, suspendedRun.stderr)
  assert.deepEqual(JSON.parse(suspendedRun.stdout.trim().split(/\r?\n/).pop()), { claimed: false, completed: false, capability: 'appointment-no-show' })

  // DB write failure simulation: reactivate business + add failing trigger -> runner fails cleanly without committing partial appointment update
  {
    const dbFail = await getPlatformProxy({ configPath: resolve(root, 'wrangler.scheduler.jsonc'), persist: { path: storage } })
    try {
      await dbFail.env.DB.batch([
        dbFail.env.DB.prepare("UPDATE businesses SET status='active' WHERE id='crash-biz'"),
        dbFail.env.DB.prepare("UPDATE local_system_job_grants SET next_at=0 WHERE business_id='crash-biz'"),
        dbFail.env.DB.prepare("CREATE TRIGGER fail_crash_run BEFORE INSERT ON local_system_job_runs BEGIN SELECT RAISE(ABORT,'synthetic_db_crash'); END"),
      ])
    } finally { await dbFail.dispose() }
  }
  const dbCrashRun = runChild('dbCrash')
  assert.equal(dbCrashRun.status, 0, dbCrashRun.stderr)
  assert.deepEqual(JSON.parse(dbCrashRun.stdout.trim().split(/\r?\n/).pop()), { claimed: true, capability: 'appointment-no-show', completed: false })
  {
    const finalCheck = await getPlatformProxy({ configPath: resolve(root, 'wrangler.scheduler.jsonc'), persist: { path: storage } })
    try {
      const a3 = await finalCheck.env.DB.prepare("SELECT status FROM appointments WHERE id='overdue-3'").first()
      assert.equal(a3.status, 'confirmed')
    } finally { await finalCheck.dispose() }
  }
})
