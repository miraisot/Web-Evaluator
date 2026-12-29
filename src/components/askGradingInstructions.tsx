import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import Dialog from './Dialog'

const PRESETS: { key: string; label: string; text: string }[] = [
  {
    key: 'easy',
    label: 'Easy',
    text: 'Grade easily. Give credit for the right idea even when the code would not run. Ignore typos and small syntax mistakes. Give generous partial marks for every requirement that is attempted correctly.',
  },
  {
    key: 'moderate',
    label: 'Moderate',
    text: 'Grade at a moderate level: not too easy and not too tough. Give partial marks for each requirement that is met. Small slips such as typos or a missing bracket do not cost marks on their own. Full marks only when every requirement is met.',
  },
  {
    key: 'strict',
    label: 'Strict',
    text: 'Grade strictly. The code must be correct and work as the question describes. Take marks off for missing requirements and for mistakes that would stop the code from running. Give partial marks only for clearly correct parts.',
  },
]

export interface GradingQuestion {
  /** e.g. "Regrade 42 submissions?" */
  title?: string
  /** What the admin should know before starting, one line each. */
  notes?: string[]
  start?: string
}

function Question({ onDone, title = 'How should Gemini grade?', notes = [], start = 'Start grading' }: GradingQuestion & { onDone: (v: string | null) => void }) {
  const [preset, setPreset] = useState('moderate')
  const [text, setText] = useState(PRESETS[1].text)

  function pick(key: string) {
    setPreset(key)
    const p = PRESETS.find(x => x.key === key)
    if (p) setText(p.text)
  }

  return (
    <Dialog label={title} onClose={() => onDone(null)} className="z-[80] bg-vs-shade/70 grid place-items-center p-6">
      <div className="card w-full max-w-lg space-y-3">
        <h3 className="font-semibold">{title}</h3>
        {notes.length > 0 && <ul className="list-disc pl-5 space-y-1 text-sm">{notes.map(n => <li key={n}>{n}</li>)}</ul>}
        <p className="text-xs text-vs-mute">
          Pick a level or write your own instructions. Gemini follows them while grading, and gives partial marks where they apply.
        </p>
        <div className="flex gap-1 text-xs">
          {PRESETS.map(p => (
            <button
              key={p.key}
              type="button"
              onClick={() => pick(p.key)}
              className={`px-2 py-1 rounded border ${preset === p.key ? 'bg-vs-fill text-white border-vs-accent' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}
            >
              {p.label}
            </button>
          ))}
        </div>
        <textarea
          className="input"
          rows={6}
          maxLength={1000}
          value={text}
          onChange={e => { setText(e.target.value); setPreset('custom') }}
          placeholder="e.g. Grade moderately. Give partial marks for each requirement. Ignore small typos."
        />
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={() => onDone(null)}>Cancel</button>
          <button type="button" className="btn" onClick={() => onDone(text.trim())}>{start}</button>
        </div>
      </div>
    </Dialog>
  )
}

/**
 * Asks the faculty member how Gemini should grade. Resolves to the
 * instructions (possibly empty, meaning "use the default moderate standard")
 * or null when they cancel.
 */
export function askGradingInstructions(question: GradingQuestion = {}): Promise<string | null> {
  return new Promise(resolve => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const finish = (v: string | null) => {
      root.unmount()
      host.remove()
      resolve(v)
    }
    root.render(<Question {...question} onDone={finish} />)
  })
}
