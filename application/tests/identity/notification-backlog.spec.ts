import { expect, test } from './isolated'
import { device, onboard, post, signup, uniqueSlug } from './helpers'

test('pause fanout advances across a saturated lane and drains within the processing bound', async ({ browser, isolatedIdentity: db }) => {
  const owner = await device(browser, 'synthetic-notice-owner')
  try {
    await signup(owner)
    const { businessId } = await onboard(owner, 'Synthetic fanout', uniqueSlug())
    await db.batch([
      db.prepare(`INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
        price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active)
        VALUES(?,'notice','Synthetic service','','hybrid',15,0,0,0,'INR',0,1440,'','[]',1)`).bind(businessId),
      db.prepare(`INSERT INTO operation_service_branches VALUES(?,'notice','main')`).bind(businessId),
      db.prepare(`INSERT INTO queue_lanes(business_id,id,branch_id,name,status,mode,epoch)
        VALUES(?,'notices','main','Synthetic lane','open','fcfs','initial')`).bind(businessId),
    ])
    for (let i = 1; i <= 73; i++) {
      const id = 'notice-' + String(i).padStart(3, '0')
      await db.batch([
        db.prepare(`INSERT INTO queue_entries(business_id,id,lane_id,branch_id,service_id,source,status,token,local_day,customer_name,guest_digest,joined_at)
          VALUES(?,?,'notices','main','notice','walk-in','waiting',?,'2026-12-13','Synthetic visitor',?,1)`)
          .bind(businessId,id,i,'x'.repeat(43)),
        db.prepare(`INSERT INTO communication_preferences VALUES(?,'walk-in',?,NULL,?,1,1)`).bind(businessId,id,id),
      ])
    }
    const counts = () => db.prepare(`SELECT count(*) AS total,count(CASE WHEN state='recorded' THEN 1 END) AS recorded,
      max(attempts) AS attempts FROM communication_outbox WHERE business_id=? AND event='queue_paused'`).bind(businessId).first()
    const pause = await post(owner.request,`/workspaces/${businessId}/queue`,
      { operation:'pause',laneId:'notices',version:1 },{'Idempotency-Key':crypto.randomUUID()})
    expect(pause.status()).toBe(200)
    await db.prepare(`UPDATE communication_preferences SET enabled=0 WHERE business_id=? AND visit_id='notice-073'`).bind(businessId).run()
    const run = () => post(owner.request,`/workspaces/${businessId}/communications`,{operation:'process-local'})
    expect((await run()).status()).toBe(200)
    expect(await counts()).toEqual({total:32,recorded:20,attempts:1})
    const concurrent = await Promise.all([run(),run()])
    expect(concurrent.every(result=>result.ok())).toBe(true)
    for (let i=0;i<5;i++) expect((await run()).status()).toBe(200)
    expect(await counts()).toEqual({total:72,recorded:72,attempts:1})
    expect(await db.prepare('SELECT completed FROM communication_fanout WHERE business_id=?').bind(businessId).first('completed')).toBe(1)
  } finally { await owner.context.close() }
})
