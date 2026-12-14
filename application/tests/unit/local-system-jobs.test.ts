import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { claimLocalNoShow, finishLocalNoShow, runLocalScheduler } from '../../src/business/local-system-jobs'
import { generateUpcomingTurnNotifications } from '../../src/business/communications'
import { Store } from '../../src/persistence/d1/store'
import { testSQLiteBinding } from '../fixtures/native-sqlite-d1'

it('fences competing system leases, restarts expired work and respects policy and restore changes', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys=ON')
    const migrations = new URL('../../migrations/', import.meta.url)
    for (const file of readdirSync(migrations).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) db.exec(readFileSync(new URL(file, migrations), 'utf8'))
    db.exec(`INSERT INTO businesses VALUES('jobs','synthetic-jobs','active');
      INSERT INTO branches(business_id,id,display_name) VALUES('jobs','main','Main');
      INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone) VALUES('jobs','main','UTC');
      INSERT INTO appointment_job_policy VALUES('jobs','main',1,0);
      INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES('jobs','main','appointment-no-show',1);
      INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active)
        VALUES('jobs','provider','Synthetic provider','','','[]','[]',1);
      INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
        price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
        VALUES('jobs','service','Synthetic service','','appointment',15,0,0,0,'INR',0,2880,'','[]',1);
      INSERT INTO operation_staff_branches VALUES('jobs','provider','main');
      INSERT INTO operation_service_staff VALUES('jobs','service','provider');
      INSERT INTO operation_service_branches VALUES('jobs','service','main');
      INSERT INTO appointments VALUES('jobs','visit','main','service','provider',1,900001,1,900001,'1970-01-01',
        'confirmed','Synthetic visitor','','','{}',printf('%043d',0),0,1);`)
    const firstStore = new Store(testSQLiteBinding(db)), secondStore = new Store(testSQLiteBinding(db))
    const claims = await Promise.all([claimLocalNoShow(firstStore),claimLocalNoShow(secondStore)])
    expect(claims.filter(Boolean)).toHaveLength(1)
    const original = claims.find(Boolean)!
    db.exec('UPDATE local_system_job_grants SET lease_until=1')
    const replacement = await claimLocalNoShow(secondStore)
    expect(replacement?.generation).toBe(original.generation+1)
    expect(await finishLocalNoShow(firstStore,original)).toBe(false)
    expect(await finishLocalNoShow(secondStore,replacement!)).toBe(true)
    expect(db.prepare('SELECT status FROM appointments').get()?.status).toBe('no-show')
    expect(db.prepare('SELECT actor FROM local_system_job_runs').get()?.actor).toBe('system:local-scheduler')
    expect(await runLocalScheduler(secondStore)).toMatchObject({claimed:false,completed:false})
    db.exec('UPDATE local_system_job_grants SET next_at=0')
    const beforePolicy = await claimLocalNoShow(firstStore)
    db.exec('UPDATE appointment_job_policy SET mark_no_show=0; UPDATE appointment_job_policy SET mark_no_show=1;')
    expect(await finishLocalNoShow(firstStore,beforePolicy!)).toBe(false)
    const retry = await claimLocalNoShow(secondStore)
    expect(await finishLocalNoShow(secondStore,retry!,'retry')).toBe(true)
    expect(db.prepare('SELECT failures FROM local_system_job_grants').get()?.failures).toBe(1)
    db.exec('UPDATE local_system_job_grants SET next_at=0; INSERT INTO restore_quarantine VALUES(1,\'review\',printf(\'%064d\',0),0)')
    expect(await claimLocalNoShow(firstStore)).toBeUndefined()
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally { db.close() }
})

