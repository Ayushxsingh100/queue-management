import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { loadProofApp, proveRecurringIsolation } from '../fixtures/recurring-isolation-proof.mjs'

test('v53 isolates failing work, preserves exact replay and quarantines the populated scheduler history',async t=>{
  const folder=mkdtempSync(join(tmpdir(),'samayvo-recurring-sqlite-'))
  const source=join(folder,'source.sqlite'), snapshot=join(folder,'backup.sqlite'), restored=join(folder,'quarantine.sqlite')
  const native=new DatabaseSync(source)
  try {
    const app=await loadProofApp(folder)
    const db=app.testSQLiteBinding(native)
    await proveRecurringIsolation(app,db,sql=>native.exec(sql),value=>t.diagnostic(JSON.stringify(value)))
    const past=Date.now()-172800000
    native.prepare(`INSERT INTO appointments VALUES('alpha','restore-leased','east','service','a',?,?,?,?,?,
      'confirmed','Synthetic restored visit','','','[]',printf('%043d',0),0,1)`)
      .run(past,past+1800000,past-300000,past+2100000,new Date(past).toISOString().slice(0,10))
    native.exec("UPDATE local_system_job_grants SET next_at=0 WHERE capability='appointment-no-show'")
    const leased=await app.claimLocalJob(new app.Store(db),'appointment-no-show')
    assert.ok(leased)
    const backup=spawnSync(process.execPath,['scripts/backup-restore.mjs',source,snapshot,restored],{encoding:'utf8'})
    assert.equal(backup.status,0,backup.stderr)
    const manifest=JSON.parse(backup.stdout)
    const migrationFiles=readdirSync('migrations').filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort()
    assert.equal(manifest.targetVersion,Number(migrationFiles.at(-1).slice(0,4)))
    assert.equal(manifest.quarantined,true)
    const target=new DatabaseSync(restored)
    try {
      const isolated=new app.Store(app.testSQLiteBinding(target))
      assert.equal(await app.claimLocalJob(isolated,'appointment-no-show'),undefined)
      assert.equal(await app.finishLocalJob(isolated,leased),false)
      for(const table of ['local_system_job_cycles','local_system_job_attempts','local_system_job_replays',
        'local_system_cycle_work','local_system_work_members','local_system_job_runs','local_system_legacy_resolution',
        'local_system_replay_resolutions']) {
        assert.deepEqual(target.prepare('SELECT * FROM '+table).all(),native.prepare('SELECT * FROM '+table).all(),table)
      }
      t.diagnostic(JSON.stringify({schema:manifest.targetVersion,quarantined:true,immutableHistoryTables:8,backupBytes:manifest.backupBytes}))
    } finally {target.close()}
  } finally {
    native.close()
    rmSync(folder,{recursive:true,force:true})
  }
})
