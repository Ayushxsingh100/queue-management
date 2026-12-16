import { expect, test } from './isolated'
import { deflateSync } from 'node:zlib'
import { device, signup, signin, onboard, state, post, put, get, del, profile, properties, uniqueSlug, body, measure, headers } from './helpers'

test('atomic onboarding, scoped profiles and workspace switching retain private defaults', async ({ browser }) => {
  const owner = await device(browser, 'business')
  const second = await device(browser, 'other-business')
  try {
    await signup(owner)
    await signup(second)
    const key = crypto.randomUUID()
    const rollback = await post(owner.request, '/workspaces', profile('Rollback attempt', 'rollback-proof'), { 'Idempotency-Key': key })
    expect(rollback.status()).toBe(503)
    expect((await rollback.text()).includes('synthetic_onboarding_rollback_probe')).toBe(false)
    const counts = await body(await state(owner.request, 'inspectOnboarding', 'rollback-proof', 200))
    expect(counts).toEqual({ businesses: 0, receipts: 0, branches: 0 })

    const sameSlug = uniqueSlug()
    const input = profile('First public project', sameSlug)
    const keys = [crypto.randomUUID(), crypto.randomUUID()]
    const duplicate = await Promise.all([owner,second].map((actor,index) =>
      post(actor.request, '/workspaces', input, { 'Idempotency-Key': keys[index]! })))
    expect(duplicate.map(reply => reply.status()).sort()).toEqual([201,409])
    const winnerIndex = duplicate.findIndex(reply => reply.status() === 201)
    const winner = winnerIndex === 0 ? owner : second
    const outsider = winnerIndex === 0 ? second : owner
    const { businessId } = await duplicate[winnerIndex]!.json() as { businessId: string }
    measure('onboarding complete', duplicate[winnerIndex]!)
    const replay = await post(winner.request, '/workspaces', input, { 'Idempotency-Key': keys[winnerIndex]! })
    expect(replay.status()).toBe(200)
    expect((await replay.json()).businessId).toBe(businessId)
    expect((await post(winner.request, '/workspaces', { ...input, name: 'Mismatch replay' },
      { 'Idempotency-Key': keys[winnerIndex]! })).status()).toBe(409)
    const resource = '/workspaces/' + businessId
    const privateView = await get(winner.request, resource)
    expect(privateView.status()).toBe(200)
    measure('workspace private read', privateView)
    const own = await privateView.json()
    expect(own.contactVerification).toEqual({ email: 'unverified', phone: 'unverified' })
    expect(own.branches).toEqual([{ id: 'main', name: 'Main branch' }])
    expect((await get(outsider.request, resource)).status()).toBe(404)
    expect((await put(outsider.request, resource + '/profile', { ...input, published: true })).status()).toBe(404)
    expect((await get(winner.request, '/public/' + sameSlug)).status()).toBe(404)
    expect((await put(winner.request, resource + '/profile', { ...input, website: 'javascript:void(0)', published: true })).status()).toBe(400)
    expect((await put(winner.request, resource + '/profile', { ...input, published: true })).status()).toBe(204)
    const publicResponse = await get(outsider.request, '/public/' + sameSlug)
    const publicView = await body<Record<string, unknown>>(publicResponse)
    expect(publicView.name).toBe(input.name)
    expect(publicView.businessId).toBeUndefined()
    expect(publicView.email).toBeUndefined()
    expect(publicView.contactVerification).toBeUndefined()
    expect(publicView.settings).toBeUndefined()
    expect(publicResponse.headers()['cache-control']).toContain('no-store')

    await onboard(winner, 'Second workspace', uniqueSlug())
    await winner.page.goto('/workspace')
    await winner.page.getByRole('button', { name: 'Settings', exact: true }).click()
    const switcher = winner.page.getByLabel('Active business')
    await expect(switcher.locator('option')).toHaveCount(2)
    await switcher.selectOption({ label: 'Second workspace' })
    await expect(winner.page.getByLabel('Business name', { exact: true })).toHaveValue('Second workspace')
    await switcher.selectOption({ label: input.name })
    await expect(winner.page.getByLabel('Business name', { exact: true })).toHaveValue(input.name)
    await expect(winner.page.getByLabel('Authorised branch')).toBeVisible()

    await state(winner.request, 'suspendBusiness', businessId)
    expect((await get(winner.request, resource)).status()).toBe(404)
    expect((await get(outsider.request, '/public/' + sameSlug)).status()).toBe(404)
    await state(winner.request, 'enableBusiness', businessId)
    expect((await put(winner.request, resource + '/profile', { ...input, published: false })).status()).toBe(204)
    expect((await get(outsider.request, '/public/' + sameSlug)).status()).toBe(404)

    const ownCustomer=await body<{id:string}>(await post(winner.request,resource+'/customers',{
      name:'Synthetic tenant-bound customer',tags:[],archived:false,preference:'none',
    },{'Idempotency-Key':crypto.randomUUID()}))
    const otherWorkspace=await onboard(outsider,'Another synthetic business',uniqueSlug())
    const today=new Date().toISOString().slice(0,10)
    expect((await get(outsider.request,resource+'/customers')).status()).toBe(404)
    expect((await get(outsider.request,resource+'/customers/'+ownCustomer.id)).status()).toBe(404)
    expect((await get(outsider.request,resource+'/reports?'+new URLSearchParams({from:today,to:today}))).status()).toBe(404)
    const separate=await body<{customers:unknown[]}>(await get(outsider.request,'/workspaces/'+otherWorkspace.businessId+'/customers'))
    expect(separate.customers).toEqual([])
  } finally { await owner.context.close(); await second.context.close() }
})

