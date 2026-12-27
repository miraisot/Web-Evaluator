import { FormEvent, useEffect, useMemo, useState } from 'react'
import { toast } from '../../lib/toast'
import { supabase } from '../../lib/supabase'
import { fetchAll } from '../../lib/fetchAll'
import { withRetry } from '../../lib/retry'
import { deleteWithUndo, notDeleted } from '../../lib/undo'
import Field, { focusFirstError, isEmail } from '../../components/Field'
import VirtualList from '../../components/VirtualList'
import { usePageState } from '../../lib/pageState'
import { useDebounced } from '../../lib/useDebounced'
import { EmptyState, LoadError, SkeletonList } from '../../components/ListStates'
import type { Assignment, AttendanceMode, Project, Category, Course, Campus, SebConfig } from '../../lib/types'
import { attendanceModeOf, CATEGORIES, categoryFor, COURSES, courseFor, CAMPUSES, BATCHES } from '../../lib/types'

type Row = Assignment & { project: Pick<Project, 'title' | 'project_type' | 'category'> }

// Columns for an attendance mode. attendance_during is only written when the
// database has it (migration_attendance_during.sql) or "During" is picked, so
// assigning keeps working before that migration has run.
function attendancePatch(mode: AttendanceMode, hasDuringColumn: boolean): { require_admission: boolean; attendance_during?: boolean } {
  return {
    require_admission: mode !== 'off',
    ...(hasDuringColumn || mode === 'during' ? { attendance_during: mode === 'during' } : {}),
  }
}
const DURING_MIGRATION_MSG = 'The database does not support attendance during the exam yet. '
  + 'Run supabase/migration_attendance_during.sql once (it only adds columns and functions; no data is changed), then try again.'
const ATTENDANCE_LABEL: Record<AttendanceMode, string> = {
  off: 'off',
  before: 'before the exam (invigilator allows entry)',
  during: 'during the exam (only Present students are counted)',
}
const explain = (message: string) => (/attendance_during/.test(message) ? DURING_MIGRATION_MSG : message)

