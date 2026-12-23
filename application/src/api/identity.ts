import { configureScheduling, dependentOptions, groupCommand, schedulingDesk } from '../business/scheduling'
import { alternativeBookingSlots } from '../business/booking'
import { Hono, type Context } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { bodyLimit } from 'hono/body-limit'
import { accountView, deactivateAccount, revokePasskey, revokeSessions } from '../identity/account'
import { abuseBudget, readSession, type Session } from '../identity/authority'
import { Passkeys } from '../identity/passkeys'
import { LOCAL_COOKIE, Rejected, validSecret, type LocalIdentityConfig } from '../identity/protocol'
import { acceptInvitation, changeMember, invitation, memberRoster, revokeInvitation } from '../business/membership'
import { entityMediaKind, mediaSlot, readEntityMedia, readMedia, setStaffMediaVisibility, storeEntityMedia, storeMedia } from '../business/media'
import { onboard, publicSlug, readPublic, readWorkspace, saveProfile, workspaces } from '../business/profile'
import { authorizedBookingCatalog, authorizedBookingSlots, bookingDetails, bookingPolicy, cancelBookingSeries, catalog, changeBooking, createBooking, delayBooking, guestScope, listBookings, publicRecurringBooking, publishedBusiness,
  publicSlots, recurringBooking, rescheduleBooking, rescheduleBookingSeries, seriesDetails, updateBookingPolicy } from '../business/booking'
import { and } from '../identity/authority'
import { availability } from '../business/availability'
import { cancelWalkIn, changeQueue, checkIn, consolidateLanes, consolidationPreview, publicQueueEstimate, queuePass, queueSnapshot, repairQueuePublication, walkIn, walkInCatalog,
  type QueueNotifier } from '../business/queue'
import { publicWaiting, setDisplay } from '../business/waiting-display'
import { changeCommunicationPreference, communicationNotificationAccess, communicationsDesk, guestCommunications,
  previewNotificationTemplate, processLocalCommunications, saveCommunicationSettings, saveNotificationTemplate, testEmailTemplateDelivery } from '../business/communications'
import { changeCustomerVisit, customerDetails, listCustomers, saveCustomer, visitCandidates } from '../business/crm'
import { exportOperationalReport, operationalReport } from '../business/reporting'
import { recordVisitFeedback } from '../business/visit-feedback'
import { changeCustomerMerge, duplicateCandidates } from '../business/customer-merge'
import { changeFamilyInvitation, familyInvitations, respondFamilyInvitation } from '../business/family-invitations'
import { changeDocument, customerDocuments, requestDocumentIntent, reviewDocumentIntent, staffDocuments } from '../business/document-coordination'
import { financeDesk, financeNavigation, financeSettings, guestFinance, manageFinance } from '../business/finance'
import { invoiceCommand, invoices, subscriptionCommand, subscriptionView } from '../business/billing'
import { financialReport } from '../business/financial-report'
import { changePlatform, platformDashboard, tenantPlanRequest, tenantPlans } from '../business/platform'
import { changeIntegration, integrationAppointments, integrationView } from '../business/integrations'
import { appointmentJobPolicy, runAppointmentJobs, updateAppointmentJobs } from '../business/appointment-jobs'
import { requestAttendance, requestManualReminder, respondToAttendance } from '../business/appointment-workflows'
import { appointmentAutomationHistory, replayAppointmentEventJob } from '../business/appointment-automation'
import { reconcileLegacyRecurringJob, recurringJobHistory, replayRecurringJob } from '../business/local-system-jobs'
import { readIndustryTemplate, saveIndustryTemplate } from '../business/industry-templates'
import { readAssistantConfiguration, saveAssistantConfiguration } from '../business/assistant-configuration'
import { confirmVisitReview, createVisitReview, interpretVisitRequest } from '../business/assistant-visit-review'
import { confirmBookingReview, createBookingReview } from '../business/assistant-booking-review'
import { changeStaffCare, customerCare, respondCustomerCare, staffFollowups } from '../business/local-care'
import { retentionPreview } from '../business/administrative-retention'
import { branchReviewDestination } from '../business/review-destinations'
import { integer } from '../business/operations-input'
import { assistantConversation, conversationHandoffInbox } from '../business/assistant-conversation'
import { acceptCustomerFamilyGrant, customerFamilyAppointments, customerFamilyOptions, customerFamilyReview, familyCustomerInvitations } from '../business/customer-family'
import { branchHandoffs, guestHandoff } from '../business/reception-handoffs'
import { appointmentGuard } from '../business/operational-permissions'
import { admit, localAdmission, type AdmissionAction, type AdmissionVerifier } from './public-admission'
import { acceptOffer, enrolWaitlist, offerCancelledSlot, privateOffers, reconcileCancelledSlot, setWaitlistPriority, waitlistDesk, withdrawWaitlist } from '../business/waitlist'
import { changeOperations, decideStaffLeave, listOperations, requestStaffLeave, saveServiceCalendar, setStaffAvailabilityStatus } from '../business/operations'
import { candidateAppointmentCommunications, candidateGuestPass, candidateLinkedQueue, changeCandidateAppointment, consumeCandidateExchange,
  executeGuestAppointmentAction, issueGuestAppointmentAction, issueCandidateAppointmentAction, issueCandidateExchange,
  issueStaffGuestRecovery, listGuestRecoveryEvents, restoreStaffGuestAccess, revokeCandidateGuest, revokeStaffGuestRecovery,
  verifiedAppointmentProof, type GuestVisit } from '../business/candidate-guest-access'
import { query, Store } from '../persistence/d1/store'
import { type DiagnosticSink } from '../observability/events'
import { identifierKey, isResourceId, securityHeaders } from './security'

type ApiEnv = { Variables: { requestId: string } }
type RequestContext = Context<ApiEnv>

async function input(c: RequestContext): Promise<Record<string, unknown>> {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new Rejected(415, 'json_required')
  }
  const payload: unknown = await c.req.json().catch(() => undefined)
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Rejected(400, 'invalid_request')
  return payload as Record<string, unknown>
}

function identifier(value: string | undefined): string {
  if (!value || !isResourceId(value)) throw new Rejected(404, 'resource_unavailable')
  return value
}

export interface CandidateIdentityPolicy {
  admission: AdmissionVerifier
  cookieName: '__Host-queue_candidate_session' | '__Host-queue_evaluation_session'
}