async function newInvite(owner: Awaited<ReturnType<typeof device>>, path: string, role: string, branchId?: string, recipient?: string) {
  const reply = await post(owner.request, path + '/invitations', { role, branchId, recipient })
  return body<{ id: string; code: string }>(reply, 201)
}

test('one-use and scoped invitations, role boundaries, revocation and ownership transfer', async ({ browser }) => {
  const owner = await device(browser, 'owner')
  const recipient = await device(browser, 'recipient')
  const administrator = await device(browser, 'administrator')
  try {
    await signup(owner); await signup(recipient); await signup(administrator)
    const { businessId } = await onboard(owner, 'Team workspace', uniqueSlug())
    const path = '/workspaces/' + businessId
    await state(owner.request, 'addBranch', businessId)
    expect((await post(owner.request, path + '/invitations', { role: 'owner' })).status()).toBe(400)
    expect((await post(owner.request, path + '/invitations', { role: 'staff', branchId: 'unknown' })).status()).toBe(403)
    expect((await post(owner.request, path + '/invitations', { role: 'administrator' })).status()).toBe(400)
    const privileged = await newInvite(owner, path, 'administrator', undefined, administrator.handle)
    expect((await post(recipient.request, '/invitations/accept', { code: privileged.code, confirmed: true })).status()).toBe(404)
    const elevated = await post(administrator.request, '/invitations/accept', { code: privileged.code, confirmed: true })
    expect(elevated.status()).toBe(200)
    expect((await post(administrator.request, path + '/invitations', { role: 'administrator', recipient: recipient.handle })).status()).toBe(404)
    expect((await post(administrator.request, path + '/invitations', { role: 'staff', branchId: 'elsewhere' })).status()).toBe(403)

    const revoked = await newInvite(owner, path, 'staff')
    expect((await del(owner.request, path + '/invitations/' + revoked.id)).status()).toBe(204)
    expect((await post(recipient.request, '/invitations/accept', { code: revoked.code, confirmed: true })).status()).toBe(404)
    const expired = await newInvite(owner, path, 'staff')
    await state(owner.request, 'expireInvite', expired.id)
    expect((await post(recipient.request, '/invitations/accept', { code: expired.code, confirmed: true })).status()).toBe(404)
    const scoped = await newInvite(administrator, path, 'branch-member', 'second')
    expect((await post(recipient.request, '/invitations/accept', { code: scoped.code, confirmed: false })).status()).toBe(400)
    const replay = await Promise.all([1,2].map(() => post(recipient.request, '/invitations/accept', { code: scoped.code, confirmed: true })))
    expect(replay.filter(reply => reply.status() === 200).length).toBe(1)
    expect(replay.every(reply => [200,401,404].includes(reply.status()))).toBe(true)
    measure('invitation acceptance', replay.find(reply => reply.status() === 200)!)
    const workspace = await body<{ branches: { id: string }[]; settings?: unknown }>(await get(recipient.request, path))
    expect(workspace.branches.map(branch => branch.id)).toEqual(['second'])
    expect(workspace.settings).toBeUndefined()
    expect((await get(recipient.request, path + '/roster')).status()).toBe(404)
    const roster = await body<{ members: { userId: string; loginName: string; role: string }[] }>(await get(owner.request, path + '/roster'))
    const ownerId = roster.members.find(member => member.loginName === owner.handle)!.userId
    const recipientId = roster.members.find(member => member.loginName === recipient.handle)!.userId
    const adminId = roster.members.find(member => member.loginName === administrator.handle)!.userId
    expect((await post(administrator.request, path + '/members/' + ownerId, { operation: 'revoke' })).status()).toBe(404)
    expect((await post(administrator.request, path + '/members/' + recipientId, { operation: 'transfer' })).status()).toBe(404)
    expect((await post(owner.request, path + '/members/' + ownerId, { operation: 'revoke' })).status()).toBe(403)
    expect((await post(owner.request, '/account/deactivate')).status()).toBe(409)
    expect((await post(administrator.request, path + '/members/' + recipientId,
      { operation: 'assign', role: 'staff' })).status()).toBe(204)
    expect((await get(recipient.request, path)).status()).toBe(404)
    await signin(recipient)
    expect((await get(recipient.request, path)).status()).toBe(200)
    expect((await post(administrator.request, path + '/members/' + recipientId, { operation: 'revoke' })).status()).toBe(204)
    expect((await get(recipient.request, path)).status()).toBe(404)
    const before = await properties(owner)
    expect((await post(owner.request, path + '/members/' + adminId, { operation: 'transfer' })).status()).toBe(204)
    const changed = await properties(owner)
    expect(changed.currentSessionId === before.currentSessionId).toBe(false)
    expect((await get(administrator.request, path)).status()).toBe(404)
    await signin(administrator)
    expect((await (await get(administrator.request, path)).json()).role).toBe('owner')
    expect((await (await get(owner.request, path)).json()).role).toBe('administrator')
  } finally { await Promise.all([owner.context.close(), recipient.context.close(), administrator.context.close()]) }
})

