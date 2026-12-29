import { ReactNode, useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { toast } from '../../lib/toast'
import { supabase } from '../../lib/supabase'
import { fetchAll } from '../../lib/fetchAll'
import { withRetry } from '../../lib/retry'
import { deleteWithUndo, notDeleted } from '../../lib/undo'
import { confirmRemoval, countWork } from '../../lib/removeWork'
import { attendancePatch, explainAssignError } from '../../lib/attendanceMode'
import { dayLabel, groupTests, peopleOf, testId, testTitle, type AssignmentRow as Row, type TestGroup, type TestStatus } from '../../lib/testGroups'
import type { Exam, Place } from '../../lib/exams'
import { prettyLocal, timeSpan, toLocalInput } from '../../lib/when'
import AssignForm, { type AssignStart } from '../../components/AssignForm'
import Dialog from '../../components/Dialog'
import Field from '../../components/Field'
import VirtualList from '../../components/VirtualList'
import { usePageState } from '../../lib/pageState'
import { useDebounced } from '../../lib/useDebounced'
import { EmptyState, LoadError, SkeletonList } from '../../components/ListStates'
import type { AttendanceMode, Project, SebConfig } from '../../lib/types'
import { attendanceModeOf, projectTypeLabel, projectTypePill } from '../../lib/types'

const ATTENDANCE_LABEL: Record<AttendanceMode, string> = {
  off: 'off',
  before: 'before the exam (invigilator allows entry)',
  during: 'during the exam (only Present students are counted)',
}
const STATUS: Record<TestStatus, { label: string; cls: string }> = {
  live: { label: 'Open now', cls: 'bg-ok/15 text-ok border-ok/50' },
  upcoming: { label: 'Upcoming', cls: 'bg-info/15 text-info border-info/50' },
  finished: { label: 'Finished', cls: 'border-vs-border text-vs-mute' },
}
const FIRST = 30 // tests drawn before "Show older tests"

const Tag = ({ cls, title, children }: { cls: string; title?: string; children: ReactNode }) => (
  <span className={`px-1.5 py-0.5 rounded text-[11px] whitespace-nowrap ${cls}`} title={title}>{children}</span>
)
const students = (n: number) => `${n} student${n === 1 ? '' : 's'}`

/** Handed in and graded, per assignment. */
type Work = Map<string, { submitted: number; graded: number }>
async function loadWork(): Promise<Work> {
  type S = { id: string; assignment_id: string; evaluation: { pending_manual: number | null } | { pending_manual: number | null }[] | null }
  const rows = await fetchAll((from, to) => supabase.from('submissions')
    .select('id, assignment_id, evaluation:evaluations(pending_manual)').order('id', { ascending: true }).range(from, to)) as unknown as S[]
  const out: Work = new Map()
  for (const s of rows) {
    const w = out.get(s.assignment_id) ?? { submitted: 0, graded: 0 }
    const e = Array.isArray(s.evaluation) ? s.evaluation[0] : s.evaluation
    w.submitted++
    if (e && !e.pending_manual) w.graded++
    out.set(s.assignment_id, w)
  }
  return out
}

export default function Assignments() {
  const [projects, setProjects] = usePageState<(Pick<Project, 'id' | 'title' | 'project_type' | 'category'> & Place)[]>('asg.projects', [])
  const [exams, setExams] = usePageState<Exam[]>('asg.exams', [])
  const [rows, setRows] = usePageState<Row[]>('asg.rows', [])
  const [sebConfigs, setSebConfigs] = usePageState<SebConfig[]>('asg.seb', [])
  const [work, setWork] = usePageState<Work | null>('asg.work', null)
  const [loading, setLoading] = useState(rows.length === 0)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [status, setStatus] = usePageState<'all' | TestStatus>('asg.status', 'all')
  const [filterProject, setFilterProject] = usePageState('asg.project', '')
  const [query, setQuery] = usePageState('asg.query', '')
  const [open, setOpen] = usePageState<Set<string>>('asg.open', new Set())
  const [limit, setLimit] = usePageState('asg.limit', FIRST)

  // The assign form: closed, or open with what is known already.
  const [params, setParams] = useSearchParams()
  const [assigning, setAssigning] = useState<AssignStart | null>(() => (params.has('assign') ? { projectId: params.get('assign')! } : null))
  useEffect(() => { if (params.has('assign')) setParams({}, { replace: true }) }, [params, setParams])

  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<Row[] | null>(null)
  const [busy, setBusy] = useState(false)

  // What is open changes while the page is on screen.
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t) }, [])

  async function load() {
    try {
      const [p, x, a, sc] = await Promise.all([
        withRetry(() => supabase.from('projects').select('id, title, project_type, category, exam_id, exam_set, question_no').order('created_at', { ascending: false })),
        withRetry(() => supabase.from('exams').select('id, title, created_at').order('created_at', { ascending: false })),
        // Paged: there are more than 1000 assignments, the API's per-request cap.
        fetchAll((from, to) => supabase.from('assignments')
          .select('*, project:projects(title, project_type, category)')
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)),
        withRetry(() => supabase.from('seb_configs').select('*').order('created_at', { ascending: false })),
      ])
      setSebConfigs((sc as SebConfig[]) || [])
      setProjects((p as Project[]) || [])
      setExams((x as Exam[]) || [])
      // Its place in an exam comes from the two short lists, not from every row.
      const placeOf = new Map(((p as Project[]) || []).map(q => [q.id, q]))
      const examOf = new Map(((x as Exam[]) || []).map(e => [e.id, e]))
      setRows(notDeleted(((a as unknown as Row[]) || []).map(r => {
        const q = placeOf.get(r.project_id), exam = q?.exam_id ? examOf.get(q.exam_id) : undefined
        return exam ? { ...r, project: { ...r.project, exam_id: q!.exam_id, exam_set: q!.exam_set, question_no: q!.question_no, exam } } : r
      })))
      setNow(Date.now())
      setLoadError(null)
    } catch (e) { setLoadError((e as Error).message) } // the rows on screen stay
    finally { setLoading(false) }
    // Extra information: the page works without it.
    loadWork().then(setWork, e => console.warn('[assignments] submission counts unavailable:', e))
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load() }, [])
  // True once migration_attendance_during.sql has added the column.
  const hasDuringColumn = rows.some(r => 'attendance_during' in r)

  const q = useDebounced(query).trim().toLowerCase()
  const matching = useMemo(() => groupTests(rows.filter(r =>
    (!filterProject || testId(r) === filterProject) &&
    (!q || testTitle(r).toLowerCase().includes(q) || (r.assignee_email || '').toLowerCase().includes(q))), now), [rows, filterProject, q, now])
  const counts = useMemo(() => {
    const c = { all: matching.length, live: 0, upcoming: 0, finished: 0 }
    for (const g of matching) c[g.status]++
    return c
  }, [matching])
  const tests = useMemo(() => (status === 'all' ? matching : matching.filter(g => g.status === status)), [matching, status])
  const days = useMemo(() => {
    const m = new Map<string, TestGroup[]>()
    for (const g of tests.slice(0, limit)) m.set(g.day, [...(m.get(g.day) ?? []), g])
    return [...m]
  }, [tests, limit])
  const picked = useMemo(() => rows.filter(r => selected.has(r.id)), [rows, selected])

  function select(list: Row[], on: boolean) {
    setSelected(sel => {
      const next = new Set(sel)
      for (const r of list) if (on) next.add(r.id); else next.delete(r.id)
      return next
    })
  }
  const toggleOpen = (key: string) => setOpen(o => { const n = new Set(o); if (!n.delete(key)) n.add(key); return n })

  function openForm(start: AssignStart) {
    setAssigning(start)
    window.scrollTo(0, 0)
  }
  function addStudents(g: TestGroup) {
    const like = g.slots[0].rows[0]
    openForm({ projectId: g.id, startsAt: g.slots[0].startsAt, endsAt: g.slots[0].endsAt, sebConfigId: like.seb_config_id ?? '', attendance: attendanceModeOf(like), addingTo: g.title })
  }

  async function remove(list: Row[], what: string) {
    const ids = list.map(r => r.id)
    if (!ids.length) return
    setBusy(true)
    let found: Awaited<ReturnType<typeof countWork>>
    try { found = await countWork(ids) }
    catch (e) { toast.error(`Nothing was removed: could not check whether students have work in it (${(e as Error).message}). Try again.`); return }
    finally { setBusy(false) }
    const live = list.some(r => new Date(r.starts_at).getTime() <= Date.now() && Date.now() <= new Date(r.ends_at).getTime())
    if (!confirmRemoval(what, found, live)) { toast.info('Nothing was removed.'); return }
    const gone = new Set(ids)
    deleteWithUndo({
      id: ids, text: `Removed: ${what}`,
      hide: () => { setRows(rs => rs.filter(r => !gone.has(r.id))); select(list, false) },
      restore: () => setRows(rs => [...rs, ...list.filter(r => !rs.some(x => x.id === r.id))]),
      run: async () => {
        for (let i = 0; i < ids.length; i += 100) {
          const { error } = await supabase.from('assignments').delete().in('id', ids.slice(i, i + 100))
          if (error) { setTimeout(() => void load()); return error.message } // show what is really left
        }
        return null
      },
    })
  }

  // Moves the assignments' times in place: the same rows stay, so students'
  // drafts and submissions are untouched.
  async function change(list: Row[], patch: Record<string, string | boolean | null>) {
    // What the changed columns held before, for Undo.
    const before = new Map<string, string[]>()
    for (const r of list) {
      const old = JSON.stringify(Object.fromEntries(Object.keys(patch).map(k => [k, r[k as keyof Row] ?? null])))
      before.set(old, [...(before.get(old) ?? []), r.id])
    }
    const ids = list.map(r => r.id)
    setBusy(true)
    for (let i = 0; i < ids.length; i += 100) {
      const { error } = await supabase.from('assignments').update(patch).in('id', ids.slice(i, i + 100))
      if (error) { setBusy(false); void load(); toast.error(`Stopped after ${i} of ${ids.length}: ${explainAssignError(error.message)}`); return }
    }
    setBusy(false)
    toast.success(`Updated for ${ids.length === 1 && list[0].is_public ? 'everyone' : students(peopleOf(list).length)}.`, { ms: 20_000, action: { label: 'Undo', run: async () => {
      for (const [old, group] of before) {
        for (let i = 0; i < group.length; i += 100) {
          const { error } = await supabase.from('assignments').update(JSON.parse(old)).in('id', group.slice(i, i + 100))
          if (error) { void load(); return toast.error(`Not everything was put back: ${explainAssignError(error.message)}`) }
        }
      }
      toast.success('The old times and settings are back.')
      void load()
    } } })
    setEditing(null)
    setSelected(new Set())
    void load()
  }

  // Release / hide marks. Writes only the results_released flag: times, exam
  // settings, drafts, submissions and grades are untouched.
  async function setResultsReleased(list: Row[], on: boolean) {
    const ids = list.map(r => r.id)
    if (!ids.length) return
    if (!confirm(on
      ? `Show the marks to students for ${peopleOf(list).length} assignment(s)? They will see their marks and feedback (never the answer key). Check AI-graded marks first.`
      : `Hide the marks for ${peopleOf(list).length} assignment(s)? Students will no longer see them.`)) return
    setBusy(true)
    for (let i = 0; i < ids.length; i += 100) {
      const { error } = await supabase.from('assignments').update({ results_released: on }).in('id', ids.slice(i, i + 100))
      if (error) {
        setBusy(false)
        void load()
        toast.error(/results_released/.test(error.message)
          ? 'The database does not have the results setting yet. Run supabase/migration_results_release.sql once (it only adds one column), then try again.'
          : `Stopped after ${i} of ${ids.length}: ${error.message}`)
        return
      }
    }
    setBusy(false)
    toast.success(on ? 'Students can see these marks now.' : 'These marks are hidden from students.')
    setSelected(new Set())
    void load()
  }

  function card(g: TestGroup) {
    const everyone = g.rows.find(r => r.is_public)
    const named = g.people.filter(p => p.email).length
    const chosen = g.rows.filter(r => selected.has(r.id)).length
    // A search for a student shows (and changes) only the matching students of a test.
    const partly = !!q && !g.title.toLowerCase().includes(q)
    const isOpen = partly || open.has(g.key)
    const done = work && g.people.reduce((n, p) => {
      const w = p.rows.flatMap(r => work.get(r.id) ?? [])
      if (!w.length) return n
      // An exam counts once: handed in with any question, graded with all of them.
      return p.set ? { submitted: n.submitted + 1, graded: n.graded + Number(w.every(x => x.graded)) }
        : { submitted: n.submitted + w[0].submitted, graded: n.graded + w[0].graded }
    }, { submitted: 0, graded: 0 })
    const seb = g.rows.filter(r => r.seb_config_id)
    const attendance = [...new Set(g.rows.map(attendanceModeOf))].filter(m => m !== 'off')
    const released = g.rows.filter(r => r.results_released).length
    const some = (n: number) => (n < g.rows.length ? ` (${n} of ${g.rows.length})` : '')
    return (
      <article key={g.key} className={`card space-y-3 ${chosen ? '!border-vs-accent' : ''}`} aria-label={g.title}>
        <div className="flex items-start gap-3">
          <input type="checkbox" className="mt-1 shrink-0 w-4 h-4" checked={chosen === g.rows.length}
            ref={el => { if (el) el.indeterminate = chosen > 0 && chosen < g.rows.length }}
            onChange={e => select(g.rows, e.target.checked)} aria-label={`Select all of ${g.title}`} />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-medium break-words min-w-0">{g.title}</h3>
              <Tag cls={`border ${STATUS[g.status].cls}`}>{STATUS[g.status].label}</Tag>
              {g.sets.length > 0 ? <Tag cls="bg-ok/15 text-ok">Exam</Tag> : <Tag cls={projectTypePill(g.project.project_type)}>{projectTypeLabel(g.project.project_type)}</Tag>}
              {seb.length > 0 && <Tag cls="bg-warn/15 text-warn" title={[...new Set(seb.map(r => sebConfigs.find(c => c.id === r.seb_config_id)?.name))].join(', ')}>Safe Exam Browser{some(seb.length)}</Tag>}
              {attendance.map(m => <Tag key={m} cls="bg-info/15 text-info" title={`Attendance ${ATTENDANCE_LABEL[m]}`}>{m === 'before' ? 'Entry by invigilator' : 'Attendance'}</Tag>)}
              {released > 0 && <Tag cls="bg-ok/15 text-ok" title="Students can see their marks">Marks visible{some(released)}</Tag>}
            </div>
            <div className="text-sm text-vs-mute">
              {timeSpan(g.slots[0].startsAt, g.slots[0].endsAt)}
              {g.slots.length > 1 && <span className="text-warn"> · {g.slots.length} different times</span>}
            </div>
            <div className="text-sm">
              {[everyone && 'Everyone', named > 0 && students(named)].filter(Boolean).join(' + ')}
              {partly && <span className="text-warn"> matching your search</span>}
              {g.sets.length > 0 && <span className="text-vs-mute"> · {g.sets.map(s => `Set ${s}: ${g.people.filter(p => p.set === s).length}`).join(' · ')}</span>}
              {done && g.status !== 'upcoming' && <span className="text-vs-mute"> · {done.submitted} handed in · {done.graded} graded</span>}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="btn-ghost" onClick={() => setEditing(g.rows)}>Edit times &amp; rules</button>
          <button className="btn-ghost" onClick={() => addStudents(g)}>Add students</button>
          {!partly && <button className="btn-ghost" aria-expanded={isOpen} onClick={() => toggleOpen(g.key)}>{isOpen ? 'Hide list' : 'Student list'}</button>}
          <Link className="btn-ghost" to={`/admin/submissions?project=${g.id}`}>Work &amp; grades</Link>
          {(g.status === 'finished' || released > 0) && (released < g.rows.length
            ? <button className="btn-ghost" disabled={busy} onClick={() => void setResultsReleased(g.rows, true)}>Show marks to students</button>
            : <button className="btn-ghost" disabled={busy} onClick={() => void setResultsReleased(g.rows, false)}>Hide marks</button>)}
          <button className="btn-ghost text-bad sm:ml-auto" disabled={busy}
            onClick={() => void remove(g.rows, `"${g.title}" for ${everyone ? 'everyone' : students(named)}`)}>{partly ? 'Remove' : 'Remove test'}</button>
        </div>
        {isOpen && (
          <div className="border-t border-vs-border pt-3 space-y-2">
            {g.slots.length > 1 && (
              <div className="flex flex-wrap gap-2">
                {g.slots.map(s => (
                  <button key={s.startsAt + s.endsAt} className="btn-ghost text-xs" onClick={() => select(s.rows, true)}>Select {timeSpan(s.startsAt, s.endsAt)}: {peopleOf(s.rows).length}</button>
                ))}
              </div>
            )}
            <VirtualList items={g.people} keyOf={p => p.key} estimate={42} render={p => {
              const w = p.rows.flatMap(r => work?.get(r.id) ?? [])
              return (
                <div className="flex items-center gap-3 rounded bg-vs-bg px-3 py-1.5 text-sm">
                  <input type="checkbox" className="shrink-0" checked={p.rows.every(r => selected.has(r.id))} onChange={e => select(p.rows, e.target.checked)}
                    aria-label={`Select ${p.email || 'everyone'} · ${g.title}`} />
                  {p.set && <b className="shrink-0 text-xs">Set {p.set}</b>}
                  <span className="min-w-0 flex-1 break-all">{p.email ?? 'Everyone'}
                    {g.slots.length > 1 && <span className="block text-xs text-vs-mute">{timeSpan(p.rows[0].starts_at, p.rows[0].ends_at)}</span>}
                  </span>
                  {p.email && w.length > 0 && <span className="text-xs text-ok whitespace-nowrap">{w.every(x => x.graded) ? 'Graded' : 'Handed in'}</span>}
                  <button className="text-xs text-bad hover:underline shrink-0" disabled={busy}
                    onClick={() => void remove(p.rows, `"${g.title}${p.set ? ` · Set ${p.set}` : ''}" for ${p.email ?? 'everyone'}`)}>Remove</button>
                </div>
              )
            }} />
          </div>
        )}
      </article>
    )
  }

  const filtered = !!q || !!filterProject || status !== 'all'
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold">Assigned tests</h2>
        {!assigning && <button className="btn ml-auto" onClick={() => openForm({})}>+ Assign a test</button>}
      </div>

      {assigning && (
        <AssignForm key={JSON.stringify(assigning)} projects={projects} exams={exams} rows={rows} sebConfigs={sebConfigs} hasDuringColumn={hasDuringColumn}
          start={assigning} onCancel={() => setAssigning(null)}
          onDone={() => { setAssigning(null); setStatus('all'); setQuery(''); setFilterProject(''); void load() }} />
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Show">
          {([['all', 'All'], ['live', 'Open now'], ['upcoming', 'Upcoming'], ['finished', 'Finished']] as const).map(([k, label]) => (
            <button key={k} aria-pressed={status === k} onClick={() => { setStatus(k); setLimit(FIRST) }}
              className={`px-3 py-1.5 rounded border text-sm ${status === k ? 'bg-vs-fill text-white border-vs-accent' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}>
              {label} <span className="opacity-70">{counts[k]}</span>
            </button>
          ))}
        </div>
        <input className="input sm:max-w-[230px] sm:ml-auto !py-1.5" type="search" aria-label="Search assignments" placeholder="Search test or student email…"
          value={query} onChange={e => setQuery(e.target.value)} />
        <select className="input sm:max-w-[230px] !py-1.5" aria-label="Filter by project" value={filterProject} onChange={e => setFilterProject(e.target.value)}>
          <option value="">All tests</option>
          {exams.map(x => <option key={x.id} value={x.id}>{x.title}</option>)}
          {projects.filter(p => !p.exam_id).map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
        </select>
      </div>

      {loadError && <LoadError what="assignments" message={loadError} onRetry={() => { setLoading(rows.length === 0); void load() }} />}
      {loading ? <SkeletonList rows={5} /> : tests.length === 0 && !loadError && (rows.length > 0 && filtered ? (
        <EmptyState title="No tests match">
          <button className="btn-ghost" onClick={() => { setQuery(''); setFilterProject(''); setStatus('all') }}>Show all tests</button>
        </EmptyState>
      ) : (
        <EmptyState title="No tests assigned yet">
          <p>Press <b>Assign a test</b>, then pick a project, the students and the times.</p>
        </EmptyState>
      ))}

      {filtered && tests.length > 0 && (
        <button className="text-sm text-vs-accent hover:underline" onClick={() => select(tests.flatMap(g => g.rows), true)}>
          Select all shown ({tests.reduce((n, g) => n + g.people.length, 0)})
        </button>
      )}
      <div className="space-y-6 fade-in">
        {days.map(([day, list]) => (
          <section key={day} className="space-y-3">
            <h3 className="text-sm font-semibold text-vs-mute border-b border-vs-border pb-1">{dayLabel(day, now)}</h3>
            {list.map(card)}
          </section>
        ))}
        {tests.length > limit && (
          <button className="btn-ghost w-full" onClick={() => setLimit(n => n + FIRST)}>Show older tests ({tests.length - limit} more)</button>
        )}
      </div>

      {picked.length > 0 && (
        <div className="sticky bottom-3 z-20 card !bg-vs-panel !border-vs-accent shadow-2xl flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium mr-auto">{peopleOf(picked).length} selected</span>
          <button className="btn" disabled={busy} onClick={() => setEditing(picked)}>Edit times &amp; rules</button>
          <button className="btn-ghost" disabled={busy} onClick={() => void setResultsReleased(picked, true)}>Show marks</button>
          <button className="btn-ghost" disabled={busy} onClick={() => void setResultsReleased(picked, false)}>Hide marks</button>
          <button className="btn-ghost text-bad" disabled={busy} onClick={() => void remove(picked, `${peopleOf(picked).length} selected assignment(s)`)}>Remove</button>
          <button className="btn-ghost" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      )}

      {editing && <EditDialog rows={editing} sebConfigs={sebConfigs} hasDuringColumn={hasDuringColumn} busy={busy} onClose={() => setEditing(null)} onSave={p => void change(editing, p)} />}
    </div>
  )
}

/** New times and exam rules for one test, or for everything selected. */
function EditDialog({ rows, sebConfigs, hasDuringColumn, busy, onClose, onSave }: {
  rows: Row[]; sebConfigs: SebConfig[]; hasDuringColumn: boolean; busy: boolean
  onClose: () => void
  onSave: (patch: Record<string, string | boolean | null>) => void
}) {
  // Filled in when all have the same times; otherwise each keeps its own unless new ones are set.
  const same = rows.every(r => r.starts_at === rows[0].starts_at && r.ends_at === rows[0].ends_at)
  const [starts, setStarts] = useState(same ? toLocalInput(rows[0].starts_at) : '')
  const [ends, setEnds] = useState(same ? toLocalInput(rows[0].ends_at) : '')
  const [seb, setSeb] = useState('keep')
  const [attendance, setAttendance] = useState<'keep' | AttendanceMode>('keep')
  const [error, setError] = useState<string>()
  const live = rows.some(r => new Date(r.starts_at).getTime() <= Date.now() && Date.now() <= new Date(r.ends_at).getTime())
  const titles = [...new Set(rows.map(testTitle))]
  // Minutes only: an untouched field must not cut the seconds off a saved time.
  const moved = !same || starts !== toLocalInput(rows[0].starts_at) || ends !== toLocalInput(rows[0].ends_at)

  function save() {
    const patch: Record<string, string | boolean | null> = {}
    if (moved && (starts || ends)) {
      if (!starts || !ends) return setError('Set both the start and the end.')
      if (new Date(ends) <= new Date(starts)) return setError('It must close after it opens.')
      patch.starts_at = new Date(starts).toISOString()
      patch.ends_at = new Date(ends).toISOString()
    } else if (same && (!starts || !ends)) return setError('Set both the start and the end.')
    if (seb !== 'keep') patch.seb_config_id = seb === 'none' ? null : seb
    if (attendance !== 'keep') Object.assign(patch, attendancePatch(attendance, hasDuringColumn))
    if (!Object.keys(patch).length) return setError('Nothing is changed yet.')
    setError(undefined)
    if (live && !confirm('This test is open right now, and students may be writing it. Change it anyway?')) return
    onSave(patch)
  }

  return (
    <Dialog label="Edit times and rules" onClose={onClose} className="z-50 bg-vs-shade/70 grid place-items-center p-4 overflow-y-auto">
      <div className="card w-full max-w-lg space-y-4">
        <div>
          <h3 className="font-semibold">Edit times and rules</h3>
          <p className="text-sm text-vs-mute">{titles.slice(0, 3).join(', ')}{titles.length > 3 ? ` and ${titles.length - 3} more` : ''} · {peopleOf(rows).length === 1 ? rows[0].assignee_email ?? 'everyone' : students(peopleOf(rows).length)}</p>
        </div>
        {!same && <p className="text-xs text-warn">These have different times now. Leave the times empty to keep each one's own.</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Opens at" hint={prettyLocal(starts)}><input type="datetime-local" className="input" value={starts} onChange={e => setStarts(e.target.value)} /></Field>
          <Field label="Closes at" hint={prettyLocal(ends)}><input type="datetime-local" className="input" value={ends} onChange={e => setEnds(e.target.value)} /></Field>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-vs-mute">Extra time:</span>
          {[5, 10, 15, 30].map(m => (
            <button key={m} type="button" className="btn-ghost !px-2 !py-1 text-xs" disabled={!ends}
              onClick={() => setEnds(toLocalInput(new Date(new Date(ends).getTime() + m * 60_000).toISOString()))}>+{m} min</button>
          ))}
        </div>
        <Field label="Safe Exam Browser">
          <select className="input" value={seb} onChange={e => setSeb(e.target.value)}>
            <option value="keep">Keep as is</option>
            <option value="none">Not required</option>
            {sebConfigs.map(c => <option key={c.id} value={c.id}>Required: {c.name}</option>)}
          </select>
        </Field>
        <Field label="Attendance">
          <select className="input" value={attendance} onChange={e => setAttendance(e.target.value as 'keep' | AttendanceMode)}>
            <option value="keep">Keep as is</option>
            <option value="off">Off</option>
            <option value="before">Before exam: invigilator allows entry</option>
            <option value="during">During exam: only Present students are counted</option>
          </select>
        </Field>
        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="text-xs text-vs-mute mr-auto">Students' work is kept.</span>
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save changes'}</button>
        </div>
      </div>
    </Dialog>
  )
}
