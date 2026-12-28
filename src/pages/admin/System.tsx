import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { fullTitle, TITLE_SELECT, type Titled } from '../../lib/exams'
import { supabase } from '../../lib/supabase'
import { withRetry } from '../../lib/retry'
import { toast } from '../../lib/toast'
import { useAuth } from '../../lib/auth'
import { gradeSubmission } from '../../lib/aiGrade'
import { DB_VERSION } from '../../lib/dbVersion'
import { TwoFactorSettings } from '../../components/TwoFactor'
import { EmptyState, LoadError, SkeletonList } from '../../components/ListStates'

interface Flag { key: string; enabled: boolean; label: string; description: string; updated_at: string }
interface Problem {
  id: number; message: string; stack: string | null; page: string | null; release: string | null
  browser: string | null; hits: number; first_seen: string; last_seen: string
}

const MIGRATION = 'Run supabase/migration_indexes_flags_errors_2fa.sql once in the Supabase SQL Editor.'
const notThere = (e: { code?: string }) => e.code === 'PGRST205' || e.code === '42P01'
const explain = (e: Error & { code?: string }) => (notThere(e) ? `the database is not updated yet. ${MIGRATION}` : e.message)

export default function System() {
  return (
    <div className="space-y-6">
      <DatabaseVersion />
      <TwoFactorSettings />
      <Flags />
      <FailedGrading />
      <Problems />
    </div>
  )
}

/** Only shown when the site was deployed before its database was updated. */
function DatabaseVersion() {
  const [behind, setBehind] = useState<string | null>(null)
  useEffect(() => {
    void supabase.from('schema_migrations').select('version').order('version', { ascending: false }).limit(1).then(({ data, error }) => {
      if (error && !notThere(error)) return // no answer is not an old version
      const has = (data as { version: number }[] | null)?.[0]?.version ?? 0
      if (has < DB_VERSION) setBehind(has ? `It has migration ${has}; this version of the site needs ${DB_VERSION}.` : `This version of the site needs migration ${DB_VERSION}.`)
    })
  }, [])
  if (!behind) return null
  return (
    <div className="card !border-warn/50 text-sm space-y-1" role="alert">
      <div className="font-semibold text-warn">The database needs an update</div>
      <div>{behind} Run the newer supabase/migration_*.sql files in the Supabase SQL Editor, in order (README, "Deploy").</div>
    </div>
  )
}

interface Job {
  submission_id: string; attempts: number; error: string; started_at: string
  submission: { student: { email: string; full_name: string | null } | null; assignment: { project: Titled | null } | null } | null
}

