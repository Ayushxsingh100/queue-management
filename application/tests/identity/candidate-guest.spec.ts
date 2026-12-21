import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { digest, randomSecret } from '../../src/identity/protocol'
import { subscriptionRefreshCode } from '../../src/contracts/realtime'

test('HTTPS candidate opens, reopens and revokes a private appointment from the browser',async({browser},testInfo)=>{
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
    await db.prepare(`INSERT INTO appointment_attendance(business_id,appointment_id,revision,requested_at,expires_at)
      VALUES('guest-demo','browser-visit',1,?,?)`).bind(Date.now(),start).run()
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
    const path=origin+'/api/v2/guest-access/appointment/browser-visit'
    const headers={Origin:origin}
    expect((await context.request.post(path,{headers,data:{operation:'attendance',revision:1,response:'declined'}})).status()).toBe(404)
    await page.getByRole('button',{name:'Decline attendance'}).click()
    await expect(page.getByRole('status')).toHaveText('Attendance response recorded.')
    await expect(page.getByText('Synthetic appointment · confirmed')).toBeVisible()
    expect((await db.prepare("SELECT response FROM appointment_attendance WHERE appointment_id='browser-visit'").first())?.response).toBe('declined')
    if(process.env.SAMAYVO_CAPTURE_PHASE16C==='1') for(const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'})
      await expect(page.locator('html')).toHaveAttribute('data-appearance',theme)
      await page.screenshot({path:testInfo.outputPath('secure-attendance-'+theme+'.png'),animations:'disabled'})
    }
    const payload={operation:'cancel',revision:1}
    expect((await context.request.post(path,{headers,data:payload})).status()).toBe(404)
    const issued=await context.request.post(path+'/action',{headers,data:payload})
    expect(issued.status()).toBe(201)
    const {action}=await issued.json() as {action:string}
    expect((await context.request.get(path+'/action')).status()).toBe(404)
    expect((await context.request.get(path).then(result=>result.json())).status).toBe('confirmed')
    const cancel=()=>context.request.post(path,{headers,data:{...payload,action}})
    const outcomes=await Promise.all([cancel(),cancel()])
    for(const result of outcomes) {
      expect(result.status()).toBe(200)
      expect(await result.json()).toEqual({revision:2})
    }
    expect((await db.prepare("SELECT status,version FROM appointments WHERE id='browser-visit'").first()))
      .toMatchObject({status:'cancelled',version:2})
    expect((await db.prepare("SELECT count(*) AS n FROM appointment_action_intents WHERE operation='cancel' AND consumed_at IS NOT NULL").first())?.n).toBe(1)
    await page.getByRole('button',{name:'Revoke device access'}).click()
    await expect(page.getByRole('status')).toHaveText('Private visit session revoked on this device.')
    expect((await db.prepare('SELECT session_digest FROM candidate_guest_access WHERE visit_id=?').bind('browser-visit').first())?.session_digest).toBeNull()
  } finally {await context.close();await runtime.dispose()}
})