const polynomial = 0xedb88320
function pngChunk(name: string, data: Buffer) {
  const start = Buffer.alloc(4)
  start.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(name), data])
  let crc = -1
  for (const byte of body) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? polynomial : 0)
  }
  const end = Buffer.alloc(4)
  end.writeUInt32BE((crc ^ -1) >>> 0)
  return Buffer.concat([start,body,end])
}
function smallPng(width = 1) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(1,4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', header),
    pngChunk('tEXt', Buffer.from('Synthetic\0metadata rejected from publication')),
    pngChunk('IDAT', deflateSync(Buffer.from([0,0,100,0,255]))), pngChunk('IEND', Buffer.alloc(0)),
  ])
}

test('public branding renders safely, validates image content and strips ancillary metadata', async ({ browser }) => {
  const actor = await device(browser, 'branding')
  try {
    await signup(actor)
    const slug = uniqueSlug()
    const { businessId } = await onboard(actor, 'Synthetic brand', slug)
    const path = '/workspaces/' + businessId
    const upload = (data: Buffer) => actor.request.put('/api/v2' + path + '/media/logo', {
      headers: { ...headers, 'Content-Type': 'image/png' }, data,
    })
    expect((await upload(Buffer.from('<svg></svg>'))).status()).toBe(400)
    expect((await upload(smallPng(300))).status()).toBe(400)
    expect((await upload(Buffer.alloc(16_385))).status()).toBe(413)
    const added = await upload(smallPng())
    expect(added.status()).toBe(204)
    measure('logo upload complete', added)
    expect((await get(actor.request, '/public/' + slug + '/media/logo')).status()).toBe(404)
    const published = { ...profile('Synthetic brand', slug), description: '<script>not markup</script>', published: true }
    expect((await put(actor.request, path + '/profile', published)).status()).toBe(204)
    const logo = await get(actor.request, '/public/' + slug + '/media/logo')
    expect(logo.status()).toBe(200)
    expect(logo.headers()['content-type']).toBe('image/png')
    expect((await logo.body()).includes(Buffer.from('tEXt'))).toBe(false)
    await actor.page.goto('/profile/' + slug)
    await expect(actor.page.getByRole('heading', { name: 'Synthetic brand' })).toBeVisible()
    await expect(actor.page.getByText(published.description)).toBeVisible()
    await expect(actor.page.getByRole('img', { name: 'Synthetic brand logo' })).toBeVisible()
    expect((await put(actor.request, path + '/profile', {...published,highlights:Array(6).fill('Too many')})).status()).toBe(400)
    expect((await put(actor.request, path + '/profile', {...published,highlights:['Step-free entrance','<script>Plain highlight</script>']})).status()).toBe(204)
    await actor.page.reload()
    const highlights=actor.page.getByRole('list',{name:'Business highlights'})
    await expect(highlights.getByRole('listitem')).toHaveText(['Step-free entrance','<script>Plain highlight</script>'])
    expect((await put(actor.request, path + '/profile', published)).status()).toBe(204)
    await actor.page.reload()
    await expect(highlights).toBeVisible()
    await expect(actor.page.getByRole('button', { name: /book appointment/i })).toHaveCount(0)
    expect((await put(actor.request, path + '/profile', { ...published, published: false })).status()).toBe(204)
    expect((await get(actor.request, '/public/' + slug + '/media/logo')).status()).toBe(404)
  } finally { await actor.context.close() }
})
