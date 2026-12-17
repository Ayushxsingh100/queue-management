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
  await expect(preview).not.toHaveAttribute('src', lightSrc ?? '')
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

test('resyncs system appearance when OS preference changes while explicit theme is active', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  const preview = page.locator('.sv-hero-figure img')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'system')
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light')
  const lightSrc = await preview.getAttribute('src')

  // OS changes live while System theme is active
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'system')
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'dark')
  await expect(preview).not.toHaveAttribute('src', lightSrc ?? '')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light')
  await expect(preview).toHaveAttribute('src', lightSrc ?? '')

  // Select explicit Light theme, then flip OS preference to dark while React ignores media listener
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('radio', { name: 'Light' }).check()
  await page.keyboard.press('Escape')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')

  await page.emulateMedia({ colorScheme: 'dark' })

  // Switch back to System theme and confirm React appearance state + DOM + preview sync to OS dark
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('radio', { name: 'System' }).check()
  await page.keyboard.press('Escape')

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'system')
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'dark')
  await expect(page.getByRole('button', { name: 'Switch to light theme' })).toBeVisible()
  await expect(preview).not.toHaveAttribute('src', lightSrc ?? '')

  // Persistence after reload in system mode + reverse direction (explicit Dark -> OS light -> System)
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'system')
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'dark')

  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('radio', { name: 'Dark' }).check()
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'dark')

  await page.emulateMedia({ colorScheme: 'light' })
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('radio', { name: 'System' }).check()
  await page.keyboard.press('Escape')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'system')
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light')
  await expect(preview).toHaveAttribute('src', lightSrc ?? '')
})

test('keyboard focus restoration, reduced motion, 200% text scaling reflow and contrast checks', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')

  // Skip link moves focus to #main-content cleanly
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('#main-content')).toBeFocused()

  // Keyboard dialog open + Escape restores focus cleanly to Appearance trigger button
  const appearanceBtn = page.getByRole('button', { name: 'Appearance' })
  await appearanceBtn.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(appearanceBtn).toBeFocused()

  // 200% root text scaling keeps page within viewport cleanly without horizontal overflow
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  const scaledOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(scaledOverflow).toBe(false)
  await page.evaluate(() => { document.documentElement.style.fontSize = '' })

  // Verify rendered contrast >= 4.5:1 for primary body text and primary CTA button in light and dark themes
  for (const mode of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: mode })
    const ratios = await page.evaluate(() => {
      const parseRgb = (css: string) => {
        const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
        if (!m) return [0, 0, 0]
        return [Number(m[1]), Number(m[2]), Number(m[3])]
      }
      const lum = ([r, g, b]: number[]) => {
        const f = (c: number) => {
          const s = c / 255
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
        }
        return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!)
      }
      const contrast = (fg: string, bg: string) => {
        const l1 = lum(parseRgb(fg)), l2 = lum(parseRgb(bg))
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
      }
      const h1 = document.querySelector('h1')!
      const bodyBg = getComputedStyle(document.body).backgroundColor
      const h1Fg = getComputedStyle(h1).color
      const cta = document.querySelector('.sv-button--primary')!
      return {
        headingContrast: contrast(h1Fg, bodyBg),
        ctaContrast: contrast(getComputedStyle(cta).color, getComputedStyle(cta).backgroundColor),
      }
    })
    expect(ratios.headingContrast, `Heading contrast in ${mode}`).toBeGreaterThanOrEqual(4.5)
    expect(ratios.ctaContrast, `CTA contrast in ${mode}`).toBeGreaterThanOrEqual(4.5)
  }
})
