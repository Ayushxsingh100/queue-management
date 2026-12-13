import worker, { QueueInvalidationRoom } from '../../src/infrastructure/cloudflare/worker'

export { QueueInvalidationRoom }

interface Env {
  DB: D1Database
  APP_MODE: 'local'
  APP_ORIGIN: string
  WEBAUTHN_RP_ID: string
  QUEUE_ROOMS: DurableObjectNamespace<QueueInvalidationRoom>
}

export default {
  async fetch(request: Parameters<typeof worker.fetch>[0], env: Env, context: ExecutionContext) {
    const url = new URL(request.url)
    if (url.pathname !== '/api/_phase2-controls') return worker.fetch(request, env, context)
    if (env.APP_MODE !== 'local' || env.APP_ORIGIN !== 'http://localhost:8793' ||
        url.origin !== env.APP_ORIGIN || request.method !== 'POST' || request.headers.get('Origin') !== env.APP_ORIGIN) {
      return new Response(null, { status: 404 })
    }
    const payload = await request.json<{ action: string; value: string }>()
    const id = payload.value
    if (typeof id !== 'string' || id.length > 120) return new Response(null, { status: 400 })
    const now = "(CAST(unixepoch('subsec')*1000 AS INTEGER))"
    const identity = '(SELECT user_id FROM account_profiles WHERE login_name=?)'
    const operations: Record<string, string> = {
      enableSyntheticDemoBilling: `INSERT INTO platform_demo_allowlist
        SELECT id FROM businesses WHERE id=? AND slug LIKE 'synthetic-%'`,
      revokeSyntheticPlatform: `UPDATE platform_authorities SET revoked_at=${now} WHERE user_id=${identity}`,
      expireChallenge: `UPDATE webauthn_challenges SET expires_at=${now}-1 WHERE id=?`,
      expireInvite: `UPDATE invitations SET expires_at=${now}-1 WHERE id=?`,
      expireRecovery: `UPDATE recovery_credentials SET expires_at=${now}-1 WHERE user_id=${identity}`,
      expireSession: `UPDATE sessions SET idle_until=${now}-1 WHERE public_id=?`,
      staleSession: `UPDATE sessions SET auth_at=${now}-600000 WHERE public_id=?`,
      simulateShift: `UPDATE sessions SET auth_at=${now}-21600000,created_at=${now}-21600000,expires_at=${now}+21600000
        WHERE public_id=? AND idle_until>${now}`,
      disableUser: `UPDATE users SET status='disabled' WHERE id=${identity}`,
      suspendBusiness: "UPDATE businesses SET status='suspended' WHERE id=?",
      enableBusiness: "UPDATE businesses SET status='active' WHERE id=?",
      addBranch: "INSERT INTO branches (business_id,id,display_name) VALUES(?,'second','Second branch')",
      alignSyntheticArrival: `UPDATE appointments SET
        occupied_from=occupied_from-starts_at+${now}+120000,occupied_to=occupied_to-starts_at+${now}+120000,
        ends_at=ends_at-starts_at+${now}+120000,starts_at=${now}+120000,
        local_day=date('now','+2 minutes'),version=version+1
        WHERE id=? AND status='confirmed' AND business_id IN(SELECT id FROM businesses WHERE slug LIKE 'synthetic-%')`,
      dueSyntheticReminder: `UPDATE communication_outbox SET due_at=${now}-1
        WHERE kind='appointment' AND event='appointment_reminder' AND visit_id=?
          AND business_id IN(SELECT id FROM businesses WHERE slug LIKE 'synthetic-%')`,
      expireSyntheticArrival: `UPDATE appointments SET occupied_from=occupied_from-starts_at+${now}-7200000,
        occupied_to=occupied_to-starts_at+${now}-7200000,ends_at=ends_at-starts_at+${now}-7200000,
        starts_at=${now}-7200000,local_day=date('now','-2 hours'),version=version+1
        WHERE id=? AND status='confirmed' AND business_id IN(SELECT id FROM businesses WHERE slug LIKE 'synthetic-%')`,
      expireSyntheticWaitlistOffer: `UPDATE booking_waitlist_offers SET expires_at=${now}-1
        WHERE cancelled_id=? AND accepted_id IS NULL AND business_id IN(SELECT id FROM businesses WHERE slug LIKE 'synthetic-%')`,
    }
    if (payload.action === 'inspectOnboarding') {
      const out = await env.DB.prepare(`SELECT
        (SELECT count(*) FROM businesses WHERE slug=?) AS businesses,
        (SELECT count(*) FROM onboarding_receipts WHERE slug=?) AS receipts,
        (SELECT count(*) FROM branches WHERE business_id IN(SELECT id FROM businesses WHERE slug=?)) AS branches`).bind(id,id,id).first()
      return Response.json(out)
    }
    if (payload.action==='bootstrapSyntheticPlatform' && /^synthetic-platform-/.test(id)) {
      const audit=crypto.randomUUID()
      const authority=`SELECT p.user_id FROM account_profiles p JOIN users u ON u.id=p.user_id
        WHERE p.login_name=? AND u.status='active' AND EXISTS(
          SELECT 1 FROM credentials c WHERE c.user_id=u.id AND c.revoked_at IS NULL)`
      const result=await env.DB.batch([
        env.DB.prepare(`INSERT INTO platform_audit SELECT ?,p.user_id,NULL,'platform.bootstrap','Isolated browser harness',${now}
          FROM (${authority}) p WHERE NOT EXISTS(SELECT 1 FROM platform_bootstrap)`).bind(audit,id),
        env.DB.prepare('INSERT INTO platform_bootstrap SELECT 1,id FROM platform_audit WHERE id=?').bind(audit),
        env.DB.prepare("INSERT INTO platform_authorities SELECT actor_id,'operator',at,NULL FROM platform_audit WHERE id=?").bind(audit),
      ])
      return new Response(null,{status:result[0]?.meta.changes===1?204:409})
    }
    const statement = Object.hasOwn(operations, payload.action) ? operations[payload.action] : undefined
    if (!statement) return new Response(null, { status: 400 })
    await env.DB.prepare(statement).bind(id).run()
    return new Response(null, { status: 204 })
  },
} satisfies ExportedHandler<Env>
