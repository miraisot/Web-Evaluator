import { useSyncExternalStore } from 'react'

// Short messages in the corner of the screen. Unlike alert() they don't stop
// the page, so an exam timer, autosave or upload keeps running behind them.

export interface Toast {
  id: number
  kind: 'success' | 'error' | 'info'
  text: string
  action?: { label: string; run: () => void }
}
interface Options { action?: Toast['action']; ms?: number }

let toasts: Toast[] = []
let nextId = 1
const listeners = new Set<() => void>()
const publish = (next: Toast[]) => { toasts = next; listeners.forEach(l => l()) }

export function dismissToast(id: number): void {
  publish(toasts.filter(t => t.id !== id))
}

function show(kind: Toast['kind'], text: string, { action, ms }: Options = {}): void {
  const id = nextId++
  // The same message twice in a row replaces itself; at most four on screen.
  publish([...toasts.filter(t => t.text !== text), { id, kind, text, action }].slice(-4))
  // An error stays until it is closed: it usually says what to do next.
  const stay = ms ?? (kind === 'error' ? 0 : action ? 8000 : 5000)
  if (stay) setTimeout(() => dismissToast(id), stay)
}

export const toast = {
  success: (text: string, o?: Options) => show('success', text, o),
  error: (text: string, o?: Options) => show('error', text, o),
  info: (text: string, o?: Options) => show('info', text, o),
}

export function useToasts(): Toast[] {
  return useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l) }, () => toasts)
}
