import { FormEvent, ReactNode, useEffect, useMemo, useState } from 'react'
import { toast } from '../lib/toast'
import { supabase } from '../lib/supabase'
import { fetchAll } from '../lib/fetchAll'
import { attendancePatch, explainAssignError } from '../lib/attendanceMode'
import type { AssignmentRow } from '../lib/testGroups'
import { formatDuration, prettyLocal, toLocalInput } from '../lib/when'
import Field, { focusFirstError, isEmail } from './Field'
import type { AttendanceMode, Campus, Project, SebConfig } from '../lib/types'
import { BATCHES, CAMPUSES, EXAM_MAX_HOURS, isExamTest } from '../lib/types'

type Mode = 'emails' | 'roster' | 'public'
export interface AssignStart {
  projectId?: string
  startsAt?: string
  endsAt?: string
  sebConfigId?: string
  attendance?: AttendanceMode
  /** Students are being added to this test. */
  addingTo?: string
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <span aria-hidden className="grid place-items-center w-6 h-6 rounded-full bg-vs-fill text-white text-xs">{n}</span>{title}
      </h3>
      {children}
    </section>
  )
}

const chip = (on: boolean) => `px-3 py-1.5 rounded border text-sm ${on ? 'bg-vs-accent/20 border-vs-accent text-vs-text' : 'border-vs-border text-vs-mute hover:text-vs-text'}`

