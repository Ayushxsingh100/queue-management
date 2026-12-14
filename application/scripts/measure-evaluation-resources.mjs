import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { buildEvaluationFixtureStatements } from '../tests/fixtures/evaluation-fixture.ts'

assert.equal(process.version, 'v24.14.0')
const temp = mkdtempSync(join(realpathSync(tmpdir()), 'queue-evaluation-meter-'))
const secret = () => randomBytes(32).toString('base64url')
const digest = value => createHash('sha256').update(value).digest('base64url')
const host = 'synthetic-meter.example.workers.dev'
const origin = 'https://' + host
const access = secret(), booking = secret(), staff = secret()
const now = Date.now()
const turnstileSecret = '0x4AAAAAA_SYNTHETIC_METER_' + secret()
let runtime
try {
  const build = spawnSync(process.execPath, [
    'node_modules/wrangler/bin/wrangler.js', 'deploy', 'tests/fixtures/evaluation-meter-worker.ts',
    '--config', 'wrangler.evaluation.jsonc', '--dry-run', '--outdir', temp,
  ], { encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } })
  assert.equal(build.status, 0, build.stderr)
  console.log(JSON.stringify({
    command: 'node scripts/measure-evaluation-resources.mjs', node: process.version, platform: process.platform,
    sourceCommit: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
    fixture: 'one synthetic studio, 24-hour branch and lane windows, fresh local D1 through v46, two queue lanes',
    externalAccess: 'excluded; simulated Turnstile only; room fetch and D1 metadata included',
  }))
  runtime = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1',
    workers: [{
      name: 'evaluation-resource-meter',
      compatibilityDate: '2026-12-10',
      modules: true,
      scriptPath: join(temp, 'evaluation-meter-worker.js'),
      bindings: {
        APP_MODE: 'evaluation', EVALUATION_ENABLED: 'true', EVALUATION_ACCESS_MODE: 'closed',
        APP_ORIGIN: origin, WEBAUTHN_RP_ID: host, EVALUATION_ALLOWED_HOST: host, EVALUATION_MAX_BUSINESSES: '1',
        TURNSTILE_SITE_KEY: '0x4AAAAAA_SYNTHETIC_METER_SITE', TURNSTILE_SECRET_KEY: turnstileSecret,
        EVALUATION_ACCESS_SECRET: access,
      },
      d1Databases: { DB: 'phase15a-meter-local' },
      durableObjects: { QUEUE_ROOMS: { className: 'QueueInvalidationRoom', useSQLite: true } },
      async outboundService(request) {
        assert.equal(request.url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify')
        const proof = await request.json()
        return Response.json({ success: proof.secret === turnstileSecret, hostname: host,
          action: proof.response.split(':')[1], challenge_ts: new Date().toISOString() })
      },
    }],
  }))
  const db = await runtime.getD1Database('DB')
  for (const migration of readdirSync('migrations').filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) {
    const sql = unstable_splitSqlQuery(readFileSync(join('migrations', migration), 'utf8'))
    await db.batch(sql.map(item => db.prepare(item)))
  }
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, [])
  assert.equal(await db.prepare("SELECT version FROM foundation_config WHERE key='schema_version'").first('version'), 46)
  const markStorage = async (label) => {
    const { meta } = await db.prepare('SELECT count(*) FROM queue_entries').all()
    assert.ok(meta.size_after > 0)
    console.log(JSON.stringify({ storage: label, sizeAfterBytes: meta.size_after }))
  }
  await markStorage('fresh_schema')
  await db.batch(buildEvaluationFixtureStatements(now, { bookingDigest: digest(booking) }).map(sql => db.prepare(sql)))
  const open = JSON.stringify(Array.from({ length: 7 }, (_, weekday) => ({ weekday, startMinute: 0, endMinute: 1440 })))
  await db.batch([
    db.prepare('UPDATE queue_lane_policies SET weekly_hours=?').bind(open),
    db.prepare('UPDATE operation_calendars SET week=?').bind(open),
    db.prepare('UPDATE service_calendars SET weekly_json=?').bind(open),
    db.prepare(`INSERT INTO sessions(token_digest,user_id,created_at,expires_at,public_id,auth_at,idle_until,touched_at)
      VALUES(?,'eval-owner',?,?,'evaluation-meter-session',?,?,?)`).bind(digest(staff), now, now + 3600_000, now, now + 3600_000, now),
  ])
  await markStorage('seeded_fixture')
  const catalogue = '/api/v2/public/synthetic-eval-studio'
  const controls = '/api/v2/evaluation'
  const display = catalogue + '/waiting/lane-eval-main'
  const maintainer = { 'X-Evaluation-Access': access }
  const cookie = response => response.headers.get('Set-Cookie').split(';')[0]
  let gate
  const asGuest = () => ({ Cookie: gate })
  const proof = action => ({ 'X-Admission-Proof': randomUUID() + ':' + action })
  async function measure(name, route, expected, { method, body, headers } = {}) {
    const response = await runtime.dispatchFetch(origin + route, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const metrics = JSON.parse(response.headers.get('X-Test-Evaluation-Metrics') ?? 'null')
    assert.ok(metrics, 'Missing measurement header')
    console.log(JSON.stringify({ name, status: response.status, ...metrics }))
    assert.equal(response.status, expected, name + (response.status === expected ? '' : ': ' + await response.text()))
    return response
  }
  await measure('uninvited_catalogue', catalogue + '/booking/catalog', 403)
  await measure('invited_gate_operator', controls + '/gate', 200, { headers: maintainer, body: {} })
  const invitation = async () => (await measure('invitation_issue', controls + '/invitations', 201, {
    headers: maintainer, body: { maxUses: 1, label: 'Synthetic resource test', audience: 'tester' },
  })).json()
  const invite = await invitation()
  const opened = await measure('invitation_redeem', controls + '/gate', 200, { body: { code: invite.code } })
  const { sessionId } = await opened.json()
  gate = cookie(opened)
  await measure('invitation_exhausted', controls + '/gate', 403, { body: { code: invite.code } })
  await measure('invited_catalogue', catalogue + '/booking/catalog', 200, { headers: asGuest() })
  await measure('successful_walk_in', catalogue + '/walk-in', 201, {
    headers: { ...asGuest(), ...proof('walk-in'), 'Idempotency-Key': randomUUID() },
    body: { laneId: 'lane-eval-main', serviceId: 'svc-eval-haircut', customerName: 'Synthetic Meter', guestKey: secret() },
  })
  const checkIn = await measure('appointment_check_in', '/api/v2/guest/appointments/appt-eval-1', 200, {
    headers: { ...asGuest(), 'Idempotency-Key': randomUUID(), 'X-Booking-Key': booking },
    body: { operation: 'check-in', laneId: 'lane-eval-main' },
  })
  const { id } = await checkIn.json()
  const visit = '/api/v2/guest-access/appointment/appt-eval-1'
  const guestIssue = await measure('guest_credential_issue', visit + '/issue', 201, {
    headers: { ...asGuest(), ...proof('track'), 'X-Booking-Key': booking }, body: {},
  })
  const guest = await measure('guest_credential_exchange', visit + '/exchange', 204, {
    headers: { ...asGuest(), ...proof('track') }, body: await guestIssue.json(),
  })
  const ws = await measure('guest_socket_upgrade', visit + '/queue/' + id + '/live', 101, {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'queue-v1', Cookie: gate + '; ' + cookie(guest) },
  })
  ws.webSocket.accept()
  await measure('public_waiting_snapshot', display, 200, { headers: asGuest() })
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now)
  const day = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-')
  await measure('xlsx_report', `/api/v2/workspaces/biz-eval-studio/reports/export?format=xlsx&from=${day}&to=${day}`, 200,
    { headers: { Cookie: gate + '; __Host-queue_evaluation_session=' + staff } })
  await measure('individual_revocation', controls + '/sessions/' + sessionId, 200, { method: 'DELETE', headers: maintainer })
  await measure('revoked_socket_upgrade', display + '/live', 403, {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'queue-v1', Cookie: gate },
  })
  const second = await invitation()
  gate = cookie(await measure('invite_for_logout', controls + '/gate', 200, { body: { code: second.code } }))
  const publicWs = await measure('public_socket_upgrade', display + '/live', 101, {
    headers: { ...asGuest(), Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'queue-v1' },
  })
  publicWs.webSocket.accept()
  await measure('gate_logout', controls + '/gate', 204, { method: 'DELETE', headers: asGuest() })
  await measure('emergency_revoke_all', controls + '/sessions/revoke-all', 200, { headers: maintainer, body: {} })
  await markStorage('after_measured_journeys')
} finally {
  await runtime?.dispose()
  rmSync(temp, { recursive: true, force: true })
}
