import { expect, test } from '@playwright/test'

test('install assets resolve and offline navigation has no private response cache', async ({ page, context, request }) => {
  const manifest = await request.get('/queue.webmanifest')
  expect(manifest.ok()).toBe(true)
  const details = await manifest.json() as { start_url: string; icons: { src: string; sizes: string }[] }
  expect(details.start_url).toBe('/')
  expect(details.icons.map(icon => icon.sizes)).toEqual(['192x192', '512x512'])
  for (const icon of details.icons) {
    const file = await request.get(icon.src)
    expect(file.ok()).toBe(true)
    expect(file.headers()['content-type']).toContain('image/png')
    expect((await file.body()).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  }

  await page.goto('/')
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
  expect(await page.evaluate(() => caches.keys())).toEqual([])
  await context.setOffline(true)
  try {
    await page.goto('/workspace')
    await expect(page.getByRole('heading', { name: 'You’re offline' })).toBeVisible()
    expect(await page.evaluate(() => caches.keys())).toEqual([])
  } finally { await context.setOffline(false) }
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
})