/** Gives one project to students: what, who, when and under which exam rules. */
export default function AssignForm({ projects, rows, sebConfigs, hasDuringColumn, start, onDone, onCancel }: {
  projects: Pick<Project, 'id' | 'title' | 'category'>[]
  /** What is assigned already, to say who gets new times instead of a new test. */
  rows: AssignmentRow[]
  sebConfigs: SebConfig[]
  hasDuringColumn: boolean
  start: AssignStart
  onDone: () => void
  onCancel: () => void
}) {
  const [projectId, setProjectId] = useState(start.projectId ?? '')
  const [mode, setMode] = useState<Mode>('emails')
  const [emails, setEmails] = useState('')
  // Assign by campus + batch: picks from the pre-registration roster and
  // fills the email list, so the existing per-email flow handles the rest.
  const [rosterCampuses, setRosterCampuses] = useState<Set<Campus>>(new Set())
  const [rosterBatches, setRosterBatches] = useState<Set<string>>(new Set())
  const [roster, setRoster] = useState<{ email: string }[]>([])
  const [rosterLoading, setRosterLoading] = useState(false)
  const [starts, setStarts] = useState(toLocalInput(start.startsAt ?? new Date().toISOString()))
  const [ends, setEnds] = useState(toLocalInput(start.endsAt ?? new Date(Date.now() + 2 * 3600_000).toISOString()))
  // Safe Exam Browser: the config this test must be taken with.
  const [sebConfigId, setSebConfigId] = useState(start.sebConfigId ?? '')
  // Attendance: off, entry gate (before the exam) or taken during the exam.
  const [attendanceMode, setAttendanceMode] = useState<AttendanceMode>(start.attendance ?? 'off')
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<Partial<Record<'project' | 'emails' | 'roster' | 'starts' | 'ends', string>>>({})

  // Re-query the roster whenever the filters change. One row per student
  // in the selected campus(es) × batch(es).
  useEffect(() => {
    setRoster([])
    setRosterLoading(false)
    if (mode !== 'roster' || rosterCampuses.size === 0 || rosterBatches.size === 0) return
    let cancelled = false
    setRosterLoading(true)
    // Paged: one request returns at most 1000 students, and the rest would
    // silently not get the exam.
    fetchAll((from, to) => supabase
      .from('student_roster')
      .select('email')
      .in('campus', [...rosterCampuses])
      .in('batch', [...rosterBatches])
      .order('email', { ascending: true })
      .range(from, to))
      .then(data => { if (!cancelled) { setRosterLoading(false); setRoster(data as { email: string }[]) } })
      .catch(e => {
        if (cancelled) return
        setRosterLoading(false) // never assign from a half-loaded list
        toast.error(`Could not load the roster: ${(e as Error).message}`)
      })
    return () => { cancelled = true }
  }, [mode, rosterCampuses, rosterBatches])

  function toggleSet<T>(s: Set<T>, v: T): Set<T> {
    const n = new Set(s)
    if (n.has(v)) n.delete(v); else n.add(v)
    return n
  }

  const typed = useMemo(() => [...new Set(emails.split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean))], [emails])
  const list = useMemo(() => (mode === 'roster' ? [...new Set(roster.map(r => r.email.trim().toLowerCase()).filter(Boolean))] : typed), [mode, roster, typed])
  const already = useMemo(() => {
    const have = new Set(rows.filter(r => r.project_id === projectId).map(r => (r.is_public ? '*' : r.assignee_email?.toLowerCase())))
    return mode === 'public' ? Number(have.has('*')) : list.filter(e => have.has(e)).length
  }, [rows, projectId, list, mode])

  async function create(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    const bad = typed.filter(s => !isEmail(s))
    const found: typeof errors = {}
    if (!projectId) found.project = 'Pick the project to assign.'
    if (mode === 'emails' && !typed.length) found.emails = 'Add at least one student email.'
    else if (mode === 'emails' && bad.length) found.emails = `Not ${bad.length === 1 ? 'an email address' : 'email addresses'}: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ` and ${bad.length - 5} more` : ''}`
    if (mode === 'roster' && !roster.length) found.roster = rosterLoading ? 'Still looking up the students. Try again in a moment.' : 'Pick a campus and batch that have students.'
    if (!starts) found.starts = 'Set when it opens.'
    if (!ends) found.ends = 'Set when it closes.'
    else if (starts && new Date(ends) <= new Date(starts)) found.ends = 'It must close after it opens.'
    setErrors(found)
    if (Object.keys(found).length) { focusFirstError(e.currentTarget as HTMLElement); return }
    setBusy(true)
    const error = await save().catch(err => (err as Error).message)
    setBusy(false)
    if (error) toast.error(error)
    else onDone()
  }

  async function save(): Promise<string | null> {
    // Re-saving an existing assignment only moves its times, in place. Never
    // delete and re-insert: deleting an assignment also deletes the students'
    // drafts and submissions for it.
    // Re-saving also applies the Safe Exam Browser and attendance choices.
    const times = { starts_at: new Date(starts).toISOString(), ends_at: new Date(ends).toISOString(), seb_config_id: sebConfigId || null, ...attendancePatch(attendanceMode, hasDuringColumn) }
    if (mode === 'public') {
      // At most one public row per project.
      const { data: existing, error: readErr } = await supabase.from('assignments')
        .select('id').eq('project_id', projectId).eq('is_public', true).maybeSingle()
      if (readErr) return readErr.message
      const { error } = existing
        ? await supabase.from('assignments').update(times).eq('id', existing.id)
        : await supabase.from('assignments').insert({ project_id: projectId, assignee_email: null, is_public: true, ...times })
      if (error) return explainAssignError(error.message)
      toast.success(existing ? 'Times updated for everyone.' : 'Published to everyone.')
      return null
    }
    const existing = await fetchAll<{ id: string; assignee_email: string | null }>((from, to) => supabase.from('assignments')
      .select('id, assignee_email').eq('project_id', projectId).eq('is_public', false)
      .order('id', { ascending: true }).range(from, to))
    const idByEmail = new Map(existing.map(a => [String(a.assignee_email).toLowerCase(), a.id]))
    const updateIds = list.filter(email => idByEmail.has(email)).map(email => idByEmail.get(email)!)
    const inserts = list.filter(email => !idByEmail.has(email)).map(email => ({
      project_id: projectId, assignee_email: email, is_public: false, ...times,
    }))
    // In parts: the ids travel in the address, which has a length limit.
    for (let i = 0; i < updateIds.length; i += 100) {
      const { error } = await supabase.from('assignments').update(times).in('id', updateIds.slice(i, i + 100))
      if (error) return `Stopped after ${i} of ${updateIds.length}: ${explainAssignError(error.message)}`
    }
    if (inserts.length) {
      const { error } = await supabase.from('assignments').insert(inserts)
      if (error) return explainAssignError(error.message)
    }
    toast.success([inserts.length && `Assigned to ${inserts.length} student(s).`, updateIds.length && `Times and rules updated for ${updateIds.length}.`].filter(Boolean).join(' '))
    return null
  }

  const project = projects.find(p => p.id === projectId)
  const title = project?.title
  const who = mode === 'public' ? 'every signed-in student' : `${list.length} student${list.length === 1 ? '' : 's'}`
  const timesOk = !!starts && !!ends && new Date(ends) > new Date(starts)
  const exam = timesOk && !!project && isExamTest({ starts_at: starts, ends_at: ends, seb_config_id: sebConfigId || null, require_admission: attendanceMode !== 'off' }, project)

  return (
    <form onSubmit={create} noValidate className="card !border-vs-accent space-y-6">
      <div className="flex items-start justify-between gap-3">
        <h2 className="font-semibold">{start.addingTo ? `Add students to ${start.addingTo}` : 'Assign a test'}</h2>
        <button type="button" className="btn-ghost" onClick={onCancel}>Cancel</button>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="space-y-6">
          <Step n={1} title="What">
            <Field label="Project" error={errors.project}>
              <select className="input" value={projectId} onChange={e => setProjectId(e.target.value)}>
                <option value="">Pick a project (newest first)</option>
                {projects.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
              </select>
            </Field>
          </Step>

          <Step n={2} title="Who">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Who gets it">
              {([['emails', 'By email'], ['roster', 'By campus + batch'], ['public', 'Everyone']] as const).map(([k, label]) => (
                <button key={k} type="button" aria-pressed={mode === k} onClick={() => setMode(k)} className={chip(mode === k)}>{label}</button>
              ))}
            </div>
            {mode === 'emails' && (
              <Field label="Student emails" error={errors.emails} hint={typed.length ? `${typed.length} email${typed.length === 1 ? '' : 's'}` : 'Paste a column from a sheet, or separate with commas, spaces or new lines.'}>
                <textarea className="input min-h-[110px]" value={emails} onChange={e => setEmails(e.target.value)}
                  placeholder="one@example.com, two@example.com&#10;three@example.com" />
              </Field>
            )}
            {mode === 'roster' && (
              <div className="space-y-3">
                <div role="group" aria-label="Campus">
                  <div className="label">Campus</div>
                  <div className="flex flex-wrap gap-2">
                    {CAMPUSES.filter(c => c !== 'Dummy').map(c => (
                      <button key={c} type="button" aria-pressed={rosterCampuses.has(c)} onClick={() => setRosterCampuses(s => toggleSet(s, c))} className={chip(rosterCampuses.has(c))}>{c}</button>
                    ))}
                  </div>
                </div>
                <div role="group" aria-label="Batch">
                  <div className="label">Batch</div>
                  <div className="flex flex-wrap gap-2">
                    {BATCHES.map(b => (
                      <button key={b} type="button" aria-pressed={rosterBatches.has(b)} onClick={() => setRosterBatches(s => toggleSet(s, b))} className={chip(rosterBatches.has(b))}>{b}</button>
                    ))}
                  </div>
                </div>
                <div className="text-xs text-vs-mute">
                  {rosterLoading ? 'Looking up the students…'
                    : rosterCampuses.size === 0 || rosterBatches.size === 0 ? 'Pick at least one campus and one batch.'
                    : `${roster.length} student${roster.length === 1 ? '' : 's'} found.`}
                </div>
                {errors.roster && <p role="alert" className="text-xs text-bad">{errors.roster}</p>}
              </div>
            )}
            {mode === 'public' && (
              <p className="text-xs text-vs-mute">Every signed-in student sees it while it is open, also those who sign up later.</p>
            )}
          </Step>
        </div>

        <div className="space-y-6">
          <Step n={3} title="When">
            <div>
              <div className="flex items-center justify-between mb-1">
                <span className="label !mb-0">Opens at</span>
                <button type="button" className="text-xs text-vs-accent hover:underline" onClick={() => setStarts(toLocalInput(new Date().toISOString()))}>Now</button>
              </div>
              <input className="input" type="datetime-local" aria-label="Opens at" aria-invalid={errors.starts ? true : undefined} value={starts} onChange={e => setStarts(e.target.value)} />
              {errors.starts && <p role="alert" className="text-xs text-bad mt-1">{errors.starts}</p>}
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <span className="label !mb-0">Closes at</span>
                <span className="flex gap-3 text-xs">
                  {([['30 min', 30], ['1 h', 60], ['2 h', 120], ['3 h', 180], ['1 day', 1440]] as const).map(([label, min]) => (
                    <button key={label} type="button" className="text-vs-accent hover:underline" title={`Close ${label} after it opens`}
                      onClick={() => setEnds(toLocalInput(new Date(new Date(starts || new Date()).getTime() + min * 60_000).toISOString()))}>{label}</button>
                  ))}
                </span>
              </div>
              <input className="input" type="datetime-local" aria-label="Closes at" aria-invalid={errors.ends ? true : undefined} value={ends} onChange={e => setEnds(e.target.value)} />
              {errors.ends && <p role="alert" className="text-xs text-bad mt-1">{errors.ends}</p>}
            </div>
          </Step>

          <Step n={4} title="Exam rules">
            <Field label="Safe Exam Browser" hint={sebConfigId ? 'The exam opens only in Safe Exam Browser started with that .seb file.' : 'Opens in any browser. Files for exams are added under Exam security.'}>
              <select className="input" value={sebConfigId} onChange={e => setSebConfigId(e.target.value)}>
                <option value="">Not required</option>
                {sebConfigs.map(c => <option key={c.id} value={c.id}>Required: {c.name}</option>)}
              </select>
            </Field>
            <Field label="Attendance" hint={attendanceMode === 'before' ? 'Locked until the invigilator marks the student Present (Exam security).'
              : attendanceMode === 'during' ? 'Students start at once. Only the work of students marked Present (Exam security) is counted; work is always saved.'
              : 'No attendance is taken.'}>
              <select className="input" value={attendanceMode} onChange={e => setAttendanceMode(e.target.value as AttendanceMode)}>
                <option value="off">Off</option>
                <option value="before">Before exam: invigilator allows entry</option>
                <option value="during">During exam: only Present students are counted</option>
              </select>
            </Field>
            {project && timesOk && (
              <p className="text-sm">
                <b>{sebConfigId ? 'Exam in Safe Exam Browser' : exam ? 'Exam in full screen' : 'Homework, no full screen'}</b>
                <span className="block text-xs text-vs-mute">
                  {sebConfigId ? 'It locks the screen by itself.'
                    : exam ? 'Students need a computer. Outside full screen the exam is locked and the clock goes on.'
                    : `For an exam, close it within ${EXAM_MAX_HOURS} hours or change the project's category to Bi-Weekly or Mid-Term.`}
                </span>
              </p>
            )}
          </Step>
        </div>
      </div>

      <div className="border-t border-vs-border pt-4 flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="flex-1 min-w-[15rem] text-sm space-y-1" aria-live="polite">
          {title && (mode === 'public' || list.length > 0) && timesOk ? (
            <div><b>{title}</b> for <b>{who}</b>, {prettyLocal(starts)} → {prettyLocal(ends)} ({formatDuration(new Date(starts), new Date(ends))})</div>
          ) : <div className="text-vs-mute">Fill in what, who and when.</div>}
          {already > 0 && (
            <div className="text-warn text-xs">
              {mode === 'public' ? 'Everyone has' : `${already} of them ${already === 1 ? 'has' : 'have'}`} this project already: no second copy, the times and rules are changed to these. Their work is kept.
            </div>
          )}
        </div>
        <button className="btn" disabled={busy}>{busy ? 'Assigning…' : 'Assign'}</button>
      </div>
    </form>
  )
}