// AI gradings that failed, or were cut off when the server stopped. They wait
// here until they succeed, someone grades by hand, or they are removed.
function FailedGrading() {
  const { profile } = useAuth()
  const [jobs, setJobs] = useState<Job[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const stop = useRef(false)
  useEffect(() => { stop.current = false; return () => { stop.current = true } }, [])

  async function load() {
    setError(null)
    try {
      // A grading takes up to two minutes: younger entries may still be running.
      const before = new Date(Date.now() - 3 * 60_000).toISOString()
      setJobs(await withRetry(() => supabase.from('grading_jobs')
        .select('submission_id, attempts, error, started_at, submission:submissions(student:profiles(email, full_name), assignment:assignments(project:projects(' + TITLE_SELECT + ')))')
        .lt('started_at', before).order('started_at').limit(200)) as unknown as Job[])
    } catch (e) { setError(notThere(e as { code?: string }) ? 'the database is not updated yet. Run supabase/migration_3_limits_grading_queue_versions.sql once in the Supabase SQL Editor.' : (e as Error).message) }
  }
  useEffect(() => { void load() }, [])

  async function retry(list: Job[]) {
    let done = 0
    for (const j of list) {
      if (stop.current) return
      setBusy(j.submission_id)
      try {
        await gradeSubmission({ submissionId: j.submission_id, gradedBy: profile?.id ?? null })
        done++
        setJobs(js => js!.filter(x => x.submission_id !== j.submission_id))
      } catch (e) {
        const message = (e as Error).message
        setJobs(js => js!.map(x => (x.submission_id === j.submission_id ? { ...x, attempts: x.attempts + 1, error: message } : x)))
        // Asked to slow down: the rest would only fail too.
        if ((e as { status?: number }).status === 429) { toast.error(`Paused: ${message}`); break }
      }
    }
    setBusy(null)
    if (done) toast.success(`Graded ${done} of ${list.length}.`)
    else toast.error('Still failing. The reason is shown next to each one.')
  }
  async function remove(j: Job) {
    const { error: failed } = await supabase.from('grading_jobs').delete().eq('submission_id', j.submission_id)
    if (failed) toast.error(`Could not remove it: ${failed.message}`)
    else setJobs(js => js!.filter(x => x.submission_id !== j.submission_id))
  }

  return (
    <section className="card space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-semibold">Failed grading{jobs?.length ? ` (${jobs.length})` : ''}</h2>
        {!!jobs?.length && <button className="btn text-xs" disabled={!!busy} onClick={() => void retry(jobs)}>{busy ? 'Grading…' : 'Try all again'}</button>}
      </div>
      {error ? <LoadError what="the failed gradings" message={error} onRetry={() => void load()} /> : !jobs ? <SkeletonList rows={1} />
        : jobs.length === 0 ? <div className="text-sm text-vs-mute">Nothing is waiting. An AI grading that fails is kept here to try again.</div>
        : jobs.map(j => (
          <div key={j.submission_id} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-vs-border pt-3">
            <div className="flex-1 min-w-[14rem]">
              <Link to={`/admin/submissions/${j.submission_id}`} className="text-sm font-medium hover:underline">
                {j.submission?.student?.full_name || j.submission?.student?.email || 'Student'} · {fullTitle(j.submission?.assignment?.project) || 'Project'}
              </Link>
              <div className="text-xs text-bad break-words">{j.error}</div>
              <div className="text-xs text-vs-mute">{j.attempts} {j.attempts === 1 ? 'try' : 'tries'} · last {new Date(j.started_at).toLocaleString()}</div>
            </div>
            <button className="btn-ghost text-xs" disabled={!!busy} onClick={() => void retry([j])}>{busy === j.submission_id ? 'Grading…' : 'Try again'}</button>
            <button className="btn-ghost text-xs" disabled={!!busy} onClick={() => void remove(j)}>Remove</button>
          </div>
        ))}
    </section>
  )
}

// Switches for features that can misbehave during an exam. The server checks
// them, so turning one off works at once for everybody.
function Flags() {
  const [flags, setFlags] = useState<Flag[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  async function load() {
    setError(null)
    try { setFlags((await withRetry(() => supabase.from('feature_flags').select('*').order('label'))) as Flag[]) }
    catch (e) { setError(explain(e as Error)) }
  }
  useEffect(() => { void load() }, [])

  async function flip(f: Flag) {
    const show = (enabled: boolean) => setFlags(fs => fs!.map(x => (x.key === f.key ? { ...x, enabled } : x)))
    show(!f.enabled)
    const { data, error: failed } = await supabase.from('feature_flags').update({ enabled: !f.enabled }).eq('key', f.key).select('key')
    if (failed || !data?.length) { show(f.enabled); toast.error(`${f.label} was not changed: ${failed?.message ?? 'not allowed'}`); return }
    toast.success(`${f.label} is ${f.enabled ? 'off' : 'on'} for everyone.`, { action: { label: 'Undo', run: () => void flip({ ...f, enabled: !f.enabled }) } })
  }

  return (
    <section className="card space-y-3">
      <h2 className="font-semibold">Feature switches</h2>
      {error ? <LoadError what="the switches" message={error} onRetry={() => void load()} /> : !flags ? <SkeletonList rows={2} /> : flags.map(f => (
        <div key={f.key} className="flex items-center justify-between gap-4 border-t border-vs-border pt-3">
          <div>
            <div className="text-sm font-medium" id={`flag-${f.key}`}>{f.label}</div>
            <div className="text-xs text-vs-mute">{f.description}</div>
          </div>
          <button type="button" role="switch" aria-checked={f.enabled} aria-labelledby={`flag-${f.key}`} onClick={() => void flip(f)}
            className={`shrink-0 w-12 h-6 rounded-full p-0.5 transition-colors ${f.enabled ? 'bg-mirai-teal' : 'bg-vs-border'}`}>
            <span className={`block w-5 h-5 rounded-full bg-white transition-transform ${f.enabled ? 'translate-x-6' : ''}`} />
          </button>
        </div>
      ))}
    </section>
  )
}

function Problems() {
  const [rows, setRows] = useState<Problem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  async function load() {
    setError(null)
    try {
      setRows((await withRetry(() => supabase.from('client_errors').select('*')
        .is('resolved_at', null).order('last_seen', { ascending: false }).limit(50))) as Problem[])
    } catch (e) { setError(explain(e as Error)) }
  }
  useEffect(() => { void load() }, [])

  async function resolve(p: Problem) {
    setRows(rs => rs!.filter(r => r.id !== p.id))
    const back = () => setRows(rs => [p, ...rs!.filter(r => r.id !== p.id)])
    const { error: failed } = await supabase.from('client_errors').update({ resolved_at: new Date().toISOString() }).eq('id', p.id)
    if (failed) { back(); toast.error(`Could not mark it as fixed: ${failed.message}`); return }
    toast.success('Marked as fixed. It comes back here if it happens again.', { action: { label: 'Undo', run: () => {
      back()
      void supabase.from('client_errors').update({ resolved_at: null }).eq('id', p.id)
        .then(({ error: e }) => { if (e) toast.error(`Could not undo: ${e.message}`) })
    } } })
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-semibold">Errors in people's browsers</h2>
        <button className="btn-ghost text-xs" onClick={() => void load()}>Refresh</button>
      </div>
      {error ? <LoadError what="the errors" message={error} onRetry={() => void load()} /> : !rows ? <SkeletonList rows={3} /> : rows.length === 0 ? (
        <EmptyState title="No open errors"><p>When something breaks in a student's or teacher's browser, it appears here. Names and emails are never recorded.</p></EmptyState>
      ) : rows.map(p => (
        <div key={p.id} className="card space-y-2">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-medium break-words">{p.message}</div>
              <div className="text-xs text-vs-mute">
                {p.hits} time{p.hits === 1 ? '' : 's'} · page {p.page || '?'} · last {new Date(p.last_seen).toLocaleString()} · first {new Date(p.first_seen).toLocaleString()}
              </div>
            </div>
            <button className="btn-ghost shrink-0" onClick={() => void resolve(p)}>Fixed</button>
          </div>
          <details className="text-xs text-vs-mute">
            <summary className="cursor-pointer">Technical details</summary>
            <pre className="mt-2 bg-vs-bg border border-vs-border rounded p-2 overflow-auto max-h-60 whitespace-pre-wrap break-words">{p.stack || '(no stack)'}{'\n\n'}Version: {p.release || '?'}{'\n'}Browser: {p.browser || '?'}</pre>
          </details>
        </div>
      ))}
    </section>
  )
}
