import { expect,test } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync,readdirSync } from 'node:fs'
import { operationalGuard } from '../../src/business/operational-permissions'
import { query } from '../../src/persistence/d1/store'

test('migrated role predicates deny cross-employee, cross-branch and revoked actions',()=>{
  const db=new DatabaseSync(':memory:')
  const files=new URL('../../migrations/',import.meta.url)
  const now=Date.now()
  try {
    db.exec('PRAGMA foreign_keys=ON')
    for(const name of readdirSync(files).filter(name=>name.endsWith('.sql')).sort())db.exec(readFileSync(new URL(name,files),'utf8'))
    db.exec('INSERT INTO users VALUES(\'worker\',\'active\');' +
      "INSERT INTO businesses VALUES('alpha','synthetic-access','active'),('beta','synthetic-other','active');"+
      "INSERT INTO business_profiles VALUES('alpha','{}',1,1,0),('beta','{}',1,1,0);"+
      "INSERT INTO branches(business_id,id,display_name) VALUES('alpha','first','First'),('alpha','second','Second');"+
      "INSERT INTO roles VALUES('alpha','staff','Employee'),('alpha','branch-administrator','Branch administrator');"+
      "INSERT INTO memberships(business_id,user_id,role_id,status,authority_since) VALUES('alpha','worker',NULL,'active',0);"+
      "INSERT INTO branch_grants VALUES('alpha','first','worker','staff');"+
      'INSERT INTO operation_staff(business_id,id,user_id,name,designation,bio,skills,specialisations,active) VALUES'+
      " ('alpha','own','worker','Own','','','[]','[]',1),('alpha','other',NULL,'Other','','','[]','[]',1);"+
      "INSERT INTO operation_staff_branches VALUES('alpha','own','first'),('alpha','own','second'),('alpha','other','first');")
    db.prepare('INSERT INTO sessions(token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at)'+
      " VALUES('synthetic-digest','worker',?,?,'synthetic-session',?,?,?)").run(now,now+600000,now,now+600000,now)
    const allowed=(permission:Parameters<typeof operationalGuard>[2],branch:string,staff:string,business='alpha')=>{
      const scope=operationalGuard({digest:'synthetic-digest',id:'synthetic-session',userId:'worker',loginName:'synthetic',
        authAt:now,expiresAt:now+600000,idleUntil:now+600000,touchedAt:now},business,permission,{branch:query('?',branch),staff:query('?',staff)},true)
      return Boolean(db.prepare('SELECT 1 WHERE '+scope.text).get(...scope.values.map(value=>value instanceof ArrayBuffer?new Uint8Array(value):value)))
    }
    expect(allowed('queue.serve','first','own')).toBe(true)
    expect(allowed('queue.complete','first','other')).toBe(false)
    expect(allowed('queue.serve','second','own')).toBe(false)
    expect(allowed('queue.serve','first','own','beta')).toBe(false)
    expect(allowed('crm.read','first','own')).toBe(false)
    db.exec("UPDATE branch_grants SET role_id='branch-administrator' WHERE business_id='alpha'")
    expect(allowed('queue.configure','first','own')).toBe(true)
    expect(allowed('queue.configure','second','own')).toBe(false)
    expect(allowed('queue.priority','first','own')).toBe(false)
    db.exec("UPDATE memberships SET status='revoked' WHERE business_id='alpha'")
    expect(allowed('queue.configure','first','own')).toBe(false)
  } finally {db.close()}
})
