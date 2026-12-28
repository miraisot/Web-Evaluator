import { gradingMinutes, closeGrading, stopGrading, undoRegrade, useGradingRun } from '../lib/gradingRun'

/** Progress of a grading run, on every admin page. */
export default function GradingBar() {
  const g = useGradingRun()
  if (!g.running && !g.total) return null
  const seen = g.done + g.failed + g.kept
  const word = g.regrade ? 'Regrad' : 'Grad'
  return (
    <div className="card !py-3 mb-4 space-y-2 text-sm" role="status">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className={g.running ? 'font-medium' : g.failed || g.note ? 'text-warn' : 'text-ok'}>
          {g.running ? `${word}ing ${seen}/${g.total}` : `${word}ed ${g.done}/${g.total}`}
        </span>
        {g.failed > 0 && <span className="text-bad">{g.failed} failed</span>}
        {g.kept > 0 && <span className="text-vs-mute">{g.kept} graded by hand meanwhile, kept</span>}
        {g.running && <span className="text-xs text-vs-mute">about {gradingMinutes(g.total - seen)} min left</span>}
        {g.current && <span className="text-xs text-vs-mute min-w-0 truncate max-w-full sm:max-w-md">{g.current}</span>}
        <span className="flex flex-wrap gap-2 sm:ml-auto">
          {g.running && (
            <button className="btn-ghost text-warn" disabled={g.stopping} onClick={stopGrading} title="Finishes the current submission, then stops">
              {g.stopping ? 'Stopping after this one…' : 'Stop grading'}
            </button>
          )}
          {!g.running && g.undoable > 0 && (
            <button className="btn-ghost" disabled={g.undoing} onClick={() => { if (confirm(`Put the old grades of ${g.undoable} submission(s) back? The new ones are replaced.`)) void undoRegrade() }}>
              {g.undoing ? 'Putting back…' : 'Put the old grades back'}
            </button>
          )}
          {!g.running && <button className="btn-ghost" disabled={g.undoing} onClick={closeGrading}>Close</button>}
        </span>
      </div>
      <div className="h-1.5 rounded bg-vs-border overflow-hidden" aria-hidden>
        <div className="h-full bg-vs-accent transition-[width]" style={{ width: `${g.total ? (seen / g.total) * 100 : 0}%` }} />
      </div>
      {g.running && <div className="text-xs text-vs-mute">You can use the other admin pages meanwhile. Keep this browser tab open until it is done.</div>}
      {!g.running && g.note && <div className="text-xs text-bad">{g.note}</div>}
      {!g.running && g.undoable > 0 && <div className="text-xs text-vs-mute">The old grades are kept until you press Close, reload this page or start another run.</div>}
    </div>
  )
}