export function createIdentityApi(db: D1Database, config: LocalIdentityConfig | undefined, diagnostic: DiagnosticSink,
  notifyQueue?: QueueNotifier, candidate?: CandidateIdentityPolicy) {
  const app = new Hono<ApiEnv>().basePath('/api/v2')
  // This composition is created per request. No tenant or principal is shared between requests.
  const store = new Store(db)
  const attrs = { httpOnly: true, sameSite: 'Strict', path: '/', secure: config?.origin.startsWith('https:') ?? false } as const
  const cookieName = candidate?.cookieName ?? LOCAL_COOKIE
  const service = config ? new Passkeys(store, config, candidate ? 'isolated-candidate' : 'local-loopback') : undefined
  const errorResponse = (c: RequestContext, error: Rejected) =>
    c.json({ error: { code: error.code, requestId: c.var.requestId } }, error.status)
  const getSession = (c: RequestContext, touch = false) => readSession(store, getCookie(c, cookieName), touch)
  const admitPublic = (action: AdmissionAction, c: RequestContext) => admit(action, c.req.raw, candidate?.admission)
  const admitAuthority = async (action: AdmissionAction, c: RequestContext) => {
    if (candidate) await admitPublic(action, c)
  }

  async function requireSession(c: RequestContext, touch = false): Promise<Session> {
    const session = await getSession(c, touch)
    if (!session) throw new Rejected(401, 'authentication_required')
    return session
  }

  function cookie(c: RequestContext, issued: { token: string; maxAge: number } | undefined) {
    if (issued) setCookie(c, cookieName, issued.token, { ...attrs, maxAge: issued.maxAge })
  }

  app.use('*', async (c, next) => {
    c.set('requestId', crypto.randomUUID())
    for (const [name, value] of Object.entries(securityHeaders)) c.header(name, value)
    c.header('X-Request-Id', c.var.requestId)
    if (c.req.path === '/api/v2/capabilities' && c.req.method === 'GET') return c.json({ identity: Boolean(config) })
    if (!config || !service || new URL(c.req.url).origin !== config.origin) {
      return errorResponse(c, new Rejected(404, 'local_identity_unavailable'))
    }
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' &&
        (c.req.header('Origin') !== config.origin || c.req.header('Sec-Fetch-Site') === 'cross-site')) {
      return errorResponse(c, new Rejected(403, 'origin_rejected'))
    }
    await next()
    if (!candidate && store.usage.statements) {
      const rows = store.usage
      c.res.headers.set('X-Local-D1-Usage', [rows.statements,rows.metadataStatements,rows.rowsRead,rows.rowsWritten].join(','))
      c.res.headers.set('X-Local-D1-Binding-Calls',String(rows.bindingCalls))
    }
  })

  app.use('*', bodyLimit({ maxSize: 32768, onError: c => errorResponse(c, new Rejected(413, 'request_too_large')) }))
  if (!service) return app

  if (candidate) {
    function visit(c: RequestContext): GuestVisit {
      const value = c.req.param('kind')
      if (value !== 'appointment' && value !== 'queue') throw new Rejected(404, 'guest_access_unavailable')
      return value
    }
    const guestCookie = (kind: GuestVisit, id: string) => `__Host-queue_guest_${kind}_${id}`
    const pass = '/guest-access/:kind/:id'
    app.post(pass+'/issue', async c => {
      await admitPublic('track',c)
      const kind = visit(c), id = identifier(c.req.param('id'))
      const legacy = c.req.header(kind === 'appointment' ? 'X-Booking-Key' : 'X-Queue-Key')
      const exchange = await issueCandidateExchange(store, kind, id, legacy, getCookie(c, guestCookie(kind, id)))
      return c.json({ exchange }, 201)
    })
    app.post(pass+'/exchange', async c => {
      await admitPublic('track',c)
      const kind = visit(c), id = identifier(c.req.param('id'))
      const data = await input(c)
      const token = await consumeCandidateExchange(store, kind, id, data.exchange)
      setCookie(c, guestCookie(kind,id), token, { ...attrs, maxAge: 43_200 })
      return c.body(null, 204)
    })
    app.get(pass, async c => {
      const kind = visit(c), id = identifier(c.req.param('id'))
      return c.json(await candidateGuestPass(store, kind, id, getCookie(c, guestCookie(kind,id))))
    })
    app.get('/guest-access/appointment/:id/queue/:entry',async c=>{
      const id=identifier(c.req.param('id'))
      return c.json(await candidateLinkedQueue(store,id,identifier(c.req.param('entry')),getCookie(c,guestCookie('appointment',id))))
    })
    app.post('/guest-access/appointment/:id/action',async c=>{
      const id=identifier(c.req.param('id'))
      return c.json(await issueCandidateAppointmentAction(store,id,getCookie(c,guestCookie('appointment',id)),await input(c)),201)
    })
    app.get('/guest-access/appointment/:id/communications',async c=>{
      const id=identifier(c.req.param('id'))
      return c.json(await candidateAppointmentCommunications(store,id,getCookie(c,guestCookie('appointment',id))))
    })
    app.put('/guest-access/appointment/:id/communications',async c=>{
      const id=identifier(c.req.param('id'))
      return c.json(await candidateAppointmentCommunications(store,id,getCookie(c,guestCookie('appointment',id)),await input(c)))
    })
    app.get('/guest-access/appointment/:id/documents',async c=>{
      const id=identifier(c.req.param('id'))
      return c.json(await customerDocuments(store,id,undefined,await verifiedAppointmentProof(id,getCookie(c,guestCookie('appointment',id)))))
    })
    app.post('/guest-access/appointment/:id/documents/access',async c=>{
      const id=identifier(c.req.param('id'))
      return c.json(await requestDocumentIntent(store,id,undefined,await input(c),
        await verifiedAppointmentProof(id,getCookie(c,guestCookie('appointment',id)))),202)
    })
    app.get('/guest-access/appointment/:id/handoff',async c=>{
      const id=identifier(c.req.param('id'))
      return c.json(await guestHandoff(store,id,undefined,undefined,
        await verifiedAppointmentProof(id,getCookie(c,guestCookie('appointment',id)))))
    })
    app.post('/guest-access/appointment/:id/handoff',async c=>{
      const id=identifier(c.req.param('id'))
      return c.json(await guestHandoff(store,id,undefined,await input(c),
        await verifiedAppointmentProof(id,getCookie(c,guestCookie('appointment',id)))))
    })
    app.post(pass, async c => {
      const kind = visit(c), id = identifier(c.req.param('id'))
      if (kind !== 'appointment') throw new Rejected(404, 'guest_access_unavailable')
      return c.json(await changeCandidateAppointment(
        store, id, getCookie(c, guestCookie(kind,id)), await input(c), keyOf(c), notifyQueue,
      ))
    })
    app.post(pass+'/revoke', async c => {
      const kind = visit(c), id = identifier(c.req.param('id'))
      const name = guestCookie(kind,id)
      await revokeCandidateGuest(store, kind, id, getCookie(c, name), notifyQueue)
      deleteCookie(c, name, attrs)
      return c.body(null, 204)
    })
  }

  app.post('/auth/signup/options', async c => {
    await admitAuthority('enroll', c)
    if (await getSession(c)) throw new Rejected(403, 'sign_out_first')
    return c.json(await service.signupOptions((await input(c)).loginName))
  })
  app.post('/auth/signup/verify', async c => {
    await admitAuthority('enroll', c)
    if (await getSession(c)) throw new Rejected(403, 'sign_out_first')
    const data = await input(c)
    cookie(c, await service.register('signup', data.id, data.response))
    return c.json({ ok: true }, 201)
  })
  app.post('/auth/signin/options', async c => {
    await admitAuthority('sign-in', c)
    return c.json(await service.signInOptions(await getSession(c)))
  })
  app.post('/auth/signin/verify', async c => {
    await admitAuthority('sign-in', c)
    const data = await input(c)
    cookie(c, await service.authenticate(data.id, data.response, await getSession(c)))
    return c.json({ ok: true })
  })
  app.post('/auth/recover/options', async c => {
    await admitAuthority('recover', c)
    if (await getSession(c)) throw new Rejected(403, 'sign_out_first')
    const data = await input(c)
    return c.json(await service.recoveryOptions(data.loginName, data.code))
  })
  app.post('/auth/recover/verify', async c => {
    await admitAuthority('recover', c)
    if (await getSession(c)) throw new Rejected(403, 'sign_out_first')
    const data = await input(c)
    await service.register('recover', data.id, data.response)
    return c.json({ ok: true })
  })
  app.get('/account', async c => c.json(await accountView(store, await requireSession(c, true))))
  app.get('/session', async c => c.json({ loginName: (await requireSession(c, true)).loginName }))
  app.post('/account/passkeys/options', async c => c.json(await service.addOptions(await requireSession(c))))
  app.post('/account/passkeys/verify', async c => {
    const data = await input(c)
    await service.register('add', data.id, data.response, await requireSession(c))
    return c.json({ ok: true }, 201)
  })
  app.delete('/account/passkeys/:id', async c => {
    const id = c.req.param('id')
    if (!/^[A-Za-z0-9_-]{1,2048}$/.test(id)) throw new Rejected(404, 'credential_unavailable')
    await revokePasskey(store, await requireSession(c), id)
    deleteCookie(c, cookieName, attrs)
    return c.body(null, 204)
  })
  app.post('/account/recovery-codes', async c => c.json({ codes: await service.issueRecoveryCodes(await requireSession(c)) }))
  app.post('/account/logout', async c => {
    const session = await getSession(c)
    if (session) await revokeSessions(store, session, 'current')
    deleteCookie(c, cookieName, attrs)
    return c.body(null, 204)
  })
  app.post('/account/logout-all', async c => {
    await revokeSessions(store, await requireSession(c), 'all')
    deleteCookie(c, cookieName, attrs)
    return c.body(null, 204)
  })
  app.delete('/account/sessions/:id', async c => {
    const session = await requireSession(c)
    const id = identifier(c.req.param('id'))
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Rejected(404, 'session_unavailable')
    await revokeSessions(store, session, id)
    if (id === session.id) deleteCookie(c, cookieName, attrs)
    return c.body(null, 204)
  })
  app.post('/account/deactivate', async c => {
    await deactivateAccount(store, await requireSession(c))
    deleteCookie(c, cookieName, attrs)
    return c.body(null, 204)
  })
  app.get('/workspaces', async c => c.json(await workspaces(store, await requireSession(c, true))))
  app.post('/workspaces', async c => {
    const session = await requireSession(c)
    await admitAuthority('onboard', c)
    await abuseBudget(store, 'onboard', session.userId, 10)
    const result = await onboard(store, session, await input(c), c.req.header('Idempotency-Key') ?? '')
    cookie(c, result.issued)
    return c.json({ businessId: result.businessId, slug: result.slug, replayed: result.replayed }, result.replayed ? 200 : 201)
  })
  app.get('/workspaces/:id', async c => c.json(await readWorkspace(store, await requireSession(c, true), identifier(c.req.param('id')))))
  app.put('/workspaces/:id/profile', async c => {
    await saveProfile(store, await requireSession(c), identifier(c.req.param('id')), await input(c))
    return c.body(null, 204)
  })
  app.get('/workspaces/:id/roster', async c => c.json(await memberRoster(store, await requireSession(c), identifier(c.req.param('id')))))
  app.get('/workspaces/:id/operations', async c =>
    c.json(await listOperations(store,await requireSession(c),identifier(c.req.param('id')))))
  app.post('/workspaces/:id/operations', async c =>
    c.json(await changeOperations(store,await requireSession(c),identifier(c.req.param('id')),await input(c),c.req.header('Idempotency-Key'))))
  app.get('/workspaces/:id/operations/availability', async c =>
    c.json(await availability(store,await requireSession(c),identifier(c.req.param('id')),new URL(c.req.url).searchParams)))
  app.post('/workspaces/:id/invitations', async c => {
    const session = await requireSession(c)
    await abuseBudget(store, 'invite', session.userId, 30)
    return c.json(await invitation(store, session, identifier(c.req.param('id')), await input(c)), 201)
  })
  app.delete('/workspaces/:id/invitations/:inviteId', async c => {
    await revokeInvitation(store, await requireSession(c), identifier(c.req.param('id')), identifier(c.req.param('inviteId')))
    return c.body(null, 204)
  })
  app.post('/invitations/accept', async c => {
    const session = await requireSession(c)
    await abuseBudget(store, 'accept', session.userId, 12)
    const data = await input(c)
    const result = await acceptInvitation(store, session, data.code, data.confirmed)
    cookie(c, result.issued)
    return c.json({ businessId: result.businessId })
  })
  app.post('/workspaces/:id/members/:user', async c => {
    const issued = await changeMember(store, await requireSession(c), identifier(c.req.param('id')),
      identifier(c.req.param('user')), await input(c))
    cookie(c, issued)
    return c.body(null, 204)
  })
  app.put('/workspaces/:id/media/:slot', async c => {
    const session = await requireSession(c)
    if (c.req.header('Content-Type') !== 'image/png') throw new Rejected(415, 'png_required')
    await abuseBudget(store, 'upload', session.userId, 12)
    await storeMedia(store, session, identifier(c.req.param('id')), mediaSlot(c.req.param('slot')), await c.req.arrayBuffer())
    return c.body(null, 204)
  })
  app.delete('/workspaces/:id/media/:slot', async c => {
    await storeMedia(store, await requireSession(c), identifier(c.req.param('id')), mediaSlot(c.req.param('slot')), null)
    return c.body(null, 204)
  })
  app.get('/workspaces/:id/media/:slot', async c =>
    readMedia(store, identifier(c.req.param('id')), mediaSlot(c.req.param('slot')), await requireSession(c)))
  app.put('/workspaces/:id/media/:kind/:entityId', async c => {
    const session = await requireSession(c)
    if (c.req.header('Content-Type') !== 'image/png') throw new Rejected(415, 'png_required')
    await abuseBudget(store, 'upload', session.userId, 20)
    return c.json(await storeEntityMedia(
      store, session, identifier(c.req.param('id')), entityMediaKind(c.req.param('kind')),
      identifier(c.req.param('entityId')), await c.req.arrayBuffer(), c.req.header('X-Media-Visibility'),
    ))
  })
  app.post('/workspaces/:id/media/staff/:entityId/visibility', async c => {
    const data = await input(c)
    return c.json(await setStaffMediaVisibility(
      store, await requireSession(c), identifier(c.req.param('id')), identifier(c.req.param('entityId')), data.visibility,
    ))
  })
  app.delete('/workspaces/:id/media/:kind/:entityId', async c => {
    await storeEntityMedia(
      store, await requireSession(c), identifier(c.req.param('id')), entityMediaKind(c.req.param('kind')),
      identifier(c.req.param('entityId')), null,
    )
    return c.body(null, 204)
  })
  app.get('/workspaces/:id/media/:kind/:entityId', async c =>
    readEntityMedia(store, identifier(c.req.param('id')), entityMediaKind(c.req.param('kind')), identifier(c.req.param('entityId')), await requireSession(c)))
  app.post('/workspaces/:id/staff/:staffId/availability', async c => {
    const data = await input(c)
    return c.json(await setStaffAvailabilityStatus(
      store, await requireSession(c), identifier(c.req.param('id')), identifier(c.req.param('staffId')), data.status,
    ))
  })
  app.post('/workspaces/:id/staff/:staffId/leave', async c => {
    return c.json(await requestStaffLeave(
      store, await requireSession(c), identifier(c.req.param('id')), identifier(c.req.param('staffId')), await input(c),
    ), 201)
  })
  app.post('/workspaces/:id/staff/leave/:leaveId/decide', async c => {
    return c.json(await decideStaffLeave(
      store, await requireSession(c), identifier(c.req.param('id')), identifier(c.req.param('leaveId')), await input(c),
    ))
  })
  app.post('/workspaces/:id/services/:serviceId/calendar', async c => {
    return c.json(await saveServiceCalendar(
      store, await requireSession(c), identifier(c.req.param('id')), identifier(c.req.param('serviceId')), await input(c),
    ))
  })
  app.get('/public/:slug', async c => c.json(await readPublic(store, publicSlug(c.req.param('slug')))))
  app.get('/public/:slug/media/:slot', async c => readMedia(store, publicSlug(c.req.param('slug')), mediaSlot(c.req.param('slot'))))
  app.get('/public/:slug/media/:kind/:entityId', async c =>
    readEntityMedia(store, publicSlug(c.req.param('slug')), entityMediaKind(c.req.param('kind')), identifier(c.req.param('entityId'))))
  app.get('/public/:slug/booking/catalog', async c =>
    c.json(await catalog(store,await publishedBusiness(store,publicSlug(c.req.param('slug'))))))
  app.get('/public/:slug/b/:branch/booking/catalog', async c =>
    c.json(await catalog(store,await publishedBusiness(store,publicSlug(c.req.param('slug'))),identifier(c.req.param('branch')))))
  const conversationPath='/public/:slug/booking/conversation'
  app.post(conversationPath,async c=>{
    await admitPublic('slots',c)
    const business=await publishedBusiness(store,publicSlug(c.req.param('slug')))
    await abuseBudget(store,'assistant-conversation',business,120)
    return c.json(await assistantConversation(store,business,c.req.header('X-Conversation-Key'),
      await getSession(c),await input(c)),201)
  })
  app.get(conversationPath+'/:draft',async c=>c.json(await assistantConversation(store,
    await publishedBusiness(store,publicSlug(c.req.param('slug'))),c.req.header('X-Conversation-Key'),
    await getSession(c),{},identifier(c.req.param('draft')))))
  app.post(conversationPath+'/:draft',async c=>{
    const data=await input(c),business=await publishedBusiness(store,publicSlug(c.req.param('slug')))
    await admitPublic(data.operation==='confirm-booking'?'reserve':'slots',c)
    if(data.operation==='confirm-booking') await abuseBudget(store,'public-booking',business,80)
    return c.json(await assistantConversation(store,business,c.req.header('X-Conversation-Key'),
      await getSession(c),data,identifier(c.req.param('draft'))))
  })
  app.get('/workspaces/:id/assistant-configuration',async c=>
    c.json(await readAssistantConfiguration(store,await requireSession(c),identifier(c.req.param('id')))))
  app.post('/workspaces/:id/assistant-configuration',async c=>{
    await saveAssistantConfiguration(store,await requireSession(c),identifier(c.req.param('id')),await input(c))
    return c.body(null,204)
  })
  app.get('/public/:slug/booking/slots', async c => {
    await admitPublic('slots',c)
    return c.json(await publicSlots(store,await publishedBusiness(store,publicSlug(c.req.param('slug'))),new URL(c.req.url).searchParams))
  })
  app.get('/public/:slug/booking/alternatives', async c => {
    await admitPublic('slots',c)
    const business=await publishedBusiness(store,publicSlug(c.req.param('slug')))
    await abuseBudget(store,'public-branch-suggestions',business,40)
    return c.json(await alternativeBookingSlots(store,business,new URL(c.req.url).searchParams))
  })
  const schedulePath='/workspaces/:id/scheduling/:branch'
  app.get(schedulePath, async c => c.json(await schedulingDesk(store,identifier(c.req.param('id')),
    identifier(c.req.param('branch')),await requireSession(c,true),c.req.query('cursor'))))
  app.post(schedulePath, async c => {
    await configureScheduling(store,identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c,true),await input(c))
    return c.body(null,204)
  })
  app.get(schedulePath+'/dependents', async c => c.json(await dependentOptions(store,identifier(c.req.param('id')),
    identifier(c.req.param('branch')),await requireSession(c,true))))
  app.post(schedulePath+'/groups', async c => c.json(await groupCommand(store,identifier(c.req.param('id')),
    identifier(c.req.param('branch')),await requireSession(c,true),await input(c),c.req.header('Idempotency-Key') ?? '')))
  app.post('/public/:slug/booking/appointments', async c => {
    await admitPublic('reserve',c)
    const key=c.req.header('Idempotency-Key') ?? '',data=await input(c)
    if(!identifierKey(key) || !validSecret(data.guestKey)) throw new Rejected(400,'invalid_operation_details')
    const business=await publishedBusiness(store,publicSlug(c.req.param('slug')))
    await abuseBudget(store,'public-booking',business,80)
    return c.json(await createBooking(store,business,data,key),201)
  })
  app.get('/public/:slug/booking/family/:branch',async c=>c.json(await customerFamilyOptions(store,
    await publishedBusiness(store,publicSlug(c.req.param('slug'))),identifier(c.req.param('branch')),await requireSession(c))))
  app.get('/account/family-appointments',async c=>c.json(await customerFamilyAppointments(store,await requireSession(c))))
  app.post('/account/family-appointments/:id/review',async c=>c.json(await customerFamilyReview(store,
    identifier(c.req.param('id')),await requireSession(c,true),await input(c),false),201))
  app.post('/account/family-appointments/:id/confirm',async c=>c.json(await customerFamilyReview(store,
    identifier(c.req.param('id')),await requireSession(c,true),await input(c),true)))
  app.post('/public/:slug/booking/series', async c => {
    await admitPublic('reserve',c)
    const key=c.req.header('Idempotency-Key') ?? '',data=await input(c)
    const business=await publishedBusiness(store,publicSlug(c.req.param('slug')))
    if(data.preview!==true) await abuseBudget(store,'public-booking',business,80)
    return c.json(await publicRecurringBooking(store,business,data,key),data.preview===true?200:201)
  })
  app.post('/public/:slug/booking/waitlist',async c=>{
    await admitPublic('waitlist',c)
    const business=await publishedBusiness(store,publicSlug(c.req.param('slug')))
    return c.json(await enrolWaitlist(store,business,await input(c),c.req.header('Idempotency-Key') ?? ''),201)
  })
  app.get('/guest/waitlist/:id',async c=>{
    await admitPublic('track',c)
    return c.json(await privateOffers(store,identifier(c.req.param('id')),c.req.header('X-Booking-Key')))
  })
  app.post('/guest/waitlist/:id',async c=>{
    await admitPublic('waitlist',c)
    return c.json(await acceptOffer(store,identifier(c.req.param('id')),c.req.header('X-Booking-Key'),
      await input(c),c.req.header('Idempotency-Key') ?? ''),201)
  })
  app.post('/guest/waitlist/:id/withdraw',async c=>{
    await admitPublic('waitlist',c)
    return c.json(await withdrawWaitlist(store,identifier(c.req.param('id')),c.req.header('X-Booking-Key')))
  })
  app.get('/guest/appointments/:id', async c =>
    c.json(await bookingDetails(store,await guestScope(identifier(c.req.param('id')),c.req.header('X-Booking-Key')))))
  app.post('/guest/appointments/:id/assistant/:step',async c=>{
    const step=c.req.param('step')
    if(step!=='review' && step!=='confirm') throw new Rejected(404,'not_found')
    const visit=identifier(c.req.param('id')),key=c.req.header('X-Booking-Key')
    const scope=await guestScope(visit,key)
    const details=await input(c)
    if(details.operation!=='cancel' && details.operation!=='reschedule') throw new Rejected(400,'invalid_operation_details')
    const perform=step==='review'?issueGuestAppointmentAction:executeGuestAppointmentAction
    return c.json(await perform(store,scope,'guest-assistant:'+key,details))
  })
  app.get('/guest/appointments/:id/documents',async c=>c.json(await customerDocuments(store,
    identifier(c.req.param('id')),c.req.header('X-Booking-Key'))))
  app.post('/guest/appointments/:id/documents/access',async c=>c.json(await requestDocumentIntent(store,
    identifier(c.req.param('id')),c.req.header('X-Booking-Key'),await input(c)),202))
  app.post('/guest/appointments/:id/family',async c=>c.json(await respondFamilyInvitation(store,
    identifier(c.req.param('id')),c.req.header('X-Booking-Key'),await input(c))))
  app.post('/guest/appointments/:id/family-customer',async c=>c.json(await acceptCustomerFamilyGrant(store,
    identifier(c.req.param('id')),c.req.header('X-Booking-Key'),await input(c))))
  app.get('/guest/appointments/:id/handoff',async c=>c.json(await guestHandoff(store,identifier(c.req.param('id')),c.req.header('X-Booking-Key'))))
  app.post('/guest/appointments/:id/handoff',async c=>c.json(await guestHandoff(store,identifier(c.req.param('id')),
    c.req.header('X-Booking-Key'),await input(c))))
  app.get('/guest/appointments/:id/care',async c=>c.json(await customerCare(store,identifier(c.req.param('id')),c.req.header('X-Booking-Key'))))
  app.post('/guest/appointments/:id/care',async c=>c.json(await respondCustomerCare(store,
    identifier(c.req.param('id')),c.req.header('X-Booking-Key'),await input(c))))
  app.post('/guest/appointments/:id', async c => {
    const appointmentId=identifier(c.req.param('id')), key=c.req.header('X-Booking-Key')
    const data=await input(c)
    if(data.operation==='check-in') return c.json(await checkIn(store,{appointmentId},
      c.req.header('Idempotency-Key') ?? '',key,undefined,notifyQueue))
    const scope=await guestScope(appointmentId,key)
    if(data.operation==='attendance') return c.json(await respondToAttendance(store,scope,data))
    return c.json(data.operation==='reschedule' ? await rescheduleBooking(store,scope,data) : await changeBooking(store,scope,data.operation))
  })
  app.get('/workspaces/:id/appointments', async c =>
    c.json(await listBookings(store,identifier(c.req.param('id')),await requireSession(c,true),new URL(c.req.url).searchParams)))
  app.get('/workspaces/:id/appointments/:visit/documents',async c=>c.json(await staffDocuments(store,
    identifier(c.req.param('id')),identifier(c.req.param('visit')),await requireSession(c))))
  app.post('/workspaces/:id/appointments/:visit/documents',async c=>c.json(await changeDocument(store,
    identifier(c.req.param('id')),identifier(c.req.param('visit')),await requireSession(c),await input(c))))
  app.post('/workspaces/:id/appointments/:visit/documents/access',async c=>c.json(await reviewDocumentIntent(store,
    identifier(c.req.param('id')),identifier(c.req.param('visit')),await requireSession(c),await input(c))))
  app.post('/workspaces/:id/appointments/:visit/assistant/interpret',async c=>c.json(await interpretVisitRequest(store,
    identifier(c.req.param('id')),identifier(c.req.param('visit')),await requireSession(c),await input(c))))
  app.post('/workspaces/:id/appointments/:visit/assistant/review',async c=>c.json(await createVisitReview(store,
    identifier(c.req.param('id')),identifier(c.req.param('visit')),await requireSession(c),await input(c)),201))
  app.post('/workspaces/:id/appointments/:visit/assistant/confirm',async c=>c.json(await confirmVisitReview(store,
    identifier(c.req.param('id')),identifier(c.req.param('visit')),await requireSession(c),await input(c))))
  app.post('/workspaces/:id/booking/assistant-review',async c=>c.json(await createBookingReview(store,
    identifier(c.req.param('id')),await requireSession(c),await input(c)),201))
  app.post('/workspaces/:id/booking/assistant-confirm',async c=>c.json(await confirmBookingReview(store,
    identifier(c.req.param('id')),await requireSession(c),await input(c)),201))
  app.get('/workspaces/:id/appointments/:visit/care',async c=>c.json(await staffFollowups(store,identifier(c.req.param('id')),
    identifier(c.req.param('visit')),await requireSession(c))))
  app.post('/workspaces/:id/appointments/:visit/care',async c=>c.json(await changeStaffCare(store,identifier(c.req.param('id')),
    identifier(c.req.param('visit')),await requireSession(c),await input(c))))
  app.post('/workspaces/:id/appointments', async c =>
    c.json(await createBooking(store,identifier(c.req.param('id')),await input(c),c.req.header('Idempotency-Key') ?? '',await requireSession(c,true)),201))
  app.get('/workspaces/:id/booking/catalog',async c=>c.json(await authorizedBookingCatalog(store,identifier(c.req.param('id')),await requireSession(c,true))))
  app.get('/workspaces/:id/booking/slots',async c=>c.json(await authorizedBookingSlots(store,identifier(c.req.param('id')),
    await requireSession(c,true),new URL(c.req.url).searchParams)))
  app.post('/workspaces/:id/booking-policy',async c=>c.json(await updateBookingPolicy(store,identifier(c.req.param('id')),
    await requireSession(c,true),await input(c))))
  app.get('/workspaces/:id/booking-policy/:branch',async c=>c.json(await bookingPolicy(store,identifier(c.req.param('id')),
    await requireSession(c,true),identifier(c.req.param('branch')))))
  const jobs='/workspaces/:id/appointment-jobs/:branch'
  app.get(jobs+'/history',async c=>c.json(await appointmentAutomationHistory(store,identifier(c.req.param('id')),
    identifier(c.req.param('branch')),await requireSession(c))))
  app.post(jobs+'/history/replay',async c=>c.json(await replayAppointmentEventJob(store,identifier(c.req.param('id')),
    identifier(c.req.param('branch')),await requireSession(c),(await input(c)).jobId),202))
  app.get(jobs+'/recurring',async c=>c.json(await recurringJobHistory(store,identifier(c.req.param('id')),
    identifier(c.req.param('branch')),await requireSession(c))))
  app.post(jobs+'/recurring/replay',async c=>c.json(await replayRecurringJob(store,identifier(c.req.param('id')),
    identifier(c.req.param('branch')),await requireSession(c),await input(c)),202))
  app.post(jobs+'/recurring/reconcile',async c=>c.json(await reconcileLegacyRecurringJob(store,identifier(c.req.param('id')),
    identifier(c.req.param('branch')),await requireSession(c),await input(c))))
  app.get(jobs,async c=>c.json(await appointmentJobPolicy(store,await requireSession(c),identifier(c.req.param('id')),
    identifier(c.req.param('branch')))))
  app.put(jobs,async c=>c.json(await updateAppointmentJobs(store,await requireSession(c),identifier(c.req.param('id')),
    identifier(c.req.param('branch')),await input(c))))
  app.post(jobs,async c=>c.json(await runAppointmentJobs(store,await requireSession(c),identifier(c.req.param('id')),
    identifier(c.req.param('branch')))))
  app.post('/workspaces/:id/booking-series',async c=>c.json(await recurringBooking(store,identifier(c.req.param('id')),
    await requireSession(c,true),await input(c),c.req.header('Idempotency-Key') ?? '')))
  app.get('/workspaces/:id/booking-series/:series',async c=>c.json(await seriesDetails(store,identifier(c.req.param('id')),
    await requireSession(c,true),identifier(c.req.param('series')))))
  app.patch('/workspaces/:id/booking-series/:series',async c=>c.json(await rescheduleBookingSeries(store,identifier(c.req.param('id')),
    await requireSession(c,true),identifier(c.req.param('series')),await input(c))))
  app.delete('/workspaces/:id/booking-series/:series',async c=>c.json(await cancelBookingSeries(store,identifier(c.req.param('id')),
    await requireSession(c,true),identifier(c.req.param('series')))))
  app.get('/workspaces/:id/guest-recovery',async c=>c.json(await listGuestRecoveryEvents(store,await requireSession(c,true),
    identifier(c.req.param('id')))))
  app.post('/workspaces/:id/guest-recovery',async c=>c.json(await issueStaffGuestRecovery(store,await requireSession(c,true),
    identifier(c.req.param('id')),await input(c),notifyQueue),201))
  app.post('/workspaces/:id/guest-recovery/revoke',async c=>c.json(await revokeStaffGuestRecovery(store,await requireSession(c,true),
    identifier(c.req.param('id')),await input(c),notifyQueue)))
  app.post('/workspaces/:id/guest-recovery/restore',async c=>c.json(await restoreStaffGuestAccess(store,await requireSession(c,true),
    identifier(c.req.param('id')),await input(c),notifyQueue),201))
  app.get('/workspaces/:id/waitlist/:appointment',async c=>c.json(await waitlistDesk(store,identifier(c.req.param('id')),
    await requireSession(c,true),identifier(c.req.param('appointment')))))
  app.post('/workspaces/:id/waitlist',async c=>c.json(await offerCancelledSlot(store,identifier(c.req.param('id')),
    await requireSession(c,true),await input(c))))
  app.post('/workspaces/:id/waitlist/priority',async c=>c.json(await setWaitlistPriority(store,identifier(c.req.param('id')),
    await requireSession(c,true),await input(c))))
  app.post('/workspaces/:id/waitlist/reconcile',async c=>c.json(await reconcileCancelledSlot(store,identifier(c.req.param('id')),
    await requireSession(c,true),await input(c))))
  app.post('/workspaces/:id/appointments/:appointmentId/delay', async c =>
    c.json(await delayBooking(
      store, identifier(c.req.param('id')), await requireSession(c, true), identifier(c.req.param('appointmentId')), await input(c),
    )))
  app.post('/workspaces/:id/appointments/:appointmentId/attendance',async c=>
    c.json(await requestAttendance(store,identifier(c.req.param('id')),identifier(c.req.param('appointmentId')),
      await requireSession(c,true),await input(c))))
  app.post('/workspaces/:id/appointments/:appointmentId/reminder',async c=>
    c.json(await requestManualReminder(store,identifier(c.req.param('id')),identifier(c.req.param('appointmentId')),
      await requireSession(c,true),await input(c),keyOf(c)),202))
  app.post('/workspaces/:id/appointments/:appointmentId', async c => {
    const session=await requireSession(c,true), business=identifier(c.req.param('id'))
    const data=await input(c)
    const permission=data.operation==='reschedule'?'appointment.reschedule':data.operation==='confirm'?'appointment.confirm':'appointment.cancel'
    const scope=and(query('a.business_id=? AND a.id=?',business,identifier(c.req.param('appointmentId'))),appointmentGuard(session,business,permission))
    return c.json(data.operation==='reschedule' ? await rescheduleBooking(store,scope,data,session) : await changeBooking(store,scope,data.operation,session))
  })
  app.get('/workspaces/:id/queue', async c =>
    c.json(await queueSnapshot(store,identifier(c.req.param('id')),await requireSession(c,true),c.req.query('lane'))))
  app.get('/workspaces/:id/queue/consolidate/preview', async c => {
    const params = new URL(c.req.url).searchParams
    return c.json(await consolidationPreview(
      store, identifier(c.req.param('id')), await requireSession(c, true),
      identifier(params.get('source') ?? undefined), identifier(params.get('destination') ?? undefined),
    ))
  })
  app.post('/workspaces/:id/queue/consolidate', async c =>
    c.json(await consolidateLanes(
      store, identifier(c.req.param('id')), await requireSession(c, true),
      await input(c), c.req.header('Idempotency-Key') ?? '', notifyQueue,
    )))
  app.post('/workspaces/:id/queue', async c => {
    const session=await requireSession(c,true), business=identifier(c.req.param('id')), data=await input(c)
    if(data.operation==='repair-live') return c.json(await repairQueuePublication(store,business,session,
      identifier(typeof data.laneId==='string'?data.laneId:undefined),notifyQueue),202)
    if(data.operation==='display') {
      const lane=identifier(typeof data.laneId==='string' ? data.laneId : undefined)
      await setDisplay(store,business,session,data)
      notifyQueue?.(business,[lane])
      return c.json({id:lane})
    }
    return c.json(await changeQueue(store,business,session,data,c.req.header('Idempotency-Key') ?? '',notifyQueue))
  })
  app.get('/public/:slug/walk-in', async c =>
    c.json(await walkInCatalog(store,await publishedBusiness(store,publicSlug(c.req.param('slug'))))))
  app.post('/public/:slug/walk-in', async c => {
    await admitPublic('walk-in',c)
    const key=c.req.header('Idempotency-Key') ?? '',data=await input(c)
    if(!identifierKey(key) || !validSecret(data.guestKey)) throw new Rejected(400,'invalid_operation_details')
    const business=await publishedBusiness(store,publicSlug(c.req.param('slug')))
    await abuseBudget(store,'public-walk-in',business,80)
    return c.json(await walkIn(store,business,data,key,undefined,notifyQueue),201)
  })
  app.get('/guest/queue/:id', async c => {
    await admitPublic('track',c)
    return c.json(await queuePass(store,identifier(c.req.param('id')),c.req.header('X-Queue-Key')))
  })
  app.get('/guest/queue/:id/details', async c => {
    await admitPublic('track',c)
    const {customerName} = await queuePass(store,identifier(c.req.param('id')),c.req.header('X-Queue-Key'),undefined,true)
    return c.json({customerName})
  })
  app.post('/guest/queue/:id', async c => {
    if((await input(c)).operation!=='cancel') throw new Rejected(400,'invalid_operation_details')
    return c.json(await cancelWalkIn(store,identifier(c.req.param('id')),c.req.header('X-Queue-Key'),notifyQueue))
  })
  app.post('/guest/queue/:id/feedback', async c => {
    await admitPublic('track',c)
    return c.json(await recordVisitFeedback(store,identifier(c.req.param('id')),c.req.header('X-Queue-Key'),await input(c)))
  })
  app.get('/public/:slug/waiting/:lane', async c => {
    const business=await publishedBusiness(store,publicSlug(c.req.param('slug'))), lane=identifier(c.req.param('lane'))
    const snapshot=await publicWaiting(store,business,lane)
    if(c.req.header('X-Public-Wait-Estimate')!=='1') return c.json(snapshot)
    const allowed=await (candidate?.admission ?? localAdmission).allows('public-estimate',c.req.raw)
    return c.json({...snapshot,estimate:allowed ? await publicQueueEstimate(store,business,lane,snapshot) : null})
  })
  for(const kind of ['appointment','walk-in'] as const) {
    const path=kind==='appointment' ? '/guest/appointments/:id/communications' : '/guest/queue/:id/communications'
    app.get(path,async c=>c.json(await guestCommunications(store,kind,identifier(c.req.param('id')),
      c.req.header(communicationNotificationAccess[kind]))))
    app.put(path,async c=>c.json(await changeCommunicationPreference(store,kind,identifier(c.req.param('id')),
      c.req.header(communicationNotificationAccess[kind]),await input(c))))
  }
  app.get('/workspaces/:id/communications',async c=>
    c.json(await communicationsDesk(store,identifier(c.req.param('id')),await requireSession(c))))
  app.post('/workspaces/:id/communications',async c=>{
    if((await input(c)).operation!=='process-local') throw new Rejected(400,'invalid_operation_details')
    return c.json(await processLocalCommunications(store,identifier(c.req.param('id')),await requireSession(c)))
  })
  app.put('/workspaces/:id/communications/settings',async c=>
    c.json(await saveCommunicationSettings(store,identifier(c.req.param('id')),await requireSession(c),await input(c))))
  app.post('/workspaces/:id/communications/templates',async c=>
    c.json(await saveNotificationTemplate(store,identifier(c.req.param('id')),await requireSession(c),await input(c))))
  app.post('/workspaces/:id/communications/templates/preview',async c=>
    c.json(await previewNotificationTemplate(store,identifier(c.req.param('id')),await requireSession(c),await input(c))))
  app.post('/workspaces/:id/communications/templates/test-email',async c=>
    c.json(await testEmailTemplateDelivery(store,identifier(c.req.param('id')),await requireSession(c),await input(c))))
  app.get('/workspaces/:id/customers',async c=>c.json(await listCustomers(store,identifier(c.req.param('id')),
    await requireSession(c),new URL(c.req.url).searchParams)))
  app.post('/workspaces/:id/customers',async c=>c.json(await saveCustomer(store,identifier(c.req.param('id')),
    await requireSession(c),await input(c),c.req.header('Idempotency-Key') ?? '')))
  app.get('/workspaces/:id/customers/:customer',async c=>c.json(await customerDetails(store,identifier(c.req.param('id')),
    await requireSession(c),identifier(c.req.param('customer')))))
  app.get('/workspaces/:id/customers/:customer/visits',async c=>c.json(await visitCandidates(store,identifier(c.req.param('id')),
    await requireSession(c),identifier(c.req.param('customer')),new URL(c.req.url).searchParams)))
  app.post('/workspaces/:id/customers/:customer/visits',async c=>c.json(await changeCustomerVisit(store,identifier(c.req.param('id')),
    await requireSession(c),identifier(c.req.param('customer')),await input(c))))
  app.post('/workspaces/:id/customers/:customer/merge',async c=>c.json(await changeCustomerMerge(store,identifier(c.req.param('id')),
    await requireSession(c),identifier(c.req.param('customer')),await input(c))))
  app.get('/workspaces/:id/customers/:customer/duplicates/:branch',async c=>c.json(await duplicateCandidates(store,
    identifier(c.req.param('id')),identifier(c.req.param('customer')),identifier(c.req.param('branch')),await requireSession(c))))
  app.get('/workspaces/:id/family/:branch',async c=>c.json(await familyInvitations(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c))))
  app.post('/workspaces/:id/family/:branch',async c=>c.json(await changeFamilyInvitation(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c),await input(c))))
  app.get('/workspaces/:id/retention/:branch',async c=>c.json(await retentionPreview(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c),undefined,new URL(c.req.url).searchParams)))
  app.post('/workspaces/:id/retention/:branch',async c=>c.json(await retentionPreview(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c),await input(c))))
  app.get('/workspaces/:id/review-destination/:branch',async c=>c.json(await branchReviewDestination(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c))))
  app.put('/workspaces/:id/review-destination/:branch',async c=>c.json(await branchReviewDestination(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c),await input(c))))
  app.get('/workspaces/:id/handoffs/:branch',async c=>c.json(await branchHandoffs(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c),undefined,
    integer(Number(c.req.query('before')??Number.MAX_SAFE_INTEGER),1,Number.MAX_SAFE_INTEGER))))
  app.get('/workspaces/:id/family-customers/:branch',async c=>c.json(await familyCustomerInvitations(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c))))
  app.post('/workspaces/:id/family-customers/:branch',async c=>c.json(await familyCustomerInvitations(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c,true),await input(c))))
  app.get('/workspaces/:id/conversation-handoffs/:branch',async c=>c.json(await conversationHandoffInbox(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c),undefined,
    integer(Number(c.req.query('before')??Number.MAX_SAFE_INTEGER),1,Number.MAX_SAFE_INTEGER))))
  app.post('/workspaces/:id/conversation-handoffs/:branch',async c=>c.json(await conversationHandoffInbox(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c,true),await input(c))))
  app.post('/workspaces/:id/handoffs/:branch',async c=>c.json(await branchHandoffs(store,
    identifier(c.req.param('id')),identifier(c.req.param('branch')),await requireSession(c),await input(c))))
  app.get('/workspaces/:id/reports',async c=>c.json(await operationalReport(store,identifier(c.req.param('id')),
    await requireSession(c),new URL(c.req.url).searchParams)))
  app.get('/workspaces/:id/reports/export',async c=>{
    const params=new URL(c.req.url).searchParams
    const rawFmt = params.get('format')
    const format = rawFmt === 'xlsx' ? 'xlsx' : rawFmt === 'pdf' ? 'pdf' : 'csv'
    const exported=await exportOperationalReport(store,identifier(c.req.param('id')),await requireSession(c,true),params,format)
    const bodyData = typeof exported.body === 'string'
      ? exported.body
      : exported.body.buffer.slice(exported.body.byteOffset, exported.body.byteOffset + exported.body.byteLength) as ArrayBuffer
    return c.body(bodyData,200,{
      'Content-Type':exported.contentType,
      'Content-Disposition':`attachment; filename="${exported.filename}"`,
    })
  })

  const finance = '/workspaces/:id/finance'
  const keyOf = (c: RequestContext) => c.req.header('Idempotency-Key') ?? ''
  app.get('/platform',async c=>c.json(await platformDashboard(store,await requireSession(c),new URL(c.req.url).searchParams)))
  app.post('/platform',async c=>c.json(await changePlatform(store,await requireSession(c),await input(c))))
  app.get('/workspaces/:id/commercial-plans',async c=>c.json(await tenantPlans(store,await requireSession(c),identifier(c.req.param('id')))))
  app.post('/workspaces/:id/commercial-plans',async c=>c.json(await tenantPlanRequest(store,await requireSession(c),
    identifier(c.req.param('id')),keyOf(c),await input(c))))
  app.get('/workspaces/:id/integrations',async c=>c.json(await integrationView(store,await requireSession(c),identifier(c.req.param('id')))))
  app.post('/workspaces/:id/integrations',async c=>c.json(await changeIntegration(store,await requireSession(c),
    identifier(c.req.param('id')),await input(c))))
  app.get('/integrations/v1/appointments',async c=>c.json({appointments:await integrationAppointments(store,c.req.header('Authorization'))}))
  app.get('/workspaces/:id/industry-template',async c=>c.json(await readIndustryTemplate(store,await requireSession(c),identifier(c.req.param('id')))))
  app.post('/workspaces/:id/industry-template',async c=>c.json(await saveIndustryTemplate(store,await requireSession(c),
    identifier(c.req.param('id')),await input(c))))
  app.get(finance+'/settings',async c=>c.json(await financeSettings(store,await requireSession(c),identifier(c.req.param('id')))))
  app.get(finance+'/branch/:branch/capabilities',async c=>c.json(await financeNavigation(store,await requireSession(c),
    identifier(c.req.param('id')),identifier(c.req.param('branch')))))
  app.get(finance+'/branch/:branch',async c=>c.json(await financeDesk(store,await requireSession(c),
    identifier(c.req.param('id')),identifier(c.req.param('branch')))))
  app.get(finance+'/branch/:branch/obligations/:target',async c=>c.json(await financeDesk(store,await requireSession(c),
    identifier(c.req.param('id')),identifier(c.req.param('branch')),identifier(c.req.param('target')))))
  app.post(finance,async c=>c.json(await manageFinance(store,await requireSession(c),identifier(c.req.param('id')),keyOf(c),await input(c))))
  app.post(finance+'/invoices',async c=>c.json(await invoiceCommand(store,await requireSession(c),identifier(c.req.param('id')),keyOf(c),await input(c))))
  app.get(finance+'/branch/:branch/invoices',async c=>c.json(await invoices(store,await requireSession(c),
    identifier(c.req.param('id')),identifier(c.req.param('branch')))))
  app.get(finance+'/subscription',async c=>c.json(await subscriptionView(store,await requireSession(c),identifier(c.req.param('id')))))
  app.post(finance+'/subscription',async c=>c.json(await subscriptionCommand(store,await requireSession(c),
    identifier(c.req.param('id')),keyOf(c),await input(c))))
  app.get(finance+'/branch/:branch/report',async c=>{
    const period=new URL(c.req.url).searchParams
    const exporting=period.get('format')==='csv'
    const result=await financialReport(store,await requireSession(c),identifier(c.req.param('id')),
      identifier(c.req.param('branch')),period,exporting)
    return typeof result==='string' ? c.body(result,200,{'Content-Type':'text/csv; charset=utf-8',
      'Content-Disposition':'attachment; filename="financial-report.csv"'}) : c.json(result)
  })
  for (const visit of ['appointment','walk-in'] as const) {
    const path = visit==='appointment' ? '/guest/appointments/:id/payment' : '/guest/queue/:id/payment'
    const header = visit==='appointment' ? 'X-Booking-Key' : 'X-Queue-Key'
    app.get(path,async c=>c.json(await guestFinance(store,visit,identifier(c.req.param('id')),c.req.header(header))))
    app.post(path,async c=>c.json(await guestFinance(store,visit,identifier(c.req.param('id')),c.req.header(header),
      { key:keyOf(c),data:await input(c) })))
  }
  app.notFound(c => errorResponse(c, new Rejected(404, 'route_unavailable')))
  app.onError((error, c) => {
    if (error instanceof Rejected) return errorResponse(c, error)
    if (error.message.includes('finance_plan_limit')) return errorResponse(c,new Rejected(409,'finance_plan_limit'))
    if (error.message.includes('platform_admission_limit')) return errorResponse(c,new Rejected(409,'platform_admission_limit'))
    if (error.message.includes('platform_public_hold')) return errorResponse(c,new Rejected(409,'platform_public_hold'))
    diagnostic({ event: 'phase2_request_failed', requestId: c.var.requestId })
    return c.json({ error: { code: 'service_unavailable', requestId: c.var.requestId } }, 503)
  })
  return app
}
