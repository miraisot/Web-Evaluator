import { useState } from 'react'
import Dialog from '../Dialog'
import { canFullScreen, enterFullScreen } from '../../lib/fullScreen'

/**
 * Covers the exam while it is not in full screen. Nothing behind it can be
 * read, clicked or typed in; the clock goes on, and saved work stays saved.
 */
export default function FullScreenLock({ started, popup, remaining }: {
  /** They were in full screen before (otherwise this is the way in). */
  started: boolean
  /** Their own page opened a browser pop-up, which closes full screen. */
  popup: boolean
  remaining: string
}) {
  const [refused, setRefused] = useState(false)
  const possible = canFullScreen()
  const go = async () => { setRefused(!(await enterFullScreen())) }
  const title = !possible ? 'This exam needs a computer'
    : !started ? 'Start in full screen'
    : popup ? 'Your page opened a pop-up'
    : 'Exam locked: you left full screen'
  return (
    <Dialog label={title} className="z-[90] bg-vs-bg grid place-items-center p-6 overflow-auto">
      <div className="fade-in w-full max-w-lg rounded-2xl border border-vs-border bg-vs-sidebar shadow-2xl overflow-hidden">
        <div className={`h-1 ${started && !popup && possible ? 'bg-bad' : 'bg-gradient-to-r from-mirai-blue to-mirai-teal'}`} />
        <div className="p-8 text-center space-y-5">
          <svg viewBox="0 0 48 48" className={`mx-auto h-14 w-14 ${started && !popup && possible ? 'text-bad' : 'text-vs-accent'}`} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {started && !popup && possible
              ? <><rect x="10" y="21" width="28" height="20" rx="4" /><path d="M16 21v-6a8 8 0 0 1 16 0v6M24 29v5" /></>
              : <path d="M8 17V8h9M31 8h9v9M40 31v9h-9M17 40H8v-9" />}
          </svg>
          <h1 className="text-xl font-semibold">{title}</h1>
          <p className="text-sm text-vs-mute leading-relaxed">
            {!possible ? 'This browser cannot show the exam in full screen. Open it on a computer in Chrome, Edge, Firefox or Safari, or raise your hand.'
              : !started ? 'The exam only works in full screen. If you leave it, the exam locks until you come back, and the clock keeps running.'
              : popup ? 'Browser pop-ups like prompt() close full screen. This is not counted against you. Go back to full screen to continue.'
              : 'You can\'t read or change anything until you go back. The clock is still running, and this is recorded for your invigilator. Your work is safe.'}
          </p>
          <div>
            <div className="text-[11px] uppercase tracking-widest text-vs-mute">Time left</div>
            <div className="font-mono text-3xl tabular-nums text-vs-text">{remaining}</div>
          </div>
          {possible && (
            <button className="btn !px-6 !py-2.5 !text-base !rounded-lg" onClick={() => void go()}>
              {started ? 'Return to full screen' : 'Enter full screen'}
            </button>
          )}
          {refused && <p className="text-sm text-warn" role="alert">This browser did not open full screen. Press the button again. If it still does not work, open the exam in Chrome or Edge, or raise your hand.</p>}
        </div>
      </div>
    </Dialog>
  )
}
