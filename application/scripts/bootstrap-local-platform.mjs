import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const [file,login,flag] = process.argv.slice(2)
if (!file || !/^synthetic-platform-[a-z0-9-]{3,45}$/.test(login??'') || flag!=='--confirm-isolated-synthetic') {
  throw new Error('Usage: bootstrap-local-platform.mjs isolated.sqlite synthetic-platform-operator --confirm-isolated-synthetic')
}
const db=new DatabaseSync(realpathSync(file))
try {
  db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM businesses WHERE slug NOT LIKE 'synthetic-%'").get().n,0)
    assert.equal(db.prepare("SELECT count(*) AS n FROM account_profiles WHERE login_name NOT LIKE 'synthetic-%'").get().n,0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM restore_quarantine').get().n,0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM platform_bootstrap').get().n,0)
    const principal=db.prepare(`SELECT u.id FROM users u JOIN account_profiles p ON p.user_id=u.id
      WHERE u.status='active' AND p.login_name=? AND EXISTS(SELECT 1 FROM credentials c WHERE c.user_id=u.id AND c.revoked_at IS NULL)`).get(login)
    assert.ok(principal,'An existing locally verified passkey account is required')
    const id=randomUUID(),now=Date.now()
    db.prepare("INSERT INTO platform_audit VALUES(?,?,NULL,'platform.bootstrap','Explicit isolated operator bootstrapping',?)").run(id,principal.id,now)
    db.prepare('INSERT INTO platform_bootstrap VALUES(1,?)').run(id)
    db.prepare("INSERT INTO platform_authorities VALUES(?,'operator',?,NULL)").run(principal.id,now)
    db.exec('COMMIT')
    console.log(JSON.stringify({bootstrap:'verified local authority',role:'operator',reverifyPasskey:true}))
  } catch(error) {db.exec('ROLLBACK');throw error}
} finally {db.close()}
