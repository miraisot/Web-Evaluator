import { useSyncExternalStore } from 'react'

// Full screen for exams. Older Safari only knows the webkit names. Phones that
// can't show a page full screen (iPhone) report that they can't.

type Doc = Document & { webkitFullscreenElement?: Element | null; webkitFullscreenEnabled?: boolean; webkitExitFullscreen?: () => void }
type El = HTMLElement & { webkitRequestFullscreen?: () => void }
type Nav = Navigator & { keyboard?: { lock?: (keys: string[]) => Promise<void>; unlock?: () => void } }
const doc = () => document as Doc

export const canFullScreen = () => Boolean(doc().fullscreenEnabled ?? doc().webkitFullscreenEnabled)
export const isFullScreen = () => Boolean(doc().fullscreenElement ?? doc().webkitFullscreenElement)

/** Only works right after a click or key press. False = the browser said no. */
export async function enterFullScreen(): Promise<boolean> {
  if (isFullScreen()) return true
  const root = document.documentElement as El
  try {
    if (root.requestFullscreen) {
      // Some built-in browsers never answer; the student must still be told.
      const answer = root.requestFullscreen({ navigationUI: 'hide' }).then(() => true)
      if (!await Promise.race([answer, new Promise<boolean>(r => setTimeout(() => r(isFullScreen()), 3000))])) return false
    } else root.webkitRequestFullscreen?.()
  } catch { return false }
  // Chrome and Edge: Esc then closes a window or a menu of the page, and only
  // holding it down leaves full screen. Elsewhere Esc leaves at once.
  try { await (navigator as Nav).keyboard?.lock?.(['Escape']) } catch { /* not supported */ }
  return true
}

export function leaveFullScreen(): void {
  try { (navigator as Nav).keyboard?.unlock?.() } catch { /* not supported */ }
  if (!isFullScreen()) return
  try {
    if (doc().exitFullscreen) void doc().exitFullscreen().catch(() => {})
    else doc().webkitExitFullscreen?.()
  } catch { /* already left */ }
}

function subscribe(changed: () => void) {
  document.addEventListener('fullscreenchange', changed)
  document.addEventListener('webkitfullscreenchange', changed)
  return () => {
    document.removeEventListener('fullscreenchange', changed)
    document.removeEventListener('webkitfullscreenchange', changed)
  }
}
export const useFullScreen = () => useSyncExternalStore(subscribe, isFullScreen)
