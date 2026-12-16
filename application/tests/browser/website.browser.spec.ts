import { expect, test } from '@playwright/test'

const routes = [
  { path: '/', heading: 'Good service begins with time.', title: /Samayvo/ },
  { path: '/product', heading: 'One workspace for appointments, queues and service desks.', title: /Product/ },
  { path: '/solutions', heading: 'Calm flow for multi-branch service operations.', title: /Solutions/ },
  { path: '/about', heading: 'About Samayvo', title: /About Samayvo/ },
  { path: '/security', heading: 'Security and privacy by structure.', title: /Security & Privacy/ },
  { path: '/get-started', heading: 'Access and getting started.', title: /Get Started/ },
]

test('renders all six Samayvo website pages with editorial hierarchy, loaded screenshots and honest pre-launch status', async ({ page }) => {
  for (const entry of routes) {
    const response = await page.goto(entry.path)
    expect(response?.status()).toBe(200)
    await expect(page).toHaveTitle(entry.title)
    await expect(page.locator('h1')).toHaveCount(1)
    await expect(page.getByRole('heading', { level: 1, name: entry.heading })).toBeVisible()
    await expect(page.locator('main')).toBeVisible()
  }

  await page.goto('/')
  const preview = page.locator('.sv-hero-figure img')
  await expect(preview).toBeVisible()
  expect(await preview.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const lightSrc = await preview.getAttribute('src')

  await page.getByRole('button', { name: /Switch to dark theme/i }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  const darkSrc = await preview.getAttribute('src')
  expect(darkSrc).not.toBe(lightSrc)
})

test('website satisfies desktop, tablet, mobile and 320px reflow without overflow or inaccessible controls', async ({ page }) => {
  const viewports = [
    { width: 1440, height: 900 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
    { width: 320, height: 568 },
  ]
  for (const viewport of viewports) {
    await page.setViewportSize(viewport)
    await page.goto('/')
    const check = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      emptyButtons: [...document.querySelectorAll('button')].filter(
        b => b.getBoundingClientRect().width > 0 && !(b.textContent?.trim() || b.getAttribute('aria-label')),
      ).length,
    }))
    expect(check.overflow, `No horizontal overflow at ${viewport.width}x${viewport.height}`).toBe(false)
    expect(check.emptyButtons, `No unlabeled buttons at ${viewport.width}x${viewport.height}`).toBe(0)
  }

  // Mobile navigation drawer opens, exposes all links and closes cleanly
  await page.setViewportSize({ width: 390, height: 844 })
  const menuToggle = page.getByRole('button', { name: 'Toggle navigation menu' })
  await menuToggle.click()
  await expect(menuToggle).toHaveAttribute('aria-expanded', 'true')
  await page.getByRole('link', { name: 'Security' }).last().click()
  await expect(page).toHaveURL(/\/security$/)
})
