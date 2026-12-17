import { useEffect, useState } from 'react'

export type Theme = 'system' | 'light' | 'dark'
export type Appearance = 'light' | 'dark'

export const themes: readonly Theme[] = ['system', 'light', 'dark']

export function readStoredTheme(): Theme {
  try {
    const saved = localStorage.getItem('queue-theme')
    return saved === 'light' || saved === 'dark' ? saved : 'system'
  } catch {
    return 'system'
  }
}

export function resolveAppearance(theme: Theme): Appearance {
  if (theme === 'light' || theme === 'dark') return theme
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function applyAppearance(theme: Theme) {
  const appearance = resolveAppearance(theme)
  document.documentElement.dataset.theme = theme
  document.documentElement.dataset.appearance = appearance
  try {
    localStorage.setItem('queue-theme', theme)
  } catch {
    /* theme remains active in current window */
  }
  return appearance
}

export function useAppearance() {
  const [theme, setTheme] = useState<Theme>(readStoredTheme)
  const [systemAppearance, setSystemAppearance] = useState<Appearance>(() => resolveAppearance('system'))
  const appearance: Appearance = theme === 'system' ? systemAppearance : theme

  useEffect(() => {
    const resolved = applyAppearance(theme)
    if (theme !== 'system') return
    setSystemAppearance(resolved)
    if (typeof window === 'undefined' || !window.matchMedia) return
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => setSystemAppearance(applyAppearance('system'))
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [theme])

  const toggleAppearance = () => {
    setTheme(appearance === 'dark' ? 'light' : 'dark')
  }

  return { theme, setTheme, appearance, toggleAppearance }
}
