import { useSyncExternalStore } from 'react'

// Dark or light, for the whole site. The colours of both are in src/index.css;
// this only says which set is on, as <html data-theme="light">. The choice is
// kept on this device. A line in index.html sets it before anything is drawn,
// so a light page never starts with a dark flash.

export type Theme = 'dark' | 'light'
export const THEME_KEY = 'web-eval:theme' // also in index.html

const listeners = new Set<() => void>()
const read = (): Theme => {
  try { return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark' } catch { return theme }
}
let theme: Theme = 'dark'
theme = read()

function show(next: Theme) {
  theme = next
  document.documentElement.dataset.theme = next
  // The browser's own bar on a phone, like the bar of the page.
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', next === 'light' ? '#ffffff' : '#020523')
  listeners.forEach(l => l())
}

/** At once; index.css fades the colours. */
export function setTheme(next: Theme): void {
  try { localStorage.setItem(THEME_KEY, next) } catch { /* storage off: until the page is closed */ }
  show(next)
}

export const getTheme = (): Theme => theme
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export const useTheme = (): Theme => useSyncExternalStore(subscribe, getTheme)

/** Once, when the site starts. */
export function startTheme(): void {
  show(theme)
  // Changed in another tab, or before this page came back with "Back".
  const follow = () => { const now = read(); if (now !== theme) show(now) }
  addEventListener('storage', e => { if (e.key === THEME_KEY || e.key === null) follow() })
  addEventListener('pageshow', e => { if (e.persisted) follow() })
}
