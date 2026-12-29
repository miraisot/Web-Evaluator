import { FormEvent, ReactNode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import Dialog from './Dialog'

// Questions inside the page. The browser's own confirm() and prompt() close
// full screen, and an exam outside full screen is locked.

function show<T>(draw: (done: (v: T) => void) => ReactNode): Promise<T> {
  return new Promise(resolve => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    root.render(draw(v => { root.unmount(); host.remove(); resolve(v) }))
  })
}

const LAYER = 'z-[80] bg-vs-shade/70 backdrop-blur-sm grid place-items-center p-6'

export function askConfirm({ title, text, ok, danger }: { title: string; text?: ReactNode; ok: string; danger?: boolean }): Promise<boolean> {
  return show<boolean>(done => (
    <Dialog label={title} onClose={() => done(false)} className={LAYER}>
      <div className="card fade-in w-full max-w-md space-y-4 !rounded-xl shadow-2xl">
        <h2 className="text-base font-semibold">{title}</h2>
        {text && <div className="text-sm text-vs-mute">{text}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={() => done(false)}>Cancel</button>
          <button type="button" className={danger ? 'btn-ghost text-bad !border-bad/60' : 'btn'} onClick={() => done(true)}>{ok}</button>
        </div>
      </div>
    </Dialog>
  ))
}

function TextQuestion({ title, hint, initial, ok, check, done }: TextQuestionProps & { done: (v: string | null) => void }) {
  const [value, setValue] = useState(initial ?? '')
  const [error, setError] = useState<string | null>(null)
  function submit(e: FormEvent) {
    e.preventDefault()
    const text = value.trim()
    const wrong = text ? check?.(text) ?? null : 'Type a name first.'
    if (wrong) setError(wrong); else done(text)
  }
  return (
    <Dialog label={title} onClose={() => done(null)} className={LAYER}>
      <form onSubmit={submit} className="card fade-in w-full max-w-md space-y-3 !rounded-xl shadow-2xl">
        <h2 className="text-base font-semibold">{title}</h2>
        {hint && <p className="text-sm text-vs-mute">{hint}</p>}
        <input autoFocus className="input font-mono !py-2" aria-label={title} aria-invalid={!!error} value={value} spellCheck={false}
          autoCapitalize="off" autoComplete="off" onChange={e => { setValue(e.target.value); setError(null) }} />
        {error && <p className="text-sm text-bad" role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={() => done(null)}>Cancel</button>
          <button className="btn">{ok}</button>
        </div>
      </form>
    </Dialog>
  )
}

interface TextQuestionProps {
  title: string
  hint?: string
  initial?: string
  ok: string
  /** What is wrong with it, or null. The question stays open until it is right. */
  check?: (text: string) => string | null
}
/** null = cancelled */
export function askText(q: TextQuestionProps): Promise<string | null> {
  return show<string | null>(done => <TextQuestion {...q} done={done} />)
}