// local datetime <-> ISO
const toLocalInput = (iso: string) => {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// "2h 15m" / "1d 3h" / "45m"
const formatDuration = (a: Date, b: Date) => {
  let ms = b.getTime() - a.getTime()
  if (ms <= 0) return ''
  const d = Math.floor(ms / 86_400_000); ms -= d * 86_400_000
  const h = Math.floor(ms / 3_600_000);  ms -= h * 3_600_000
  const m = Math.floor(ms / 60_000)
  return [d && `${d}d`, h && `${h}h`, m && `${m}m`].filter(Boolean).join(' ') || '< 1m'
}

// Format a datetime-local input value in a clear 12-hour format like
// "Mon, Oct 20, 2026 · 12:15 PM"
const prettyLocal = (v: string) => {
  if (!v) return ''
  const d = new Date(v)
  if (isNaN(d.getTime())) return ''
  return d.toLocaleString(undefined, {
    weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
  })
}

export default function Assignments() {
  const [projects, setProjects] = usePageState<Project[]>('asg.projects', [])
  const [rows, setRows] = usePageState<Row[]>('asg.rows', [])
  const [projectId, setProjectId] = useState('')
  const [emails, setEmails] = useState('')
  const [isPublic, setIsPublic] = useState(false)
  // Assign by campus + batch: picks from the pre-registration roster and
  // fills the email list, so the existing per-email flow handles the rest.
  type Mode = 'emails' | 'roster' | 'public'
  const [mode, setMode] = useState<Mode>('emails')
  const [rosterCampuses, setRosterCampuses] = useState<Set<Campus>>(new Set())
  const [rosterBatches, setRosterBatches] = useState<Set<string>>(new Set())
  const [rosterPreview, setRosterPreview] = useState<{ email: string; name: string | null; campus: Campus | null; batch: string }[]>([])
  const [rosterLoading, setRosterLoading] = useState(false)
  const [starts, setStarts] = useState(toLocalInput(new Date().toISOString()))
  const [ends, setEnds] = useState(toLocalInput(new Date(Date.now()+2*3600_000).toISOString()))
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<Partial<Record<'project' | 'emails' | 'roster' | 'starts' | 'ends', string>>>({})
  const [filterProject, setFilterProject] = usePageState('asg.project', '')
  const [query, setQuery] = usePageState('asg.query', '')
  // Bulk time change: selected assignment ids and the new window for them.
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkStarts, setBulkStarts] = useState('')
  const [bulkEnds, setBulkEnds] = useState('')
  const [bulkBusy, setBulkBusy] = useState(false)
  // Safe Exam Browser: config to require on new assignments, and for bulk.
  const [sebConfigs, setSebConfigs] = useState<SebConfig[]>([])
  const [sebConfigId, setSebConfigId] = useState('')
  const [bulkSeb, setBulkSeb] = useState<string>('keep')
  // Attendance: off, entry gate (before the exam) or taken during the exam.
  const [attendanceMode, setAttendanceMode] = useState<AttendanceMode>('off')
  const [bulkAdmission, setBulkAdmission] = useState<'keep' | AttendanceMode>('keep')

  const [loading, setLoading] = useState(rows.length === 0)
  const [loadError, setLoadError] = useState<string | null>(null)

  async function load() {
    try { await loadLists(); setLoadError(null) }
    catch (e) { setLoadError((e as Error).message) } // the rows on screen stay
    finally { setLoading(false) }
  }
  async function loadLists() {
    const [p, a, sc] = await Promise.all([
      withRetry(() => supabase.from('projects').select('id, title, project_type, category').order('created_at', { ascending: false })),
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
    setRows(notDeleted((a as unknown as Row[]) || []))
  }
  useEffect(() => { load() }, [])
  // True once migration_attendance_during.sql has added the column.
  const hasDuringColumn = rows.some(r => 'attendance_during' in r)

  // Keep mode and the legacy `isPublic` state in sync so the create() logic
  // below doesn't have to care which mode fed it.
  useEffect(() => { setIsPublic(mode === 'public') }, [mode])

  // Re-query the roster whenever the filters change. One row per student
  // in the selected campus(es) × batch(es).
  useEffect(() => {
    if (mode !== 'roster') { setRosterPreview([]); return }
    if (rosterCampuses.size === 0 || rosterBatches.size === 0) { setRosterPreview([]); return }
    let cancelled = false
    setRosterLoading(true)
    ;(async () => {
      // Paged: one request returns at most 1000 students, and the rest would
      // silently not get the exam.
      const data = await fetchAll((from, to) => supabase
        .from('student_roster')
        .select('email, name, campus, batch')
        .in('campus', [...rosterCampuses])
        .in('batch', [...rosterBatches])
        .order('email', { ascending: true })
        .range(from, to))
      if (cancelled) return
      setRosterLoading(false)
      setRosterPreview((data as { email: string; name: string | null; campus: Campus | null; batch: string }[]) || [])
    })().catch(e => {
      if (cancelled) return
      setRosterLoading(false)
      setRosterPreview([]) // never assign from a half-loaded list
      toast.error(`Could not load the roster: ${(e as Error).message}`)
    })
    return () => { cancelled = true }
  }, [mode, rosterCampuses, rosterBatches])

  function toggleSet<T>(s: Set<T>, v: T): Set<T> {
    const n = new Set(s)
    if (n.has(v)) n.delete(v); else n.add(v)
    return n
  }

  async function create(e: FormEvent) {
    e.preventDefault()
    const typed = [...new Set(emails.split(/[\s,;]+/).filter(Boolean))]
    const bad = typed.filter(s => !isEmail(s))
    const found: typeof errors = {}
    if (!projectId) found.project = 'Pick the project to assign.'
    if (mode === 'emails' && !typed.length) found.emails = 'Add at least one student email.'
    else if (mode === 'emails' && bad.length) found.emails = `Not ${bad.length === 1 ? 'an email address' : 'email addresses'}: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ` and ${bad.length - 5} more` : ''}`
    if (mode === 'roster' && !rosterPreview.length) found.roster = rosterLoading ? 'Still looking up the students. Try again in a moment.' : 'Pick a campus and batch that have students.'
    if (!starts) found.starts = 'Set when it opens.'
    if (!ends) found.ends = 'Set when it closes.'
    else if (starts && new Date(ends) <= new Date(starts)) found.ends = 'It must close after it opens.'
    setErrors(found)
    if (Object.keys(found).length) { focusFirstError(e.currentTarget as HTMLElement); return }
    const startsISO = new Date(starts).toISOString()
    const endsISO = new Date(ends).toISOString()
    setBusy(true)
    // Re-saving an existing assignment only moves its times, in place. Never
    // delete and re-insert: deleting an assignment also deletes the students'
    // drafts and submissions for it.
    // Re-saving also applies the Safe Exam Browser and attendance choices.
    const times = { starts_at: startsISO, ends_at: endsISO, seb_config_id: sebConfigId || null, ...attendancePatch(attendanceMode, hasDuringColumn) }
    // Roster mode is just "fill emails from the roster, then run the
    // per-email flow" — keeps RLS and the student view unchanged.
    let effectiveEmails = emails
    if (mode === 'roster') {
      effectiveEmails = rosterPreview.map(r => r.email).join(',')
    }
    if (isPublic) {
      // At most one public row per project.
      const { data: existing, error: readErr } = await supabase.from('assignments')
        .select('id').eq('project_id', projectId).eq('is_public', true).maybeSingle()
      if (readErr) { setBusy(false); return toast.error(readErr.message) }
      const { error } = existing
        ? await supabase.from('assignments').update(times).eq('id', existing.id)
        : await supabase.from('assignments').insert({
            project_id: projectId, assignee_email: null, is_public: true, ...times,
          })
      setBusy(false)
      if (error) return toast.error(explain(error.message))
      toast.success(existing ? 'Times updated for everyone.' : 'Published to everyone.')
    } else {
      const list = [...new Set(effectiveEmails.split(/[\s,;\n]+/).map(s => s.trim().toLowerCase()).filter(Boolean))]
      let existing: { id: string; assignee_email: string | null }[]
      try {
        existing = await fetchAll((from, to) => supabase.from('assignments')
          .select('id, assignee_email').eq('project_id', projectId).eq('is_public', false)
          .order('id', { ascending: true }).range(from, to))
      } catch (e) { setBusy(false); return toast.error((e as Error).message) }
      const idByEmail = new Map(existing.map(a => [String(a.assignee_email).toLowerCase(), a.id as string]))
      const updateIds = list.filter(email => idByEmail.has(email)).map(email => idByEmail.get(email)!)
      const inserts = list.filter(email => !idByEmail.has(email)).map(email => ({
        project_id: projectId, assignee_email: email, is_public: false, ...times,
      }))
      // In parts: the ids travel in the address, which has a length limit.
      for (let i = 0; i < updateIds.length; i += 100) {
        const { error } = await supabase.from('assignments').update(times).in('id', updateIds.slice(i, i + 100))
        if (error) { setBusy(false); return toast.error(`Stopped after ${i} of ${updateIds.length}: ${explain(error.message)}`) }
      }
      if (inserts.length) {
        const { error } = await supabase.from('assignments').insert(inserts)
        if (error) { setBusy(false); return toast.error(explain(error.message)) }
      }
      setBusy(false)
      setEmails('')
      toast.success(`Times updated for ${updateIds.length}, newly assigned ${inserts.length}.`)
    }
    load()
  }

  function remove(a: Row) {
    const whose = a.is_public ? "every student's" : "this student's"
    if (!confirm(`Remove this assignment? This also permanently deletes ${whose} saved draft and submission for it.`)) return
    const at = rows.indexOf(a)
    deleteWithUndo({
      id: a.id, text: `Assignment removed: ${a.assignee_email ?? 'everyone'}`,
      hide: () => {
        setRows(rs => rs.filter(r => r.id !== a.id))
        setSelected(sel => { const next = new Set(sel); next.delete(a.id); return next })
      },
      restore: () => setRows(rs => (rs.some(r => r.id === a.id) ? rs : [...rs.slice(0, at), a, ...rs.slice(at)])),
      run: async () => (await supabase.from('assignments').delete().eq('id', a.id)).error?.message ?? null,
    })
  }

  const q = useDebounced(query).trim().toLowerCase()
  const shown = useMemo(() => rows.filter(r =>
    (!filterProject || r.project_id === filterProject) &&
    (!q || r.project.title.toLowerCase().includes(q) || (r.assignee_email || '').toLowerCase().includes(q))), [rows, filterProject, q])

  const grouped = useMemo(() => {
    const byCat = new Map<Category, Map<Course, Row[]>>()
    for (const r of shown) {
      const cat = categoryFor(r.project)
      const course = courseFor(r.project.project_type)
      let inner = byCat.get(cat)
      if (!inner) { inner = new Map(); byCat.set(cat, inner) }
      const list = inner.get(course) || []
      list.push(r)
      inner.set(course, list)
    }
    return CATEGORIES
      .filter(c => byCat.has(c))
      .map(cat => {
        const inner = byCat.get(cat)!
        const courses = COURSES.filter(c => inner.has(c)).map(course => [course, inner.get(course)!] as const)
        return [cat, courses] as const
      })
  }, [shown])

  // Distinct start→end windows, so a whole exam sitting can be picked at once.
  const windows = useMemo(() => {
    const m = new Map<string, Row[]>()
    for (const r of rows) {
      const key = `${new Date(r.starts_at).toISOString()}|${new Date(r.ends_at).toISOString()}`
      m.set(key, [...(m.get(key) || []), r])
    }
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length)
  }, [rows])

  // Fills the new-times inputs from a row the first time something is picked.
  function prefill(r: Row) {
    if (!bulkStarts) setBulkStarts(toLocalInput(r.starts_at))
    if (!bulkEnds) setBulkEnds(toLocalInput(r.ends_at))
  }
  function toggle(r: Row) {
    setSelected(sel => {
      const next = new Set(sel)
      if (next.has(r.id)) next.delete(r.id)
      else next.add(r.id)
      return next
    })
    prefill(r)
  }
  function selectAllShown() {
    setSelected(sel => new Set([...sel, ...shown.map(r => r.id)]))
    if (shown[0]) prefill(shown[0])
  }
  function selectWindow(key: string) {
    const group = windows.find(([k]) => k === key)?.[1]
    if (!group) return
    setSelected(new Set(group.map(r => r.id)))
    setBulkStarts(toLocalInput(group[0].starts_at))
    setBulkEnds(toLocalInput(group[0].ends_at))
  }
  function clearSelection() {
    setSelected(new Set()); setBulkStarts(''); setBulkEnds('')
  }

  // Moves the selected assignments' times in place: the same rows stay, so
  // students' drafts and submissions are untouched.
  async function applyBulk() {
    if (!bulkStarts || !bulkEnds) return toast.error('Set the new start and end')
    const startsISO = new Date(bulkStarts).toISOString()
    const endsISO = new Date(bulkEnds).toISOString()
    if (new Date(endsISO) <= new Date(startsISO)) return toast.error('End must be after start')
    const ids = [...selected]
    const patch: Record<string, string | boolean | null> = { starts_at: startsISO, ends_at: endsISO }
    let sebNote = ''
    if (bulkSeb !== 'keep') {
      patch.seb_config_id = bulkSeb === 'none' ? null : bulkSeb
      sebNote = bulkSeb === 'none'
        ? '\nSafe Exam Browser: not required'
        : `\nSafe Exam Browser: required (${sebConfigs.find(c => c.id === bulkSeb)?.name})`
    }
    if (bulkAdmission !== 'keep') {
      Object.assign(patch, attendancePatch(bulkAdmission, hasDuringColumn))
      sebNote += `\nAttendance: ${ATTENDANCE_LABEL[bulkAdmission]}`
    }
    if (!confirm(`Change ${ids.length} assignment(s) to ${prettyLocal(bulkStarts)} → ${prettyLocal(bulkEnds)}?${sebNote}`)) return
    // What the changed columns held before, for Undo.
    const before = new Map<string, string[]>()
    for (const r of rows) {
      if (!selected.has(r.id)) continue
      const old = JSON.stringify(Object.fromEntries(Object.keys(patch).map(k => [k, r[k as keyof Row] ?? null])))
      before.set(old, [...(before.get(old) ?? []), r.id])
    }
    setBulkBusy(true)
    for (let i = 0; i < ids.length; i += 100) {
      const { error } = await supabase.from('assignments')
        .update(patch).in('id', ids.slice(i, i + 100))
      if (error) { setBulkBusy(false); load(); return toast.error(`Stopped after ${i} of ${ids.length}: ${explain(error.message)}`) }
    }
    setBulkBusy(false)
    toast.success(`Updated ${ids.length} assignment(s).`, { ms: 20_000, action: { label: 'Undo', run: async () => {
      for (const [old, group] of before) {
        for (let i = 0; i < group.length; i += 100) {
          const { error } = await supabase.from('assignments').update(JSON.parse(old)).in('id', group.slice(i, i + 100))
          if (error) { void load(); return toast.error(`Not everything was put back: ${explain(error.message)}`) }
        }
      }
      toast.success('The old times and settings are back.')
      void load()
    } } })
    clearSelection()
    load()
  }

  // Release / hide marks for the selected assignments. Writes only the
  // results_released flag: times, exam settings, drafts, submissions and
  // grades are untouched.
  async function setResultsReleased(on: boolean) {
    const ids = [...selected]
    if (!ids.length) return
    const msg = on
      ? `Release results for ${ids.length} assignment(s)? Students will see their marks and feedback (never the answer key). Check AI-graded marks first.`
      : `Hide results for ${ids.length} assignment(s)? Students will no longer see their marks.`
    if (!confirm(msg)) return
    setBulkBusy(true)
    for (let i = 0; i < ids.length; i += 100) {
      const { error } = await supabase.from('assignments')
        .update({ results_released: on }).in('id', ids.slice(i, i + 100))
      if (error) {
        setBulkBusy(false)
        load()
        const missing = /results_released/.test(error.message)
        return toast.error(missing
          ? 'The database does not have the results setting yet. Run supabase/migration_results_release.sql once (it only adds one column), then try again.'
          : `Stopped after ${i} of ${ids.length}: ${error.message}`)
      }
    }
    setBulkBusy(false)
    toast.success(`${on ? 'Released' : 'Hid'} results for ${ids.length} assignment(s).`)
    clearSelection()
    load()
  }

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
      <form onSubmit={create} noValidate className="card space-y-3 h-fit">
        <h2 className="font-semibold">Assign a project</h2>
        <Field label="Project" error={errors.project}>
          <select className="input" value={projectId} onChange={e => setProjectId(e.target.value)}>
            <option value="">— pick —</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
          </select>
        </Field>
        <div className="border border-vs-border rounded p-1 bg-vs-bg flex text-xs">
          {([
            ['emails', 'By email'],
            ['roster', 'By campus + batch'],
            ['public', 'Everyone'],
          ] as const).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setMode(k)}
              className={`flex-1 px-2 py-1.5 rounded transition-colors ${mode === k ? 'bg-vs-panel text-vs-text' : 'text-vs-mute hover:text-vs-text'}`}
            >{label}</button>
          ))}
        </div>

        {mode === 'emails' && (
          <Field label="Assignee emails" error={errors.emails} hint="Separate with commas, spaces, or newlines.">
            <textarea className="input min-h-[100px]" value={emails} onChange={e => setEmails(e.target.value)}
              placeholder="one@example.com, two@example.com&#10;three@example.com" />
          </Field>
        )}

        {mode === 'roster' && (
          <div className="space-y-2">
            <div>
              <label className="label">Campus</label>
              <div className="flex flex-wrap gap-2">
                {CAMPUSES.filter(c => c !== 'Dummy').map(c => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setRosterCampuses(s => toggleSet(s, c))}
                    className={`px-2 py-1 rounded border text-xs ${rosterCampuses.has(c) ? 'bg-vs-accent/20 border-vs-accent text-vs-text' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}
                  >{c}</button>
                ))}
              </div>
            </div>
            <div>
              <label className="label">Batch</label>
              <div className="flex flex-wrap gap-2">
                {BATCHES.map(b => (
                  <button
                    key={b}
                    type="button"
                    onClick={() => setRosterBatches(s => toggleSet(s, b))}
                    className={`px-2 py-1 rounded border text-xs ${rosterBatches.has(b) ? 'bg-vs-accent/20 border-vs-accent text-vs-text' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}
                  >{b}</button>
                ))}
              </div>
            </div>
            <div className="text-[11px] text-vs-mute">
              {rosterLoading
                ? 'Looking up roster…'
                : rosterCampuses.size === 0 || rosterBatches.size === 0
                  ? 'Pick at least one campus and one batch.'
                  : `${rosterPreview.length} student${rosterPreview.length === 1 ? '' : 's'} will receive this assignment.`}
            </div>
            {errors.roster && <p role="alert" className="text-xs text-bad">{errors.roster}</p>}
          </div>
        )}

        {mode === 'public' && (
          <div className="border border-vs-border rounded p-3 bg-vs-bg text-[11px] text-vs-mute">
            Every signed-in student sees this assignment during the window.
            No roster lookup — this includes anyone who signs up later.
          </div>
        )}
        <div className="space-y-3">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="label mb-0">Opens at</label>
              <button
                type="button"
                className="text-[11px] text-vs-accent hover:underline"
                onClick={() => setStarts(toLocalInput(new Date().toISOString()))}
              >Set to now</button>
            </div>
            <input className="input" type="datetime-local" aria-label="Opens at" aria-invalid={errors.starts ? true : undefined} value={starts} onChange={e => setStarts(e.target.value)} />
            {errors.starts && <p role="alert" className="text-xs text-bad mt-1">{errors.starts}</p>}
            <div className="text-[11px] text-vs-mute mt-1">{prettyLocal(starts) || '—'}</div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="label mb-0">Closes at</label>
              <div className="flex gap-2 text-[11px]">
                {[
                  { label: '+30m', ms: 30 * 60_000 },
                  { label: '+1h',  ms: 60 * 60_000 },
                  { label: '+2h',  ms: 120 * 60_000 },
                  { label: '+1d',  ms: 24 * 60 * 60_000 },
                ].map(({ label, ms }) => (
                  <button
                    key={label}
                    type="button"
                    className="text-vs-accent hover:underline"
                    onClick={() => {
                      const base = new Date(starts || new Date()).getTime()
                      setEnds(toLocalInput(new Date(base + ms).toISOString()))
                    }}
                  >{label}</button>
                ))}
              </div>
            </div>
            <input className="input" type="datetime-local" aria-label="Closes at" aria-invalid={errors.ends ? true : undefined} value={ends} onChange={e => setEnds(e.target.value)} />
            {errors.ends && <p role="alert" className="text-xs text-bad mt-1">{errors.ends}</p>}
            <div className="text-[11px] text-vs-mute mt-1">
              {prettyLocal(ends) || '—'}
              {starts && ends && new Date(ends) > new Date(starts) && (
                <span className="ml-2 text-vs-text">({formatDuration(new Date(starts), new Date(ends))})</span>
              )}
            </div>
          </div>
        </div>
        <div>
          <label className="label">Safe Exam Browser</label>
          <select className="input" value={sebConfigId} onChange={e => setSebConfigId(e.target.value)}>
            <option value="">Not required</option>
            {sebConfigs.map(c => <option key={c.id} value={c.id}>Required: {c.name}</option>)}
          </select>
          <div className="text-[11px] text-vs-mute mt-1">
            Required = the exam opens only in Safe Exam Browser started with that .seb file. Add configs under <b>Exam security</b>.
          </div>
        </div>
        <div>
          <label className="label">Attendance</label>
          <select className="input" value={attendanceMode} onChange={e => setAttendanceMode(e.target.value as AttendanceMode)}>
            <option value="off">Off</option>
            <option value="before">Before exam: invigilator allows entry</option>
            <option value="during">During exam: only Present students are counted</option>
          </select>
          <div className="text-[11px] text-vs-mute mt-1">
            {attendanceMode === 'before' && <>The exam stays locked until the invigilator marks the student <b>Present</b> on the attendance sheet (<b>Exam security</b>).</>}
            {attendanceMode === 'during' && <>Students start at once. The invigilator marks <b>Present</b> / <b>Absent</b> on the attendance sheet (<b>Exam security</b>) during the exam. Only submissions of students marked Present are counted; work is always saved.</>}
            {attendanceMode === 'off' && <>No attendance is taken.</>}
          </div>
        </div>
        <button className="btn w-full" disabled={busy}>{busy ? '…' : 'Assign'}</button>
      </form>

      <div className="md:col-span-2 space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="font-semibold">Assignments</h2>
          <input
            className="input sm:max-w-[220px] sm:ml-auto"
            type="search"
            aria-label="Search assignments"
            placeholder="Search title or email…"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <select className="input sm:max-w-[280px]" aria-label="Filter by project" value={filterProject} onChange={e => setFilterProject(e.target.value)}>
            <option value="">All projects</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-sm">
          <select className="input sm:max-w-[360px]" aria-label="Select by time slot" value="" onChange={e => selectWindow(e.target.value)}>
            <option value="">Select by time slot…</option>
            {windows.map(([key, group]) => (
              <option key={key} value={key}>
                {prettyLocal(group[0].starts_at)} → {prettyLocal(group[0].ends_at)} · {group.length}
              </option>
            ))}
          </select>
          <button className="btn-ghost" onClick={selectAllShown} disabled={!shown.length}>
            Select all shown ({shown.length})
          </button>
        </div>

        {selected.size > 0 && (
          <div className="card flex flex-wrap items-end gap-3 border-vs-accent">
            <div className="text-sm font-medium self-center">{selected.size} selected</div>
            <div>
              <label className="label">New start</label>
              <input type="datetime-local" className="input" value={bulkStarts} onChange={e => setBulkStarts(e.target.value)} />
            </div>
            <div>
              <label className="label">New end</label>
              <input type="datetime-local" className="input" value={bulkEnds} onChange={e => setBulkEnds(e.target.value)} />
            </div>
            <div>
              <label className="label">Safe Exam Browser</label>
              <select className="input" value={bulkSeb} onChange={e => setBulkSeb(e.target.value)}>
                <option value="keep">Keep as is</option>
                <option value="none">Not required</option>
                {sebConfigs.map(c => <option key={c.id} value={c.id}>Required: {c.name}</option>)}
              </select>
            </div>
            <div>
              <label className="label">Attendance</label>
              <select className="input" value={bulkAdmission} onChange={e => setBulkAdmission(e.target.value as 'keep' | AttendanceMode)}>
                <option value="keep">Keep as is</option>
                <option value="off">Off</option>
                <option value="before">Before exam (allow entry)</option>
                <option value="during">During exam</option>
              </select>
            </div>
            <button className="btn" onClick={applyBulk} disabled={bulkBusy}>{bulkBusy ? '…' : 'Apply'}</button>
            <button className="btn-ghost" onClick={clearSelection} disabled={bulkBusy}>Clear</button>
            <div className="w-full text-[11px] text-vs-mute">
              Updates the selected assignments in place. Students' drafts and submissions are kept.
            </div>
            <div className="w-full flex flex-wrap items-center gap-2 border-t border-vs-border pt-3">
              <span className="text-sm">Results:</span>
              <button className="btn" onClick={() => setResultsReleased(true)} disabled={bulkBusy}>Release results</button>
              <button className="btn-ghost" onClick={() => setResultsReleased(false)} disabled={bulkBusy}>Hide results</button>
              <span className="text-[11px] text-vs-mute">Only changes whether students can see their marks. Times and grades are not changed.</span>
            </div>
          </div>
        )}

        {loadError && <LoadError what="assignments" message={loadError} onRetry={() => { setLoading(rows.length === 0); void load() }} />}
        {loading ? <SkeletonList rows={5} /> : shown.length === 0 && !loadError && (rows.length > 0 ? (
          <EmptyState title="No assignments match">
            <button className="btn-ghost" onClick={() => { setQuery(''); setFilterProject('') }}>Clear search and filter</button>
          </EmptyState>
        ) : (
          <EmptyState title="No assignments yet">
            <p>Pick a project, the students and the times in the form, then press <b>Assign</b>.</p>
          </EmptyState>
        ))}
        <div className="space-y-6 fade-in">
          {grouped.map(([cat, courses]) => (
            <div key={cat} className="space-y-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-vs-text border-b border-vs-border pb-1">
                <span>{cat}</span>
                <span className="opacity-60">·</span>
                <span className="text-vs-mute font-normal">{courses.reduce((n, [, items]) => n + items.length, 0)}</span>
              </div>
              {courses.map(([course, items]) => (
                <div key={course} className="space-y-2 pl-2">
                  <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-vs-mute">
                    <span>{course}</span>
                    <span className="opacity-60">·</span>
                    <span>{items.length}</span>
                  </div>
                  <VirtualList items={items} keyOf={a => a.id} estimate={79} render={a => (
                    <div className="card flex items-center justify-between gap-3 sm:gap-4">
                      <input
                        type="checkbox"
                        className="shrink-0"
                        checked={selected.has(a.id)}
                        onChange={() => toggle(a)}
                        aria-label={`Select ${a.assignee_email || 'public'} · ${a.project.title}`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm break-words">
                          {a.is_public
                            ? <span className="inline-block mr-2 px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wide bg-ok/15 border border-ok/50 text-ok">Public</span>
                            : <span className="font-mono">{a.assignee_email}</span>}
                          <span className="text-vs-mute">· {a.project.title}</span>
                          {a.seb_config_id && (
                            <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wide bg-warn/15 text-warn"
                              title={sebConfigs.find(c => c.id === a.seb_config_id)?.name}>SEB</span>
                          )}
                          {attendanceModeOf(a) === 'before' && (
                            <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wide bg-info/15 text-info"
                              title="Invigilator must mark the student Present before the exam opens">Allow</span>
                          )}
                          {attendanceModeOf(a) === 'during' && (
                            <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wide bg-info/15 text-info"
                              title="Attendance is taken during the exam; only students marked Present are counted">Attendance</span>
                          )}
                          {a.results_released && (
                            <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wide bg-ok/15 text-ok"
                              title="Students can see their marks for this assignment">Results out</span>
                          )}
                        </div>
                        <div className="text-xs text-vs-mute">
                          {prettyLocal(a.starts_at)} → {prettyLocal(a.ends_at)}
                          <span className="ml-2 text-vs-text/70">({formatDuration(new Date(a.starts_at), new Date(a.ends_at))})</span>
                        </div>
                      </div>
                      <button className="btn-ghost text-bad" onClick={() => remove(a)}>Remove</button>
                    </div>
                  )} />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
