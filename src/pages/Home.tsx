import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { fetchAll } from '../lib/fetchAll'
import SkipLink from '../components/SkipLink'
import { withRetry } from '../lib/retry'
import { usePageState } from '../lib/pageState'
import { useAuth } from '../lib/auth'
import BrandLogo from '../components/BrandLogo'
import { EmptyState, LoadError, SkeletonList } from '../components/ListStates'
import AttendanceBadge from '../components/AttendanceBadge'
import { myAttendance } from '../lib/examGate'
import { setLabel, sittings, type MyQuestion } from '../lib/exams'
import type { Assignment, MyAttendance, Project } from '../lib/types'
import ThemeToggle from '../components/ThemeToggle'

// project is null until the assignment opens: the database hides it so the
// problem can't be read early.
type Row = Assignment & { project: Pick<Project, 'title' | 'description' | 'project_type'> | null }

type Filter = 'all' | 'new' | 'submitted'

export default function Home() {
  const { profile, signOut } = useAuth()
  const [rows, setRows] = usePageState<Row[]>('home.rows', [])
  const [submittedAt, setSubmittedAt] = usePageState<Record<string, string>>('home.submitted', {})
  const [loading, setLoading] = useState(rows.length === 0)
  // A failed load says so: "No new assignments" would send a student away from
  // an exam that is running.
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [filter, setFilter] = usePageState<Filter>('home.filter', 'new')
  const [mine, setMine] = usePageState<MyQuestion[]>('home.exams', [])
  const [attendance, setAttendance] = usePageState<Map<string, MyAttendance>>('home.attendance', new Map())

  useEffect(() => {
    if (!profile) return
    let cancelled = false
    setLoading(rows.length === 0)
    setLoadError(null)
    ;(async () => {
      // This page only needs the signed-in person's own rows. Students already
      // get only those (row-level security), but an admin can read EVERY
      // assignment and submission, so without these filters an admin opening
      // this page downloaded thousands of rows (many slow 1000-row pages) while
      // an exam was running. Same rules as the database policy: the assignment
      // is public or addressed to this email.
      const isAdmin = profile.role === 'admin'
      const mine = profile.email.replace(/["\\]/g, '').replace(/[%_]/g, m => `\\${m}`)
      const nowIso = new Date().toISOString()
      const select = '*, project:projects(title, description, project_type)'

      const mySubmissions = fetchAll((from, to) => supabase
        .from('submissions')
        .select('id, assignment_id, submitted_at')
        .eq('student_id', profile.id)
        .order('id', { ascending: true })
        .range(from, to))

      // Windows that have not closed yet (open now or upcoming).
      const stillOpen = fetchAll((from, to) => {
        const base = supabase.from('assignments').select(select).gte('ends_at', nowIso)
        const scoped = isAdmin ? base.or(`is_public.eq.true,assignee_email.ilike."${mine}"`) : base
        return scoped
          .order('starts_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
      })

      // Asked for together, not one after the other. Attendance is for exams
      // that take it during the exam (empty before that migration).
      // The third says which assignments are the questions of one exam.
      const [s, open, exams, att] = await Promise.all([mySubmissions, stillOpen, withRetry(() => supabase.rpc('my_exam_questions')), myAttendance()])

      // Closed windows stay visible only if this person submitted them.
      const haveIds = new Set((open as unknown as Row[]).map(r => r.id))
      const missing = (s as { assignment_id: string }[])
        .map(r => r.assignment_id)
        .filter((id, i, all) => !haveIds.has(id) && all.indexOf(id) === i)
      const closed: Row[] = []
      for (let i = 0; i < missing.length; i += 100) {
        const data = await withRetry(() => supabase.from('assignments').select(select).in('id', missing.slice(i, i + 100)))
        closed.push(...((data as unknown as Row[]) || []))
      }
      if (cancelled) return

      // Newest first, and what is open now above everything else.
      const at = Date.now()
      const isOpen = (r: Row) => new Date(r.starts_at).getTime() <= at && at <= new Date(r.ends_at).getTime()
      const a = [...(open as unknown as Row[]), ...closed].sort((x, y) => Number(isOpen(y)) - Number(isOpen(x))
        || new Date(y.starts_at).getTime() - new Date(x.starts_at).getTime() || (x.id < y.id ? -1 : 1))
      setRows(a)
      setMine((exams as MyQuestion[] | null) ?? [])
      setAttendance(att)
      const map: Record<string, string> = {}
      for (const row of (s as { assignment_id: string; submitted_at: string }[] | null) || []) {
        map[row.assignment_id] = row.submitted_at
      }
      setSubmittedAt(map)
      setLoading(false)
    })().catch(e => {
      if (cancelled) return
      setLoadError((e as Error).message)
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [profile?.id, reloadKey])

  const now = Date.now()

  // Hide assignments whose window closed, unless the student already submitted —
  // keep those visible so they can still see what they turned in.
  // An exam with several questions is one entry.
  const visible = sittings(rows, mine).filter(s => now <= new Date(s.rows[0].ends_at).getTime() || s.rows.some(r => submittedAt[r.id]))
  /** When the last question was handed in; null while one is missing and there is still time. */
  const handedIn = (s: typeof visible[number]): string | null => {
    const at = s.rows.map(r => submittedAt[r.id]).filter(Boolean).sort()
    return at.length === s.rows.length || (at.length && now > new Date(s.rows[0].ends_at).getTime()) ? at[at.length - 1] : null
  }

  // "New" = still open and not yet submitted. Everything else that's in the
  // visible set is either submitted or upcoming; the Submitted tab is the
  // obvious counterpart, All shows both plus upcoming.
  const counts = useMemo(() => {
    let nNew = 0, nSub = 0
    for (const s of visible) {
      const r = s.rows[0]
      if (handedIn(s)) nSub++
      else {
        const start = new Date(r.starts_at).getTime()
        const end = new Date(r.ends_at).getTime()
        if (now >= start && now <= end) nNew++
      }
    }
    return { all: visible.length, new: nNew, submitted: nSub }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, submittedAt, now])

  const shown = visible.filter(s => {
    if (filter === 'all') return true
    const r = s.rows[0]
    const submitted = Boolean(handedIn(s))
    if (filter === 'submitted') return submitted
    const start = new Date(r.starts_at).getTime()
    const end = new Date(r.ends_at).getTime()
    return !submitted && now >= start && now <= end
  })

  return (
    <div className="min-h-screen">
      <SkipLink />
      <header className="brand-header px-4 py-3 flex flex-wrap items-center justify-between gap-2">
        <BrandLogo />
        <div className="flex items-center gap-3 text-sm">
          <span className="hidden md:inline text-vs-mute">{profile?.email}</span>
          {profile?.role === 'admin' && <Link className="btn-ghost" to="/admin">Admin</Link>}
          <ThemeToggle />
          <button className="btn-ghost" onClick={signOut}>Sign out</button>
        </div>
      </header>

      <main id="main" tabIndex={-1} className="max-w-3xl mx-auto p-4 sm:p-6">
        <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
          <h2 className="text-lg">Your assignments</h2>
          <div className="inline-flex rounded border border-vs-border overflow-hidden text-xs">
            {([
              ['all', `All (${counts.all})`],
              ['new', `New (${counts.new})`],
              ['submitted', `Submitted (${counts.submitted})`],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                onClick={() => setFilter(k)}
                className={`px-3 py-1.5 transition-colors ${filter === k ? 'bg-vs-panel text-vs-text' : 'text-vs-mute hover:text-vs-text'}`}
              >{label}</button>
            ))}
          </div>
        </div>
        {loading ? <SkeletonList /> :
          loadError ? <LoadError what="your assignments" message={loadError} onRetry={() => setReloadKey(k => k + 1)} /> :
          shown.length === 0 ? (
            filter === 'submitted' ? (
              <EmptyState title="Nothing submitted yet">
                <p>Work you submit is listed here, with your marks once they are released.</p>
                {counts.new > 0 && <button className="btn" onClick={() => setFilter('new')}>See new assignments</button>}
              </EmptyState>
            ) : (
              <EmptyState title={filter === 'new' ? 'No new assignments right now' : 'Nothing assigned yet'}>
                <p>Assignments are sent to <b className="text-vs-text break-all">{profile?.email}</b>. If your teacher gave you one, check that this is the email they used.</p>
                <div className="flex justify-center gap-2">
                  <button className="btn-ghost" onClick={() => setReloadKey(k => k + 1)}>Check again</button>
                  {filter === 'new' && counts.all > 0 && <button className="btn-ghost" onClick={() => setFilter('all')}>Show all ({counts.all})</button>}
                </div>
              </EmptyState>
            )
          ) :
          <ul className="space-y-3 fade-in">
            {shown.map(s => {
              // The questions of an exam share their times and rules.
              const r = s.rows.find(x => !submittedAt[x.id]) ?? s.rows[0]
              const start = new Date(r.starts_at).getTime()
              const end = new Date(r.ends_at).getTime()
              const open = now >= start && now <= end
              const upcoming = now < start
              const submitted = handedIn(s)
              return (
                <li key={s.key} className="card">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="font-medium flex flex-wrap items-center gap-2">
                        {(s.exam ? setLabel(s.exam.title, s.exam.set) : r.project?.title) ?? <span className="text-vs-mute">
                          {upcoming ? 'Exam — details shown when it opens' : 'Exam — open it to see the problem'}
                        </span>}
                        {r.seb_config_id && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wide bg-warn/15 text-warn"
                            title="Open this exam with the .seb file from your invigilator">Safe Exam Browser</span>
                        )}
                        {s.rows.length > 1 && <span className="text-xs font-normal text-vs-mute">{s.rows.length} questions</span>}
                        {s.rows.length === 1 && r.project?.project_type === 'quiz' && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wide bg-quiz/15 text-quiz">Quiz</span>
                        )}
                      </div>
                      <div className="text-xs text-vs-mute mt-1">
                        {new Date(r.starts_at).toLocaleString()} → {new Date(r.ends_at).toLocaleString()}
                      </div>
                      {submitted && (
                        <div className="text-xs text-ok mt-1">
                          ✓ Submitted on {new Date(submitted).toLocaleString()}
                        </div>
                      )}
                      {attendance.has(r.id) && !upcoming && (
                        <div className="mt-1"><AttendanceBadge status={attendance.get(r.id)!} /></div>
                      )}
                    </div>
                    <div className="shrink-0">
                      {submitted && s.rows.some(x => x.results_released === true)
                        ? <Link className="btn" to={`/results/${r.id}`}>View result</Link>
                        : submitted
                        ? <span className="inline-block px-3 py-1.5 rounded border border-ok/50 bg-ok/10 text-ok text-sm">Submitted</span>
                        : open
                          ? <Link className="btn" to={`/solve/${r.id}`}>Open</Link>
                          : upcoming
                            ? <span className="text-xs text-vs-mute">Not yet open</span>
                            : <span className="text-xs text-bad">Closed</span>}
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        }
      </main>
    </div>
  )
}
