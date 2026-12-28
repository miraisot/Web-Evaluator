import { useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router-dom'

// Back returns to the place on the page where the user left it; a new page
// starts at the top. "← Back" links do the same as the browser's Back when
// they pass state={BACK}.

export const BACK = { back: true }
const places = new Map<string, number>() // history entry or path → scroll position
const WAIT_MS = 4000 // for a list that is still loading

export default function ScrollMemory() {
  const { key, pathname, state } = useLocation()
  const how = useNavigationType()
  const shown = useRef<string | null>(null)

  useLayoutEffect(() => {
    window.history.scrollRestoration = 'manual'
    const samePage = shown.current === pathname
    shown.current = pathname
    let waiting = 0
    const save = () => {
      if (waiting) return
      places.set(key, window.scrollY)
      places.set(pathname, window.scrollY)
    }
    const stop = () => { cancelAnimationFrame(waiting); waiting = 0 }

    const isBack = (state as typeof BACK | null)?.back
    const want = (how === 'POP' ? places.get(key) : isBack ? places.get(pathname) : 0) ?? 0
    if (want > 0) {
      const until = Date.now() + WAIT_MS
      const tryIt = () => {
        const reach = document.documentElement.scrollHeight - window.innerHeight
        if (reach >= want || Date.now() > until) {
          waiting = 0
          window.scrollTo(0, Math.min(want, reach))
        } else waiting = requestAnimationFrame(tryIt)
      }
      waiting = requestAnimationFrame(tryIt)
    } else if (!samePage) window.scrollTo(0, 0)

    // The user moves first: leave the page alone.
    const byHand = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const
    byHand.forEach(e => window.addEventListener(e, stop, { passive: true }))
    window.addEventListener('scroll', save, { passive: true })
    return () => {
      stop()
      byHand.forEach(e => window.removeEventListener(e, stop))
      window.removeEventListener('scroll', save)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return null
}
