import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { digest, randomSecret } from '../../src/identity/protocol'

test('HTTPS candidate opens, reopens and revokes a private appointment from the browser',async({browser})=>{
  const origin='https://localhost:8795'
  const issue=randomSecret(),exchange=randomSecret(),legacy=randomSecret()
  const runtime=new Miniflare(convertV4MiniflareOptions({
    host:'127.0.0.1',port:8795,https:true,workers:[{
    name:'queue-candidate-browser',compatibilityDate:'2026-12-10',
    modules:true,scriptPath:resolve('.wrangler/candidate-fixture/candidate-worker.js'),
    bindings:{APP_MODE:'candidate',CANDIDATE_AUTHORITY:'isolated-local-review',APP_ORIGIN:origin,WEBAUTHN_RP_ID:'localhost'},
    d1Databases:{DB:'queue-candidate-db'},
    durableObjects:{QUEUE_ROOMS:{className:'QueueInvalidationRoom',useSQLite:true}},
    serviceBindings:{ADMISSION:'synthetic-admission-verifier'},
    assets:{directory:resolve('dist'),binding:'ASSETS',routerConfig:{has_user_worker:true},
      run_worker_first:['/api','/api/*','/app','/app/*'],assetConfig:{not_found_handling:'single-page-application'}},
    },{
      name:'synthetic-admission-verifier',compatibilityDate:'2026-12-10',modules:true,
      bindings:{ISSUE:issue,EXCHANGE:exchange},
      script:`const used=new Set();export default {async fetch(request,env){
        const {token,hostname,action}=await request.json()
        const success=hostname==='localhost' && action==='track' && !used.has(token) && (token===env.ISSUE||token===env.EXCHANGE)
        if(success)used.add(token)
        return Response.json({success,hostname:'localhost',action:'track'})
      }}`,
    }],
  }))
  const context=await browser.newContext({ignoreHTTPSErrors:true})
  try {
    const db=await runtime.getD1Database('DB','queue-candidate-browser')
    for(const migration of readdirSync('migrations').filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort()) {
      await db.batch(unstable_splitSqlQuery(readFileSync('migrations/'+migration,'utf8')).map(sql=>db.prepare(sql)))
    }
    const setup=`INSERT INTO businesses VALUES('guest-demo','synthetic-guest-demo','active');
      INSERT INTO business_profiles VALUES('guest-demo','{"name":"Synthetic guest business","timezone":"UTC"}',1,1,0);
      INSERT INTO branches(business_id,id,display_name) VALUES('guest-demo','main','Main');
      INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone) VALUES('guest-demo','main','UTC');
      INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active)
        VALUES('guest-demo','provider','Synthetic provider','','','[]','[]',1);
      INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
        price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
        VALUES('guest-demo','service','Synthetic appointment','','appointment',30,0,0,0,'INR',0,2880,'','[]',1);
      INSERT INTO operation_staff_branches VALUES('guest-demo','provider','main');
      INSERT INTO operation_service_staff VALUES('guest-demo','service','provider');
      INSERT INTO operation_service_branches VALUES('guest-demo','service','main');`
    await db.batch(unstable_splitSqlQuery(setup).map(sql=>db.prepare(sql)))
    const start=Date.now()+86_400_000, end=start+1_800_000
    await db.prepare(`INSERT INTO appointments VALUES('guest-demo','browser-visit','main','service','provider',?,?,?,?,'2026-12-14',
      'confirmed','Synthetic visitor','','','{}',?,0,1)`).bind(start,end,start,end,await digest(legacy)).run()
    const page=await context.newPage()
    await page.goto(origin+'/guest-access/appointment/browser-visit')
    await page.getByLabel('Original visit credential').fill(legacy)
    await page.getByLabel('Issue admission proof').fill(issue)
    await page.getByLabel('Exchange admission proof').fill(exchange)
    await page.getByRole('button',{name:'Open private visit'}).click()
    await expect(page.getByRole('status')).toHaveText('Private visit session opened on this device.')
    expect((await context.cookies()).some(cookie=>cookie.name.startsWith('__Host-queue_guest_') && cookie.secure && cookie.httpOnly && cookie.sameSite==='Strict')).toBe(true)
    await page.reload()
    await expect(page.getByText('Synthetic appointment · confirmed')).toBeVisible()
    await page.getByRole('button',{name:'Revoke device access'}).click()
    await expect(page.getByRole('status')).toHaveText('Private visit session revoked on this device.')
    expect((await db.prepare('SELECT session_digest FROM candidate_guest_access WHERE visit_id=?').bind('browser-visit').first())?.session_digest).toBeNull()
  } finally {await context.close();await runtime.dispose()}
})
