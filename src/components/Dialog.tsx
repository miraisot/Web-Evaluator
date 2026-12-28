import { ReactNode, useEffect, useRef } from 'react'

// The dark layer over the page with a message or a window in it. The keyboard
// stays inside it (nothing behind it can be reached), Escape closes it when it
// may be closed, and the focus goes back to where it was.

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]'
const open: HTMLElement[] = [] // the last one is on top

export default function Dialog({ label, onClose, className = 'z-50 bg-black/80 grid place-items-center p-6', children }: {
  label: string
  /** Leave it out for a message that must not be dismissed. */
  onClose?: () => void
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    const el = ref.current!
    const before = document.activeElement as HTMLElement | null
    const onTop = () => open[open.length - 1] === el
    open.push(el)
    if (!el.contains(before)) el.focus({ preventScroll: true })

    const onKey = (e: KeyboardEvent) => {
      if (!onTop()) return
      if (e.key === 'Escape' && close.current) {
        e.preventDefault()
        e.stopPropagation()
        close.current()
      } else if (e.key === 'Tab') {
        const all = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(x => x.getClientRects().length)
        const at = all.indexOf(document.activeElement as HTMLElement)
        if (all.length && at !== -1 && at !== (e.shiftKey ? 0 : all.length - 1)) return
        e.preventDefault()
        ;(all[e.shiftKey ? all.length - 1 : 0] ?? el).focus()
      }
    }
    const onFocus = (e: FocusEvent) => {
      if (onTop() && !el.contains(e.target as Node)) el.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('focusin', onFocus)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('focusin', onFocus)
      open.splice(open.indexOf(el), 1)
      if (before?.isConnected) before.focus({ preventScroll: true })
    }
  }, [])

  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}
      className={`fixed inset-0 outline-none ${className}`}
      onClick={e => { if (e.target === e.currentTarget) onClose?.() }}>
      {children}
    </div>
  )
}
