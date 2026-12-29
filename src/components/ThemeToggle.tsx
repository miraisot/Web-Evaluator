import { useLayoutEffect, useSyncExternalStore } from 'react'
import { getTheme, setTheme, useTheme } from '../lib/theme'

// The light / dark switch. A page with a bar at the top has it there, next to
// Sign out; every other page (login, camera check, messages) gets it in the
// corner from App, so there is always exactly one.

let inBars = 0
const listeners = new Set<() => void>()
const count = (by: number) => { inBars += by; listeners.forEach(l => l()) }

const Sun = () => (
  <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
    <circle cx="12" cy="12" r="4.2" fill="currentColor" />
    <path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.5 1.5M17.2 17.2l1.5 1.5M5.3 18.7l1.5-1.5M17.2 6.8l1.5-1.5" />
  </svg>
)
const Moon = () => (
  <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="currentColor" aria-hidden="true"><path d="M20.5 14.6A8.6 8.6 0 0 1 9.4 3.5a.7.7 0 0 0-.95-.85 9.9 9.9 0 1 0 12.9 12.9.7.7 0 0 0-.85-.95z" /></svg>
)

function Switch() {
  const light = useTheme() === 'light'
  const tip = light ? 'Switch to dark mode' : 'Switch to light mode'
  return (
    <button type="button" role="switch" aria-checked={light} aria-label="Light mode" title={tip}
      onClick={() => setTheme(getTheme() === 'light' ? 'dark' : 'light')}
      className="relative shrink-0 inline-flex h-7 w-14 items-center justify-between rounded-full border border-vs-line bg-vs-panel px-[7.5px] text-vs-mute transition-colors hover:border-vs-accent hover:text-vs-text">
      <span className={`absolute left-0.5 top-0.5 h-[22px] w-[25px] rounded-full bg-gradient-to-r from-mirai-blue to-mirai-teal shadow transition-transform duration-200 ${light ? '' : 'translate-x-[25px]'}`} />
      <span className={`relative ${light ? 'text-white' : ''}`}><Sun /></span>
      <span className={`relative ${light ? '' : 'text-white'}`}><Moon /></span>
    </button>
  )
}

export default function ThemeToggle() {
  useLayoutEffect(() => { count(1); return () => count(-1) }, [])
  return <Switch />
}

/** For pages without a bar. */
export function CornerThemeToggle() {
  const n = useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l) } }, () => inBars)
  return n > 0 ? null : <div className="absolute right-3 top-3 z-30"><Switch /></div>
}