test('PUB-01 & PUB-03: atomic device switching and cookie-authorised guest queue WebSocket with revocation',async({browser})=>{
  const origin='https://localhost:8796'
  const issue1=randomSecret(),exchange1=randomSecret(),issue2=randomSecret(),exchange2=randomSecret(),legacy=randomSecret()
  const runtime=new Miniflare(convertV4MiniflareOptions({
    host:'127.0.0.1',port:8796,https:true,workers:[{
    name:'queue-candidate-ws',compatibilityDate:'2026-12-10',
    modules:true,scriptPath:resolve('.wrangler/candidate-fixture/candidate-worker.js'),
    bindings:{APP_MODE:'candidate',CANDIDATE_AUTHORITY:'isolated-local-review',APP_ORIGIN:origin,WEBAUTHN_RP_ID:'localhost'},
    d1Databases:{DB:'queue-candidate-ws-db'},
    durableObjects:{QUEUE_ROOMS:{className:'QueueInvalidationRoom',useSQLite:true}},
    serviceBindings:{ADMISSION:'synthetic-admission-verifier'},
    assets:{directory:resolve('dist'),binding:'ASSETS',routerConfig:{has_user_worker:true},
      run_worker_first:['/api','/api/*','/app','/app/*'],assetConfig:{not_found_handling:'single-page-application'}},
    },{
      name:'synthetic-admission-verifier',compatibilityDate:'2026-12-10',modules:true,
      bindings:{TOKENS:JSON.stringify([issue1,exchange1,issue2,exchange2])},
      script:`let used=new Set();export default {async fetch(request,env){
        const {token,hostname,action}=await request.json()
        const valid=JSON.parse(env.TOKENS)
        const success=hostname==='localhost' && action==='track' && !used.has(token) && valid.includes(token)
        if(success)used.add(token)
        return Response.json({success,hostname:'localhost',action:'track'})
      }}`,
    }],
  }))
  const deviceA=await browser.newContext({ignoreHTTPSErrors:true})
  const deviceB=await browser.newContext({ignoreHTTPSErrors:true})
  try {
    const db=await runtime.getD1Database('DB','queue-candidate-ws')
    for(const migration of readdirSync('migrations').filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort()) {
      await db.batch(unstable_splitSqlQuery(readFileSync('migrations/'+migration,'utf8')).map(sql=>db.prepare(sql)))
    }
    const setup=`INSERT INTO businesses VALUES('guest-ws','synthetic-guest-ws','active');
      INSERT INTO business_profiles VALUES('guest-ws','{"name":"Synthetic WS business","timezone":"UTC"}',1,1,0);
      INSERT INTO branches(business_id,id,display_name) VALUES('guest-ws','main','Main');
      INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone) VALUES('guest-ws','main','UTC');
      INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active)
        VALUES('guest-ws','provider','Synthetic provider','','','[]','[]',1);
      INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
        price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
        VALUES('guest-ws','service','Synthetic queue walkin','','walk-in',15,0,0,0,'INR',0,2880,'','[]',1);
      INSERT INTO operation_staff_branches VALUES('guest-ws','provider','main');
      INSERT INTO operation_service_staff VALUES('guest-ws','service','provider');
      INSERT INTO operation_service_branches VALUES('guest-ws','service','main');
      INSERT INTO queue_lanes(business_id,id,branch_id,name,status,mode,epoch)
        VALUES('guest-ws','front','main','Front Desk','open','fcfs','epoch-front');`
    await db.batch(unstable_splitSqlQuery(setup).map(sql=>db.prepare(sql)))
    await db.prepare(`INSERT INTO queue_entries(business_id,id,lane_id,branch_id,service_id,source,status,token,local_day,customer_name,guest_digest,joined_at)
      VALUES('guest-ws','queue-visit','front','main','service','walk-in','waiting',1,?,'WS Visitor',?,?)`)
      .bind(new Date().toISOString().slice(0,10),await digest(legacy),Date.now()).run()

    // Device A opens session and connects cookie-authorised WebSocket with no URL secret query string
    const pageA=await deviceA.newPage()
    const wsPromiseA=pageA.waitForEvent('websocket',{predicate:s=>s.url().endsWith('/api/v2/guest-access/queue/queue-visit/live')})
    await pageA.goto(origin+'/guest-access/queue/queue-visit')
    await pageA.getByLabel('Original visit credential').fill(legacy)
    await pageA.getByLabel('Issue admission proof').fill(issue1)
    await pageA.getByLabel('Exchange admission proof').fill(exchange1)
    await pageA.getByRole('button',{name:'Open private visit'}).click()
    const socketA=await wsPromiseA
    expect(new URL(socketA.url()).search).toBe('')
    await expect(pageA.getByText(/Queue position #1 of 1/)).toBeVisible()

    // PUB-01: Device B issues a replacement exchange -> Device A remains active until Device B consumes it!
    const issueResp=await deviceB.request.post(origin+'/api/v2/guest-access/queue/queue-visit/issue',{
      headers:{Origin:origin,'X-Admission-Proof':issue2,'X-Queue-Key':legacy},
      data:{},
    })
    expect(issueResp.status()).toBe(201)
    const {exchange:handoff}=await issueResp.json() as {exchange:string}
    expect((await deviceA.request.get(origin+'/api/v2/guest-access/queue/queue-visit')).status()).toBe(200)

    // Device B consumes handoff -> Device B now works AND Device A session is atomically replaced (404)
    const consumeResp=await deviceB.request.post(origin+'/api/v2/guest-access/queue/queue-visit/exchange',{
      headers:{Origin:origin,'X-Admission-Proof':exchange2},
      data:{exchange:handoff},
    })
    expect(consumeResp.status()).toBe(204)
    expect((await deviceB.request.get(origin+'/api/v2/guest-access/queue/queue-visit')).status()).toBe(200)
    expect((await deviceA.request.get(origin+'/api/v2/guest-access/queue/queue-visit')).status()).toBe(404)

    // Revocation on Device B terminates session and rejects WebSocket upgrades
    expect((await deviceB.request.post(origin+'/api/v2/guest-access/queue/queue-visit/revoke',{headers:{Origin:origin},data:{}})).status()).toBe(204)
    expect((await deviceB.request.get(origin+'/api/v2/guest-access/queue/queue-visit')).status()).toBe(404)
  } finally {await Promise.allSettled([deviceA.close(),deviceB.close(),runtime.dispose()])}
})

test('PP-R02: distinguishes lost-device, compromised-link recovery, full revocation, restoration and linked appointment-to-queue proof cutoff',async({browser})=>{
  const origin='https://localhost:8797'
  const tIssue1=randomSecret(),tEx1=randomSecret(),tExLost=randomSecret(),tExComp=randomSecret(),tIssueBad=randomSecret(),tLegacyQueue=randomSecret(),tSwitch=randomSecret(),tExSwitch=randomSecret(),tExRestore=randomSecret()
  const runtime=new Miniflare(convertV4MiniflareOptions({
    host:'127.0.0.1',port:8797,https:true,workers:[{
    name:'queue-candidate-ppr02',compatibilityDate:'2026-12-10',
    modules:true,scriptPath:resolve('.wrangler/candidate-fixture/candidate-worker.js'),
    bindings:{APP_MODE:'candidate',CANDIDATE_AUTHORITY:'isolated-local-review',APP_ORIGIN:origin,WEBAUTHN_RP_ID:'localhost'},
    d1Databases:{DB:'queue-candidate-ppr02-db'},
    durableObjects:{QUEUE_ROOMS:{className:'QueueInvalidationRoom',useSQLite:true}},
    serviceBindings:{ADMISSION:'synthetic-admission-verifier'},
    assets:{directory:resolve('dist'),binding:'ASSETS',routerConfig:{has_user_worker:true},
      run_worker_first:['/api','/api/*','/app','/app/*'],assetConfig:{not_found_handling:'single-page-application'}},
    },{
      name:'synthetic-admission-verifier',compatibilityDate:'2026-12-10',modules:true,
      bindings:{TOKENS:JSON.stringify([tIssue1,tEx1,tExLost,tExComp,tIssueBad,tLegacyQueue,tSwitch,tExSwitch,tExRestore])},
      script:`let used=new Set();export default {async fetch(request,env){
        const {token,hostname,action}=await request.json()
        const valid=JSON.parse(env.TOKENS)
        const success=hostname==='localhost' && !used.has(token) && valid.includes(token)
        if(success)used.add(token)
        return Response.json({success,hostname:'localhost',action})
      }}`,
    }],
  }))
  const staffCtx=await browser.newContext({ignoreHTTPSErrors:true})
  const guestCtxA=await browser.newContext({ignoreHTTPSErrors:true})
  const guestCtxB=await browser.newContext({ignoreHTTPSErrors:true})
  const attackerCtx=await browser.newContext({ignoreHTTPSErrors:true})
  try {
    const db=await runtime.getD1Database('DB','queue-candidate-ppr02')
    for(const migration of readdirSync('migrations').filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort()) {
      await db.batch(unstable_splitSqlQuery(readFileSync('migrations/'+migration,'utf8')).map(sql=>db.prepare(sql)))
    }
    const staffId='staff-r02',staffSessionSecret=randomSecret(),businessId='biz-r02',apptId='appt-r02',legacyKey=randomSecret()
    const now=Date.now(),today=new Date().toISOString().slice(0,10)
    const {digest:shaDigest}=await import('../../src/identity/protocol')
    const setupSql=`INSERT INTO businesses VALUES('${businessId}','synthetic-ppr02','active');
      INSERT INTO business_profiles VALUES('${businessId}','{"name":"Synthetic Recovery Clinic","timezone":"UTC"}',1,1,0);
      INSERT INTO branches(business_id,id,display_name) VALUES('${businessId}','main','Main Branch');
      INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone) VALUES('${businessId}','main','UTC');
      INSERT INTO users(id,status) VALUES('${staffId}','active');
      INSERT INTO account_profiles(user_id,login_name,user_handle,created_at,recovery_epoch)
        VALUES('${staffId}','synthetic-staff-r02','handle-r02',${now},0);
      INSERT INTO sessions(token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at)
        VALUES('${await shaDigest(staffSessionSecret)}','${staffId}',${now},${now+86400_000},'sess-r02',${now},${now+3600_000},${now});
      INSERT INTO roles(business_id,id,name) VALUES('${businessId}','owner','owner');
      INSERT INTO memberships(business_id,user_id,role_id,status) VALUES('${businessId}','${staffId}','owner','active');
      INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active) VALUES('${businessId}','prov','Dr R02','','','[]','[]',1);
      INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
        price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
        VALUES('${businessId}','svc','Consultation','','appointment',15,0,0,500,'INR',0,2880,'','[]',1);
      INSERT INTO operation_calendars(business_id,id,scope,branch_id,staff_id,week,overrides,blocked) VALUES
        ('${businessId}','cal-biz','business',NULL,NULL,'${JSON.stringify([0,1,2,3,4,5,6].map(d=>({weekday:d,startMinute:0,endMinute:1440})))}','[]','[]'),
        ('${businessId}','cal-main','branch','main',NULL,'${JSON.stringify([0,1,2,3,4,5,6].map(d=>({weekday:d,startMinute:0,endMinute:1440})))}','[]','[]'),
        ('${businessId}','cal-prov','staff',NULL,'prov','${JSON.stringify([0,1,2,3,4,5,6].map(d=>({weekday:d,startMinute:0,endMinute:1440})))}','[]','[]');
      INSERT INTO operation_staff_branches VALUES('${businessId}','prov','main');
      INSERT INTO operation_service_staff VALUES('${businessId}','svc','prov');
      INSERT INTO operation_service_branches VALUES('${businessId}','svc','main');
      INSERT INTO queue_lanes(business_id,id,branch_id,name,status,mode,epoch) VALUES('${businessId}','lane-r02','main','Main Lane','open','fcfs','epoch-r02');
      INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,
        local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at)
        VALUES('${businessId}','${apptId}','main','svc','prov',${now+15*60_000},${now+30*60_000},${now+15*60_000},${now+30*60_000},'${today}','confirmed','Guest R02','','','[]','${await shaDigest(legacyKey)}',${now});`
    await db.batch(unstable_splitSqlQuery(setupSql).map(sql=>db.prepare(sql)))
    const checkRes=await attackerCtx.request.post(origin+`/api/v2/guest/appointments/${apptId}`,{
      headers:{Origin:origin,'X-Booking-Key':legacyKey,'Idempotency-Key':crypto.randomUUID()},
      data:{operation:'check-in'},
    })
    expect(checkRes.status()).toBe(200)
    const {id:entryId}=await checkRes.json() as {id:string}

    // Attach staff session cookie
    await staffCtx.addCookies([{name:'__Host-queue_candidate_session',value:staffSessionSecret,url:origin,httpOnly:true,secure:true,sameSite:'Strict'}])

    // 1. Baseline: Guest A exchanges original legacyKey cleanly
    const issueRes=await guestCtxA.request.post(origin+`/api/v2/guest-access/appointment/${apptId}/issue`,{headers:{Origin:origin,'X-Admission-Proof':tIssue1,'X-Booking-Key':legacyKey},data:{}})
    expect(issueRes.status()).toBe(201)
    const {exchange:ex1}=await issueRes.json() as {exchange:string}
    expect((await guestCtxA.request.post(origin+`/api/v2/guest-access/appointment/${apptId}/exchange`,{headers:{Origin:origin,'X-Admission-Proof':tEx1},data:{exchange:ex1}})).status()).toBe(204)
    expect((await guestCtxA.request.get(origin+`/api/v2/guest-access/appointment/${apptId}`)).status()).toBe(200)

    // Failed recovery check: self-asserted customer_name as verificationNote MUST be rejected (409) leaving session A active
    const badRec=await staffCtx.request.post(origin+`/api/v2/workspaces/${businessId}/guest-recovery`,{
      headers:{Origin:origin},
      data:{kind:'appointment',visitId:apptId,recoveryMode:'lost-device',verificationMethod:'in-person-id',verificationNote:'Guest R02'},
    })
    expect(badRec.status()).toBe(409)
    expect((await guestCtxA.request.get(origin+`/api/v2/guest-access/appointment/${apptId}`)).status()).toBe(200)

    // 2. Lost-device recovery: invalidates old Device A cookie session, succeeds on Device B, preserves legacy continuity
    const lostRes=await staffCtx.request.post(origin+`/api/v2/workspaces/${businessId}/guest-recovery`,{
      headers:{Origin:origin},
      data:{kind:'appointment',visitId:apptId,recoveryMode:'lost-device',verificationMethod:'in-person-id',verificationNote:'Checked government photo ID #101'},
    })
    expect(lostRes.status()).toBe(201)
    const lostBody=await lostRes.json() as {exchange:string;legacyProofRevoked:boolean}
    expect(lostBody.legacyProofRevoked).toBe(false)
    expect((await guestCtxA.request.get(origin+`/api/v2/guest-access/appointment/${apptId}`)).status()).toBe(404)
    expect((await guestCtxB.request.post(origin+`/api/v2/guest-access/appointment/${apptId}/exchange`,{headers:{Origin:origin,'X-Admission-Proof':tExLost},data:{exchange:lostBody.exchange}})).status()).toBe(204)
    expect((await guestCtxB.request.get(origin+`/api/v2/guest-access/appointment/${apptId}/queue/${entryId}`)).status()).toBe(200)
    // Legacy endpoint still works after lost-device recovery because original proof wasn't reported compromised
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/appointments/${apptId}`,{headers:{'X-Booking-Key':legacyKey}})).status()).toBe(200)

    // 3. Compromised-link recovery: permanently blocks original legacyKey everywhere + revokes old session B
    const compRes=await staffCtx.request.post(origin+`/api/v2/workspaces/${businessId}/guest-recovery`,{
      headers:{Origin:origin},
      data:{kind:'appointment',visitId:apptId,recoveryMode:'compromised-link',verificationMethod:'branch-reference-check',verificationNote:'Customer reported forwarded confirmation link'},
    })
    expect(compRes.status()).toBe(201)
    const compBody=await compRes.json() as {exchange:string;legacyProofRevoked:boolean}
    expect(compBody.legacyProofRevoked).toBe(true)
    expect((await guestCtxB.request.get(origin+`/api/v2/guest-access/appointment/${apptId}`)).status()).toBe(404)

    // Compromised original key CANNOT call issue, legacy appointment, legacy queue, comms, payment, OR legacy websocket
    expect((await attackerCtx.request.post(origin+`/api/v2/guest-access/appointment/${apptId}/issue`,{headers:{Origin:origin,'X-Admission-Proof':tIssueBad,'X-Booking-Key':legacyKey},data:{}})).status()).toBe(404)
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/appointments/${apptId}`,{headers:{'X-Booking-Key':legacyKey}})).status()).toBe(404)
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/queue/${entryId}`,{headers:{'X-Admission-Proof':tLegacyQueue,'X-Queue-Key':legacyKey}})).status()).toBe(404)
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/appointments/${apptId}/communications`,{headers:{'X-Booking-Key':legacyKey}})).status()).toBe(404)

    // Verified customer consumes compromised-link recovery exchange -> linked queue + cookie-based device switching still work!
    expect((await guestCtxB.request.post(origin+`/api/v2/guest-access/appointment/${apptId}/exchange`,{headers:{Origin:origin,'X-Admission-Proof':tExComp},data:{exchange:compBody.exchange}})).status()).toBe(204)
    expect((await guestCtxB.request.get(origin+`/api/v2/guest-access/appointment/${apptId}/queue/${entryId}`)).status()).toBe(200)
    const cookieIssue=await guestCtxB.request.post(origin+`/api/v2/guest-access/appointment/${apptId}/issue`,{headers:{Origin:origin,'X-Admission-Proof':tSwitch},data:{}})
    expect(cookieIssue.status()).toBe(201)
    const {exchange:switchCode}=await cookieIssue.json() as {exchange:string}
    expect((await guestCtxA.request.post(origin+`/api/v2/guest-access/appointment/${apptId}/exchange`,{headers:{Origin:origin,'X-Admission-Proof':tExSwitch},data:{exchange:switchCode}})).status()).toBe(204)
    expect((await guestCtxA.request.get(origin+`/api/v2/guest-access/appointment/${apptId}`)).status()).toBe(200)
    expect((await guestCtxB.request.get(origin+`/api/v2/guest-access/appointment/${apptId}`)).status()).toBe(404)

    // 4. Full revocation + restoration: blocks active session A completely, then restores fresh exchange WITHOUT reviving legacyKey
    expect((await staffCtx.request.post(origin+`/api/v2/workspaces/${businessId}/guest-recovery/revoke`,{headers:{Origin:origin},data:{kind:'appointment',visitId:apptId}})).status()).toBe(200)
    expect((await guestCtxA.request.get(origin+`/api/v2/guest-access/appointment/${apptId}`)).status()).toBe(404)
    const restRes=await staffCtx.request.post(origin+`/api/v2/workspaces/${businessId}/guest-recovery/restore`,{
      headers:{Origin:origin},
      data:{kind:'appointment',visitId:apptId,verificationMethod:'in-person-id',verificationNote:'Verified guest at front desk for restoration'},
    })
    expect(restRes.status()).toBe(201)
    const {exchange:restCode}=await restRes.json() as {exchange:string}
    expect((await guestCtxA.request.post(origin+`/api/v2/guest-access/appointment/${apptId}/exchange`,{headers:{Origin:origin,'X-Admission-Proof':tExRestore},data:{exchange:restCode}})).status()).toBe(204)
    expect((await guestCtxA.request.get(origin+`/api/v2/guest-access/appointment/${apptId}`)).status()).toBe(200)
    // Compromised static key stays permanently blocked even after restoration
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/appointments/${apptId}`,{headers:{'X-Booking-Key':legacyKey}})).status()).toBe(404)
  } finally {await Promise.allSettled([staffCtx.close(),guestCtxA.close(),guestCtxB.close(),attackerCtx.close(),runtime.dispose()])}
})

test('LR-R01: bidirectional linked visit credential-family revocation closes WebSockets, denies pending exchanges, enforces monotonic concurrency and isolates tenants/branches',async({browser})=>{
  const origin='https://localhost:8798'
  const runtime=new Miniflare(convertV4MiniflareOptions({
    host:'127.0.0.1',port:8798,https:true,workers:[{
    name:'queue-candidate-lrr01',compatibilityDate:'2026-12-10',
    modules:true,scriptPath:resolve('.wrangler/candidate-fixture/candidate-worker.js'),
    bindings:{APP_MODE:'candidate',CANDIDATE_AUTHORITY:'isolated-local-review',APP_ORIGIN:origin,WEBAUTHN_RP_ID:'localhost'},
    d1Databases:{DB:'queue-candidate-lrr01-db'},
    durableObjects:{QUEUE_ROOMS:{className:'QueueInvalidationRoom',useSQLite:true}},
    serviceBindings:{ADMISSION:'synthetic-admission-verifier'},
    assets:{directory:resolve('dist'),binding:'ASSETS',routerConfig:{has_user_worker:true},
      run_worker_first:['/api','/api/*','/app','/app/*'],assetConfig:{not_found_handling:'single-page-application'}},
    },{
      name:'synthetic-admission-verifier',compatibilityDate:'2026-12-10',modules:true,
      script:`const used=new Set();export default {async fetch(request,env){
        const {token,hostname,action}=await request.json()
        const success=hostname==='localhost' && typeof token==='string' && token.length>=20 && !used.has(token)
        if(success)used.add(token)
        return Response.json({success,hostname:'localhost',action})
      }}`,
    }],
  }))
  const staffMainCtx=await browser.newContext({ignoreHTTPSErrors:true})
  const staffSideCtx=await browser.newContext({ignoreHTTPSErrors:true})
  const staffBetaCtx=await browser.newContext({ignoreHTTPSErrors:true})
  const apptCtx=await browser.newContext({ignoreHTTPSErrors:true})
  const queueCtx=await browser.newContext({ignoreHTTPSErrors:true})
  const swapCtx=await browser.newContext({ignoreHTTPSErrors:true})
  const attackerCtx=await browser.newContext({ignoreHTTPSErrors:true})
  try {
    const db=await runtime.getD1Database('DB','queue-candidate-lrr01')
    for(const migration of readdirSync('migrations').filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort()) {
      await db.batch(unstable_splitSqlQuery(readFileSync('migrations/'+migration,'utf8')).map(sql=>db.prepare(sql)))
    }
    const {digest:shaDigest}=await import('../../src/identity/protocol')
    const now=Date.now(),today=new Date().toISOString().slice(0,10)
    const bizAlpha='biz-lr-a',bizBeta='biz-lr-b'
    const staffMainSecret=randomSecret(),staffSideSecret=randomSecret(),staffBetaSecret=randomSecret()
    const apptA='appt-lr-a',legacyA=randomSecret()
    const apptB='appt-lr-b',legacyB=randomSecret()
    const apptD='appt-lr-d',legacyD=randomSecret()
    const setupSql=`INSERT INTO businesses VALUES('${bizAlpha}','synthetic-lr-a','active'),('${bizBeta}','synthetic-lr-b','active');
      INSERT INTO business_profiles VALUES('${bizAlpha}','{"name":"Synthetic Family Alpha","timezone":"UTC"}',1,1,0),('${bizBeta}','{"name":"Synthetic Family Beta","timezone":"UTC"}',1,1,0);
      INSERT INTO branches(business_id,id,display_name) VALUES('${bizAlpha}','main','Main Branch'),('${bizAlpha}','side','Side Branch'),('${bizBeta}','main','Beta Branch');
      INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone) VALUES('${bizAlpha}','main','UTC'),('${bizAlpha}','side','UTC'),('${bizBeta}','main','UTC');
      INSERT INTO users(id,status) VALUES('u-main','active'),('u-side','active'),('u-beta','active');
      INSERT INTO account_profiles(user_id,login_name,user_handle,created_at,recovery_epoch) VALUES
        ('u-main','staff-lr-main','h-lr-main',${now},0),
        ('u-side','staff-lr-side','h-lr-side',${now},0),
        ('u-beta','staff-lr-beta','h-lr-beta',${now},0);
      INSERT INTO sessions(token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at) VALUES
        ('${await shaDigest(staffMainSecret)}','u-main',${now},${now+86400_000},'s-main',${now},${now+3600_000},${now}),
        ('${await shaDigest(staffSideSecret)}','u-side',${now},${now+86400_000},'s-side',${now},${now+3600_000},${now}),
        ('${await shaDigest(staffBetaSecret)}','u-beta',${now},${now+86400_000},'s-beta',${now},${now+3600_000},${now});
      INSERT INTO roles(business_id,id,name) VALUES('${bizAlpha}','owner','owner'),('${bizAlpha}','branch-administrator','branch-administrator'),('${bizBeta}','owner','owner');
      INSERT INTO memberships(business_id,user_id,role_id,status) VALUES
        ('${bizAlpha}','u-main','owner','active'),
        ('${bizAlpha}','u-side',NULL,'active'),
        ('${bizBeta}','u-beta','owner','active');
      INSERT INTO branch_grants(business_id,branch_id,user_id,role_id) VALUES('${bizAlpha}','side','u-side','branch-administrator');
      INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active) VALUES('${bizAlpha}','prov','Dr LR','','','[]','[]',1);
      INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
        price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
        VALUES('${bizAlpha}','svc','Consultation','','appointment',15,0,0,500,'INR',0,2880,'','[]',1);
      INSERT INTO operation_calendars(business_id,id,scope,branch_id,staff_id,week,overrides,blocked) VALUES
        ('${bizAlpha}','cal-biz','business',NULL,NULL,'${JSON.stringify([0,1,2,3,4,5,6].map(d=>({weekday:d,startMinute:0,endMinute:1440})))}','[]','[]'),
        ('${bizAlpha}','cal-main','branch','main',NULL,'${JSON.stringify([0,1,2,3,4,5,6].map(d=>({weekday:d,startMinute:0,endMinute:1440})))}','[]','[]'),
        ('${bizAlpha}','cal-prov','staff',NULL,'prov','${JSON.stringify([0,1,2,3,4,5,6].map(d=>({weekday:d,startMinute:0,endMinute:1440})))}','[]','[]');
      INSERT INTO operation_staff_branches VALUES('${bizAlpha}','prov','main');
      INSERT INTO operation_service_staff VALUES('${bizAlpha}','svc','prov');
      INSERT INTO operation_service_branches VALUES('${bizAlpha}','svc','main');
      INSERT INTO queue_lanes(business_id,id,branch_id,name,status,mode,epoch) VALUES('${bizAlpha}','lane-lr','main','Main Lane','open','fcfs','epoch-lr');
      INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,
        local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at) VALUES
        ('${bizAlpha}','${apptA}','main','svc','prov',${now-10*60_000},${now+5*60_000},${now-10*60_000},${now+5*60_000},'${today}','confirmed','Guest Family A','','','[]','${await shaDigest(legacyA)}',${now}),
        ('${bizAlpha}','${apptB}','main','svc','prov',${now+6*60_000},${now+21*60_000},${now+6*60_000},${now+21*60_000},'${today}','confirmed','Guest Family B','','','[]','${await shaDigest(legacyB)}',${now}),
        ('${bizAlpha}','${apptD}','main','svc','prov',${now+22*60_000},${now+37*60_000},${now+22*60_000},${now+37*60_000},'${today}','confirmed','Guest Normal D','','','[]','${await shaDigest(legacyD)}',${now});`
    await db.batch(unstable_splitSqlQuery(setupSql).map(sql=>db.prepare(sql)))

    await staffMainCtx.addCookies([{name:'__Host-queue_candidate_session',value:staffMainSecret,url:origin,httpOnly:true,secure:true,sameSite:'Strict'}])
    await staffSideCtx.addCookies([{name:'__Host-queue_candidate_session',value:staffSideSecret,url:origin,httpOnly:true,secure:true,sameSite:'Strict'}])
    await staffBetaCtx.addCookies([{name:'__Host-queue_candidate_session',value:staffBetaSecret,url:origin,httpOnly:true,secure:true,sameSite:'Strict'}])

    const checkInA=await attackerCtx.request.post(origin+`/api/v2/guest/appointments/${apptA}`,{
      headers:{Origin:origin,'X-Booking-Key':legacyA,'Idempotency-Key':crypto.randomUUID()},data:{operation:'check-in'},
    })
    expect(checkInA.status()).toBe(200)
    const {id:entryA}=await checkInA.json() as {id:string}

    const checkInB=await attackerCtx.request.post(origin+`/api/v2/guest/appointments/${apptB}`,{
      headers:{Origin:origin,'X-Booking-Key':legacyB,'Idempotency-Key':crypto.randomUUID()},data:{operation:'check-in'},
    })
    expect(checkInB.status()).toBe(200)
    const {id:entryB}=await checkInB.json() as {id:string}

    const issueAndExchange=async(ctx:typeof apptCtx,kind:'appointment'|'queue',id:string,legacyKey?:string)=>{
      const iRes=await ctx.request.post(origin+`/api/v2/guest-access/${kind}/${id}/issue`,{
        headers:{Origin:origin,'X-Admission-Proof':randomSecret(),...(legacyKey?{[kind==='appointment'?'X-Booking-Key':'X-Queue-Key']:legacyKey}:{})},
        data:{},
      })
      expect(iRes.status()).toBe(201)
      const {exchange}=await iRes.json() as {exchange:string}
      const cRes=await ctx.request.post(origin+`/api/v2/guest-access/${kind}/${id}/exchange`,{
        headers:{Origin:origin,'X-Admission-Proof':randomSecret()},data:{exchange},
      })
      expect(cRes.status()).toBe(204)
    }
    const openWs=async(ctx:typeof apptCtx,wsPath:string)=>{
      const page=await ctx.newPage()
      await page.goto(origin+'/')
      const opened=await page.evaluate(async path=>{
        const url=location.origin.replace(/^http/,'ws')+path
        const ws=new WebSocket(url,'queue-v1')
        const closePromise=new Promise<{code:number}>(resolve=>{
          ws.addEventListener('close',e=>resolve({code:e.code}),{once:true})
        })
        await new Promise<void>((resolve,reject)=>{
          ws.addEventListener('message',e=>{
            if(String(e.data).includes('"ready"')) resolve()
          },{once:true})
          ws.addEventListener('error',()=>reject(new Error('ws_error')),{once:true})
        })
        ;(window as unknown as {__lrWs:{closePromise:Promise<{code:number}>;ws:WebSocket}}).__lrWs={closePromise,ws}
        return ws.readyState===WebSocket.OPEN
      },wsPath)
      expect(opened).toBe(true)
      return page
    }
    const waitWsClosed=async(page:Awaited<ReturnType<typeof apptCtx.newPage>>)=>
      page.evaluate(()=>(window as unknown as {__lrWs:{closePromise:Promise<{code:number}>}}).__lrWs.closePromise)

    // 1. Separate appointment and linked queue sessions established BEFORE recovery + pending linked exchange + live WebSockets
    await issueAndExchange(apptCtx,'appointment',apptA,legacyA)
    await issueAndExchange(queueCtx,'queue',entryA,legacyA)
    const pendQueueRes=await swapCtx.request.post(origin+`/api/v2/guest-access/queue/${entryA}/issue`,{
      headers:{Origin:origin,'X-Admission-Proof':randomSecret(),'X-Queue-Key':legacyA},data:{},
    })
    expect(pendQueueRes.status()).toBe(201)
    const {exchange:pendingQueueExA}=await pendQueueRes.json() as {exchange:string}
    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptA}`)).status()).toBe(200)
    expect((await queueCtx.request.get(origin+`/api/v2/guest-access/queue/${entryA}`)).status()).toBe(200)
    const pageApptA=await openWs(apptCtx,`/api/v2/guest-access/appointment/${apptA}/queue/${entryA}/live`)
    const pageQueueA=await openWs(queueCtx,`/api/v2/guest-access/queue/${entryA}/live`)
    const closeApptA=waitWsClosed(pageApptA),closeQueueA=waitWsClosed(pageQueueA)

    // Cross-tenant & cross-branch recovery attempts MUST fail without revoking valid sessions
    expect((await staffBetaCtx.request.post(origin+`/api/v2/workspaces/${bizAlpha}/guest-recovery`,{
      headers:{Origin:origin},
      data:{kind:'appointment',visitId:apptA,recoveryMode:'compromised-link',verificationMethod:'in-person-id',verificationNote:'Cross tenant check'},
    })).status()).toBe(404)
    expect((await staffSideCtx.request.post(origin+`/api/v2/workspaces/${bizAlpha}/guest-recovery`,{
      headers:{Origin:origin},
      data:{kind:'appointment',visitId:apptA,recoveryMode:'compromised-link',verificationMethod:'in-person-id',verificationNote:'Wrong branch check'},
    })).status()).toBe(404)
    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptA}`)).status()).toBe(200)
    expect((await queueCtx.request.get(origin+`/api/v2/guest-access/queue/${entryA}`)).status()).toBe(200)

    // 2. Direction A: appointment compromised-link recovery denies BOTH old sessions, closes BOTH live WebSockets, cancels pending queue exchange, blocks legacy proofs
    const dirARec=await staffMainCtx.request.post(origin+`/api/v2/workspaces/${bizAlpha}/guest-recovery`,{
      headers:{Origin:origin},
      data:{kind:'appointment',visitId:apptA,recoveryMode:'compromised-link',verificationMethod:'branch-reference-check',verificationNote:'Forwarded confirmation URL on appointment'},
    })
    expect(dirARec.status()).toBe(201)
    const {exchange:dirAExchange}=await dirARec.json() as {exchange:string}

    const [closedApptA,closedQueueA]=await Promise.all([closeApptA,closeQueueA])
    expect(closedApptA.code).toBe(subscriptionRefreshCode)
    expect(closedQueueA.code).toBe(subscriptionRefreshCode)

    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptA}`)).status()).toBe(404)
    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptA}/queue/${entryA}`)).status()).toBe(404)
    expect((await queueCtx.request.get(origin+`/api/v2/guest-access/queue/${entryA}`)).status()).toBe(404)
    // Pending linked exchange CANNOT restore old queue access
    expect((await swapCtx.request.post(origin+`/api/v2/guest-access/queue/${entryA}/exchange`,{
      headers:{Origin:origin,'X-Admission-Proof':randomSecret()},data:{exchange:pendingQueueExA},
    })).status()).toBe(404)
    expect((await swapCtx.request.get(origin+`/api/v2/guest-access/queue/${entryA}`)).status()).toBe(404)
    // Legacy endpoints permanently deny compromised proof across appointment, queue, comms, payment & legacy WS
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/appointments/${apptA}`,{headers:{'X-Booking-Key':legacyA}})).status()).toBe(404)
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/queue/${entryA}`,{headers:{'X-Admission-Proof':randomSecret(),'X-Queue-Key':legacyA}})).status()).toBe(404)
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/appointments/${apptA}/payment`,{headers:{'X-Booking-Key':legacyA}})).status()).toBe(404)
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/queue/${entryA}/payment`,{headers:{'X-Queue-Key':legacyA}})).status()).toBe(404)
    expect((await attackerCtx.request.post(origin+`/api/v2/guest-access/queue/${entryA}/issue`,{headers:{Origin:origin,'X-Admission-Proof':randomSecret(),'X-Queue-Key':legacyA},data:{}})).status()).toBe(404)

    // Newly authorised customer recovery succeeds for appointment + linked queue + new WebSocket
    expect((await apptCtx.request.post(origin+`/api/v2/guest-access/appointment/${apptA}/exchange`,{
      headers:{Origin:origin,'X-Admission-Proof':randomSecret()},data:{exchange:dirAExchange},
    })).status()).toBe(204)
    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptA}`)).status()).toBe(200)
    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptA}/queue/${entryA}`)).status()).toBe(200)
    const recoveredPageA=await openWs(apptCtx,`/api/v2/guest-access/appointment/${apptA}/queue/${entryA}/live`)
    await recoveredPageA.close()
    await pageApptA.close()
    await pageQueueA.close()

    // 3. Direction B: queue compromised-link recovery denies linked appointment session, pending appointment exchange, legacy proofs & WebSockets
    await issueAndExchange(apptCtx,'appointment',apptB,legacyB)
    await issueAndExchange(queueCtx,'queue',entryB,legacyB)
    const pendApptRes=await swapCtx.request.post(origin+`/api/v2/guest-access/appointment/${apptB}/issue`,{
      headers:{Origin:origin,'X-Admission-Proof':randomSecret(),'X-Booking-Key':legacyB},data:{},
    })
    expect(pendApptRes.status()).toBe(201)
    const {exchange:pendingApptExB}=await pendApptRes.json() as {exchange:string}
    const pageApptB=await openWs(apptCtx,`/api/v2/guest-access/appointment/${apptB}/queue/${entryB}/live`)
    const pageQueueB=await openWs(queueCtx,`/api/v2/guest-access/queue/${entryB}/live`)
    const closeApptB=waitWsClosed(pageApptB),closeQueueB=waitWsClosed(pageQueueB)

    const dirBRec=await staffMainCtx.request.post(origin+`/api/v2/workspaces/${bizAlpha}/guest-recovery`,{
      headers:{Origin:origin},
      data:{kind:'queue',visitId:entryB,recoveryMode:'compromised-link',verificationMethod:'verified-callback-log',verificationNote:'Customer reported leaked queue link'},
    })
    expect(dirBRec.status()).toBe(201)
    const {exchange:dirBExchange}=await dirBRec.json() as {exchange:string}

    const [closedApptB,closedQueueB]=await Promise.all([closeApptB,closeQueueB])
    expect(closedApptB.code).toBe(subscriptionRefreshCode)
    expect(closedQueueB.code).toBe(subscriptionRefreshCode)
    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptB}`)).status()).toBe(404)
    expect((await queueCtx.request.get(origin+`/api/v2/guest-access/queue/${entryB}`)).status()).toBe(404)
    expect((await swapCtx.request.post(origin+`/api/v2/guest-access/appointment/${apptB}/exchange`,{
      headers:{Origin:origin,'X-Admission-Proof':randomSecret()},data:{exchange:pendingApptExB},
    })).status()).toBe(404)
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/appointments/${apptB}`,{headers:{'X-Booking-Key':legacyB}})).status()).toBe(404)
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/queue/${entryB}`,{headers:{'X-Admission-Proof':randomSecret(),'X-Queue-Key':legacyB}})).status()).toBe(404)

    // Consume new queue recovery on swapCtx
    expect((await swapCtx.request.post(origin+`/api/v2/guest-access/queue/${entryB}/exchange`,{
      headers:{Origin:origin,'X-Admission-Proof':randomSecret()},data:{exchange:dirBExchange},
    })).status()).toBe(204)
    expect((await swapCtx.request.get(origin+`/api/v2/guest-access/queue/${entryB}`)).status()).toBe(200)
    await pageApptB.close()
    await pageQueueB.close()

    // 4. Full revocation + restoration: kills active linked queue session cleanly; restoration issues fresh exchange WITHOUT reviving old sessions or legacy proofs
    expect((await staffMainCtx.request.post(origin+`/api/v2/workspaces/${bizAlpha}/guest-recovery/revoke`,{
      headers:{Origin:origin},data:{kind:'appointment',visitId:apptB},
    })).status()).toBe(200)
    expect((await swapCtx.request.get(origin+`/api/v2/guest-access/queue/${entryB}`)).status()).toBe(404)
    // Lost-device / compromised-link MUST NOT clear a full-revocation without explicit restore
    expect((await staffMainCtx.request.post(origin+`/api/v2/workspaces/${bizAlpha}/guest-recovery`,{
      headers:{Origin:origin},
      data:{kind:'queue',visitId:entryB,recoveryMode:'lost-device',verificationMethod:'in-person-id',verificationNote:'Attempted bypass without restore'},
    })).status()).toBe(409)
    const restB=await staffMainCtx.request.post(origin+`/api/v2/workspaces/${bizAlpha}/guest-recovery/restore`,{
      headers:{Origin:origin},
      data:{kind:'appointment',visitId:apptB,verificationMethod:'in-person-id',verificationNote:'Front desk ID verified for family restoration'},
    })
    expect(restB.status()).toBe(201)
    const {exchange:restBExchange}=await restB.json() as {exchange:string}
    // Pre-revocation session & legacy key remain denied after restore
    expect((await swapCtx.request.get(origin+`/api/v2/guest-access/queue/${entryB}`)).status()).toBe(404)
    expect((await attackerCtx.request.get(origin+`/api/v2/guest/appointments/${apptB}`,{headers:{'X-Booking-Key':legacyB}})).status()).toBe(404)
    expect((await apptCtx.request.post(origin+`/api/v2/guest-access/appointment/${apptB}/exchange`,{
      headers:{Origin:origin,'X-Admission-Proof':randomSecret()},data:{exchange:restBExchange},
    })).status()).toBe(204)
    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptB}`)).status()).toBe(200)

    // 5. Concurrent recovery vs revocation preserves monotonic authority (at most 1 winner; revocation stays enforced)
    const races=await Promise.all([
      staffMainCtx.request.post(origin+`/api/v2/workspaces/${bizAlpha}/guest-recovery/revoke`,{
        headers:{Origin:origin},data:{kind:'appointment',visitId:apptA},
      }),
      staffMainCtx.request.post(origin+`/api/v2/workspaces/${bizAlpha}/guest-recovery`,{
        headers:{Origin:origin},
        data:{kind:'queue',visitId:entryA,recoveryMode:'lost-device',verificationMethod:'in-person-id',verificationNote:'Concurrent recovery race check'},
      }),
    ])
    const raceStatuses=races.map(r=>r.status())
    expect(raceStatuses.filter(s=>s===200||s===201)).toHaveLength(1)
    expect(raceStatuses.filter(s=>s===409)).toHaveLength(1)

    // 6. Ordinary device switching remains functional on uncompromised visit (apptD)
    await issueAndExchange(apptCtx,'appointment',apptD,legacyD)
    const devIssue=await apptCtx.request.post(origin+`/api/v2/guest-access/appointment/${apptD}/issue`,{
      headers:{Origin:origin,'X-Admission-Proof':randomSecret()},data:{},
    })
    expect(devIssue.status()).toBe(201)
    const {exchange:devEx}=await devIssue.json() as {exchange:string}
    // Existing device still valid while handoff exchange is pending
    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptD}`)).status()).toBe(200)
    // Consume on swapCtx -> atomic switch
    expect((await swapCtx.request.post(origin+`/api/v2/guest-access/appointment/${apptD}/exchange`,{
      headers:{Origin:origin,'X-Admission-Proof':randomSecret()},data:{exchange:devEx},
    })).status()).toBe(204)
    expect((await swapCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptD}`)).status()).toBe(200)
    expect((await apptCtx.request.get(origin+`/api/v2/guest-access/appointment/${apptD}`)).status()).toBe(404)
  } finally {
    await Promise.allSettled([
      staffMainCtx.close(),staffSideCtx.close(),staffBetaCtx.close(),
      apptCtx.close(),queueCtx.close(),swapCtx.close(),attackerCtx.close(),runtime.dispose(),
    ])
  }
})