it('skips grant lease writes when no work is due in non-empty idle scheduler cycles', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys=ON')
    const migrations = new URL('../../migrations/', import.meta.url)
    for (const file of readdirSync(migrations).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) db.exec(readFileSync(new URL(file, migrations), 'utf8'))
    db.exec(`INSERT INTO businesses VALUES('idle','synthetic-idle','active');
      INSERT INTO branches(business_id,id,display_name) VALUES('idle','main','Main');
      INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone) VALUES('idle','main','UTC');
      INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES
        ('idle','main','waitlist-match',1),
        ('idle','main','upcoming-turn',1),
        ('idle','main','notification-dispatch',1),
        ('idle','main','queue-outbox-repair',1);`)
    const store = new Store(testSQLiteBinding(db))
    const beforeChanges = db.prepare('SELECT total_changes() AS n').get()?.n
    expect(await runLocalScheduler(store)).toMatchObject({ claimed: false, completed: false })
    expect(db.prepare('SELECT total_changes() AS n').get()?.n).toBe(beforeChanges)
    expect(db.prepare('SELECT count(*) AS n FROM local_system_job_runs').get()?.n).toBe(0)
  } finally { db.close() }
})

it('generates consent-gated upcoming-turn notices without duplicate alerts and processes post-service follow-up', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys=ON')
    const migrations = new URL('../../migrations/', import.meta.url)
    for (const file of readdirSync(migrations).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) db.exec(readFileSync(new URL(file, migrations), 'utf8'))
    const dHex = 'x'.repeat(43)
    const now = Date.now()
    db.exec(`INSERT INTO businesses VALUES('notif','synthetic-notif','active');
      INSERT INTO branches(business_id,id,display_name) VALUES('notif','main','Main');
      INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone) VALUES('notif','main','UTC');
      INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active)
        VALUES('notif','provider','Provider','','','[]','[]',1);
      INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
        price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
        VALUES('notif','svc','Svc','','hybrid',15,0,0,0,'INR',0,1440,'','[]',1);
      INSERT INTO operation_staff_branches VALUES('notif','provider','main');
      INSERT INTO operation_service_staff VALUES('notif','svc','provider');
      INSERT INTO operation_service_branches VALUES('notif','svc','main');
      INSERT INTO queue_lanes(business_id,id,branch_id,name,status,mode,epoch) VALUES('notif','lane','main','Desk','open','fcfs','ep-n1');
      INSERT INTO communication_settings(business_id,upcoming_turn_threshold,followup_enabled,followup_delay_minutes,followup_message,updated_at)
        VALUES('notif',2,1,5,'Thanks!',${now});
      INSERT INTO queue_entries(business_id,lane_id,id,branch_id,service_id,source,status,token,local_day,customer_name,guest_digest,joined_at,version)
        VALUES('notif','lane','e1','main','svc','walk-in','waiting',1,'2027-01-04','A','${dHex}',${now - 2000},1),
              ('notif','lane','e2','main','svc','walk-in','waiting',2,'2027-01-04','B','${dHex}',${now - 1000},1);
      INSERT INTO communication_preferences VALUES('notif','walk-in','e2',NULL,'e2',1,${now});`)
    const store = new Store(testSQLiteBinding(db))
    // e2 is at position 2 <= threshold 2 with consent enabled -> generates once
    const first = await generateUpcomingTurnNotifications(store, 'notif', 'main')
    expect(first).toBe(1)
    const second = await generateUpcomingTurnNotifications(store, 'notif', 'main')
    expect(second).toBe(0)
    // Opt-in post-service follow-up outbox created on completion trigger (delay=0 -> due immediately)
    db.exec(`UPDATE queue_entries SET status='called',staff_id='provider',version=2 WHERE id='e2';
      UPDATE queue_entries SET status='serving',started_at=${now},version=3 WHERE id='e2';
      UPDATE queue_entries SET status='completed',completed_at=${now},version=4 WHERE id='e2';`)
    const followups = db.prepare("SELECT count(*) AS n FROM communication_outbox WHERE business_id='notif' AND event='post_service_followup'").get()?.n
    expect(followups).toBe(1)
  } finally { db.close() }
})
