import { dismissToast, useToasts, type Toast } from '../lib/toast'

const LOOK: Record<Toast['kind'], [string, string]> = {
  success: ['✓', 'border-ok/50 text-ok'],
  error: ['!', 'border-bad text-bad'],
  info: ['i', 'border-vs-accent text-vs-accent'],
}

export default function Toaster() {
  const toasts = useToasts()
  return (
    <div className="fixed z-[80] bottom-4 inset-x-4 sm:left-auto sm:w-96 flex flex-col gap-2 pointer-events-none">
      {toasts.map(t => (
        <div key={t.id} role={t.kind === 'error' ? 'alert' : 'status'}
          className={`fade-in pointer-events-auto flex items-start gap-3 rounded border-l-4 bg-vs-panel shadow-2xl px-3 py-2.5 text-sm ${LOOK[t.kind][1]}`}>
          <span aria-hidden className="font-bold">{LOOK[t.kind][0]}</span>
          <span className="flex-1 min-w-0 text-vs-text whitespace-pre-line break-words">{t.text}</span>
          {t.action && (
            <button type="button" className="shrink-0 font-semibold text-vs-accent hover:underline"
              onClick={() => { dismissToast(t.id); t.action!.run() }}>{t.action.label}</button>
          )}
          <button type="button" className="shrink-0 px-1 text-vs-mute hover:text-vs-text" aria-label="Close message" onClick={() => dismissToast(t.id)}>✕</button>
        </div>
      ))}
    </div>
  )
}
