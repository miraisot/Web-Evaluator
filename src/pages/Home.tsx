import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { fetchAll } from '../lib/fetchAll'
import { useAuth } from '../lib/auth'
import BrandLogo from '../components/BrandLogo'
import AttendanceBadge from '../components/AttendanceBadge'
import { myAttendance } from '../lib/examGate'
import type { Assignment, MyAttendance, Project } from '../lib/types'

// project is null until the assignment opens: the database hides it so the
// problem can't be read early.
type Row = Assignment & { project: Pick<Project, 'title' | 'description' | 'project_type'> | null }

type Filter = 'all' | 'new' | 'submitted'

export default function Home() {
  const { profile, signOut } = useAuth()
  const [rows, setRows] = useState<Row[]>([])
  const [submittedAt, setSubmittedAt] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<Filter>('new')
  const [attendance, setAttendance] = useState<Map<string, MyAttendance>>(new Map())

  useEffect(() => {
    if (!profile) return
    let cancelled = false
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

      const s = await fetchAll((from, to) => supabase
        .from('submissions')
        .select('id, assignment_id, submitted_at')
        .eq('student_id', profile.id)
        .order('id', { ascending: true })
        .range(from, to)).catch(() => [])

      // Windows that have not closed yet (open now or upcoming).
      const open = await fetchAll((from, to) => {
        const base = supabase.from('assignments').select(select).gte('ends_at', nowIso)
        const scoped = isAdmin ? base.or(`is_public.eq.true,assignee_email.ilike."${mine}"`) : base
        return scoped
          .order('starts_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
      }).catch(() => [])

      // Closed windows stay visible only if this person submitted them.
      const haveIds = new Set((open as unknown as Row[]).map(r => r.id))
      const missing = (s as { assignment_id: string }[])
        .map(r => r.assignment_id)
        .filter((id, i, all) => !haveIds.has(id) && all.indexOf(id) === i)
      const closed: Row[] = []
      for (let i = 0; i < missing.length; i += 100) {
        const { data } = await supabase.from('assignments').select(select).in('id', missing.slice(i, i + 100))
        closed.push(...((data as unknown as Row[]) || []))
      }
      if (cancelled) return

      const a = [...(open as unknown as Row[]), ...closed].sort((x, y) =>
        x.starts_at < y.starts_at ? -1 : x.starts_at > y.starts_at ? 1 : x.id < y.id ? -1 : 1)
      setRows(a)
      // Attendance for exams that take it during the exam (empty before the migration).
      setAttendance(await myAttendance())
      const map: Record<string, string> = {}
      for (const row of (s as { assignment_id: string; submitted_at: string }[] | null) || []) {
        map[row.assignment_id] = row.submitted_at
      }
      setSubmittedAt(map)
      setLoading(false)
    })()
    return () => { cancelled = true }
  }, [profile?.id])

  const now = Date.now()

  // Hide assignments whose window closed, unless the student already submitted —
  // keep those visible so they can still see what they turned in.
  const visibleRows = rows.filter(r => {
    const end = new Date(r.ends_at).getTime()
    if (now <= end) return true
    return Boolean(submittedAt[r.id])
  })

  // "New" = still open and not yet submitted. Everything else that's in the
  // visible set is either submitted or upcoming; the Submitted tab is the
  // obvious counterpart, All shows both plus upcoming.
  const counts = useMemo(() => {
    let nNew = 0, nSub = 0
    for (const r of visibleRows) {
      if (submittedAt[r.id]) nSub++
      else {
        const start = new Date(r.starts_at).getTime()
        const end = new Date(r.ends_at).getTime()
        if (now >= start && now <= end) nNew++
      }
    }
    return { all: visibleRows.length, new: nNew, submitted: nSub }
  }, [visibleRows, submittedAt, now])

  const filteredRows = visibleRows.filter(r => {
    if (filter === 'all') return true
    const submitted = Boolean(submittedAt[r.id])
    if (filter === 'submitted') return submitted
    const start = new Date(r.starts_at).getTime()
    const end = new Date(r.ends_at).getTime()
    return !submitted && now >= start && now <= end
  })

  return (
    <div className="min-h-screen">
      <header className="brand-header px-4 py-3 flex items-center justify-between">
        <BrandLogo />
        <div className="flex items-center gap-3 text-sm">
          <span className="hidden md:inline text-vs-mute">{profile?.email}</span>
          {profile?.role === 'admin' && <Link className="btn-ghost" to="/admin">Admin</Link>}
          <button className="btn-ghost" onClick={signOut}>Sign out</button>
        </div>
      </header>

      <main className="max-w-3xl mx-auto p-6">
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
        {loading ? <div className="text-vs-mute">Loading…</div> :
          filteredRows.length === 0 ? (
            <div className="text-vs-mute">
              {filter === 'new' ? 'No new assignments right now.'
                : filter === 'submitted' ? 'Nothing submitted yet.'
                : 'Nothing assigned yet.'}
            </div>
          ) :
          <ul className="space-y-3">
            {filteredRows.map(r => {
              const start = new Date(r.starts_at).getTime()
              const end = new Date(r.ends_at).getTime()
              const open = now >= start && now <= end
              const upcoming = now < start
              const submitted = submittedAt[r.id]
              return (
                <li key={r.id} className="card">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="font-medium flex items-center gap-2">
                        {r.project?.title ?? <span className="text-vs-mute">
                          {upcoming ? 'Exam — details shown when it opens' : 'Exam — open it to see the problem'}
                        </span>}
                        {r.seb_config_id && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wide bg-amber-900/40 text-amber-200"
                            title="Open this exam with the .seb file from your invigilator">Safe Exam Browser</span>
                        )}
                        {r.project?.project_type === 'quiz' && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wide bg-violet-900/40 text-violet-200">Quiz</span>
                        )}
                      </div>
                      <div className="text-xs text-vs-mute mt-1">
                        {new Date(r.starts_at).toLocaleString()} → {new Date(r.ends_at).toLocaleString()}
                      </div>
                      {submitted && (
                        <div className="text-xs text-emerald-400 mt-1">
                          ✓ Submitted on {new Date(submitted).toLocaleString()}
                        </div>
                      )}
                      {attendance.has(r.id) && !upcoming && (
                        <div className="mt-1"><AttendanceBadge status={attendance.get(r.id)!} /></div>
                      )}
                    </div>
                    <div className="shrink-0">
                      {submitted && r.results_released === true
                        ? <Link className="btn" to={`/results/${r.id}`}>View result</Link>
                        : submitted
                        ? <span className="inline-block px-3 py-1.5 rounded border border-emerald-700 bg-emerald-900/30 text-emerald-300 text-sm">Submitted</span>
                        : open
                          ? <Link className="btn" to={`/solve/${r.id}`}>Open</Link>
                          : upcoming
                            ? <span className="text-xs text-vs-mute">Not yet open</span>
                            : <span className="text-xs text-red-400">Closed</span>}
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
