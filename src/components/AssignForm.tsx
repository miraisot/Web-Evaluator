import { FormEvent, ReactNode, useEffect, useMemo, useState } from 'react'
import { toast } from '../lib/toast'
import { supabase } from '../lib/supabase'
import { fetchAll } from '../lib/fetchAll'
import { attendancePatch, explainAssignError } from '../lib/attendanceMode'
import type { AssignmentRow } from '../lib/testGroups'
import { formatDuration, prettyLocal, toLocalInput } from '../lib/when'
import { setsOf, shareOut, type Exam, type Question } from '../lib/exams'
import Field, { focusFirstError, isEmail } from './Field'
import type { AttendanceMode, Campus, Project, SebConfig } from '../lib/types'
import { BATCHES, CAMPUSES, EXAM_MAX_HOURS, isExamTest } from '../lib/types'

// 'sets': one list of students per set (exams only).
type Mode = 'emails' | 'roster' | 'public' | 'sets'
export interface AssignStart {
  /** A project, or an exam with sets. */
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

const splitEmails = (text: string) => [...new Set(text.split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean))]
const notEmails = (bad: string[]) => `Not ${bad.length === 1 ? 'an email address' : 'email addresses'}: ${some(bad)}`
const some = (list: string[]) => `${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`

/** Why this plan can't be used: someone would get a second set. */
function otherSet(plan: Map<string, string>, has: Map<string, string>): string | undefined {
  const wrong = [...plan].filter(([e, s]) => has.has(e) && has.get(e) !== s)
  return wrong.length ? `${some(wrong.map(([e]) => `${e} (Set ${has.get(e)})`))} ${wrong.length === 1 ? 'has' : 'have'} another set of this exam already. Remove it for them under Assigned tests first.` : undefined
}

/** Which set each student has in this exam already. */
function setsNow(rows: { assignee_email: string | null; project_id: string }[], questions: Question[]): Map<string, string> {
  const setOf = new Map(questions.map(q => [q.id, q.exam_set!]))
  return new Map(rows.filter(r => r.assignee_email && setOf.has(r.project_id)).map(r => [r.assignee_email!.toLowerCase(), setOf.get(r.project_id)!]))
}

/** Gives a project, or an exam with sets, to students: what, who, when and under which exam rules. */
export default function AssignForm({ projects, exams, rows, sebConfigs, hasDuringColumn, start, onDone, onCancel }: {
  projects: (Question & Pick<Project, 'category'>)[]
  exams: Exam[]
  /** What is assigned already, to say who gets new times instead of a new test. */
  rows: AssignmentRow[]
  sebConfigs: SebConfig[]
  hasDuringColumn: boolean
  start: AssignStart
  onDone: () => void
  onCancel: () => void
}) {
  const [projectId, setProjectId] = useState(start.projectId ?? '')
  const [projectMode, setProjectMode] = useState<Mode>('emails')
  const [examMode, setExamMode] = useState<Mode>('sets')
  const chosen = exams.find(x => x.id === projectId)
  const questions = useMemo(() => projects.filter(p => chosen && p.exam_id === chosen.id), [projects, chosen])
  const sets = useMemo(() => (chosen ? [...setsOf(questions, chosen.id)] : []), [chosen, questions])
  const mode = chosen ? examMode : projectMode
  const setMode = chosen ? setExamMode : setProjectMode
  const [perSet, setPerSet] = useState<Record<string, string>>({})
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

  const typed = useMemo(() => (mode === 'sets' ? [...new Set(sets.flatMap(([s]) => splitEmails(perSet[s] ?? '')))] : splitEmails(emails)), [mode, sets, perSet, emails])
  const list = useMemo(() => (mode === 'roster' ? [...new Set(roster.map(r => r.email.trim().toLowerCase()).filter(Boolean))] : typed), [mode, roster, typed])
  // Exams: who gets which set. The student's email → A, B, …
  const has = useMemo(() => setsNow(rows, questions), [rows, questions])
  const plan = useMemo(() => (mode === 'sets'
    ? new Map(sets.flatMap(([s]) => splitEmails(perSet[s] ?? '').map(e => [e, s] as const)))
    : shareOut(list, sets.map(([s]) => s), has)), [mode, sets, perSet, list, has])
  const already = useMemo(() => {
    if (chosen) return list.filter(e => has.has(e)).length
    const have = new Set(rows.filter(r => r.project_id === projectId).map(r => (r.is_public ? '*' : r.assignee_email?.toLowerCase())))
    return mode === 'public' ? Number(have.has('*')) : list.filter(e => have.has(e)).length
  }, [rows, projectId, list, mode, chosen, has])

  async function create(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    const bad = typed.filter(s => !isEmail(s))
    const found: typeof errors = {}
    if (!projectId) found.project = 'Pick what to assign.'
    else if (chosen && !sets.length) found.project = 'This exam has no questions yet. Add them under Projects first.'
    if (mode !== 'roster' && mode !== 'public' && !typed.length) found.emails = 'Add at least one student email.'
    else if (mode !== 'roster' && mode !== 'public' && bad.length) found.emails = notEmails(bad)
    else if (mode === 'sets') {
      const lists = sets.map(([s]) => splitEmails(perSet[s] ?? ''))
      const twice = typed.filter(e => lists.filter(l => l.includes(e)).length > 1)
      if (twice.length) found.emails = `In more than one set: ${some(twice)}. Each student gets one set.`
      else found.emails = otherSet(plan, has)
      if (!found.emails) delete found.emails
    }
    if (mode === 'roster' && !roster.length) found.roster = rosterLoading ? 'Still looking up the students. Try again in a moment.' : 'Pick a campus and batch that have students.'
    if (!starts) found.starts = 'Set when it opens.'
    if (!ends) found.ends = 'Set when it closes.'
    else if (starts && new Date(ends) <= new Date(starts)) found.ends = 'It must close after it opens.'
    setErrors(found)
    if (Object.keys(found).length) { focusFirstError(e.currentTarget as HTMLElement); return }
    setBusy(true)
    const error = await (chosen ? saveExam() : save()).catch(err => (err as Error).message)
    setBusy(false)
    if (error) toast.error(error)
    else onDone()
  }

  const times = () => ({ starts_at: new Date(starts).toISOString(), ends_at: new Date(ends).toISOString(), seb_config_id: sebConfigId || null, ...attendancePatch(attendanceMode, hasDuringColumn) })

  /** Every question of their set for every student. Whoever has it already keeps it and gets the new times. */
  async function saveExam(): Promise<string | null> {
    const ids = questions.map(q => q.id)
    const existing: { id: string; assignee_email: string | null; project_id: string }[] = []
    for (let i = 0; i < ids.length; i += 100) {
      existing.push(...await fetchAll<typeof existing[number]>((from, to) => supabase.from('assignments')
        .select('id, assignee_email, project_id').in('project_id', ids.slice(i, i + 100)).eq('is_public', false)
        .order('id', { ascending: true }).range(from, to)))
    }
    // As it is now: someone else may have assigned it since this page was loaded.
    const now = setsNow(existing, questions)
    const who = mode === 'sets' ? plan : shareOut(list, sets.map(([s]) => s), now)
    const wrong = otherSet(who, now)
    if (wrong) return wrong
    const known = new Map(existing.map(a => [`${a.assignee_email!.toLowerCase()} ${a.project_id}`, a.id]))
    const update: string[] = [], insert: Record<string, unknown>[] = []
    for (const [email, set] of who) for (const q of sets.find(([s]) => s === set)?.[1] ?? []) {
      const id = known.get(`${email} ${q.id}`)
      if (id) update.push(id)
      else insert.push({ project_id: q.id, assignee_email: email, is_public: false, ...times() })
    }
    // The new ones first, all or none of them.
    if (insert.length) {
      const { error } = await supabase.from('assignments').insert(insert)
      if (error) return explainAssignError(error.message)
    }
    for (let i = 0; i < update.length; i += 100) {
      const { error } = await supabase.from('assignments').update(times()).in('id', update.slice(i, i + 100))
      if (error) return `Stopped after ${i} of ${update.length} changed times: ${explainAssignError(error.message)}. Press Assign again.`
    }
    const per = sets.map(([s]) => [s, [...who.values()].filter(x => x === s).length] as const).filter(([, n]) => n)
    toast.success(`"${chosen!.title}" is assigned: ${per.map(([s, n]) => `Set ${s} to ${n}`).join(', ')}.`)
    return null
  }

  async function save(): Promise<string | null> {
    // Re-saving an existing assignment only moves its times, in place. Never
    // delete and re-insert: deleting an assignment also deletes the students'
    // drafts and submissions for it.
    // Re-saving also applies the Safe Exam Browser and attendance choices.
    const patch = times()
    if (mode === 'public') {
      // At most one public row per project.
      const { data: existing, error: readErr } = await supabase.from('assignments')
        .select('id').eq('project_id', projectId).eq('is_public', true).maybeSingle()
      if (readErr) return readErr.message
      const { error } = existing
        ? await supabase.from('assignments').update(patch).eq('id', existing.id)
        : await supabase.from('assignments').insert({ project_id: projectId, assignee_email: null, is_public: true, ...patch })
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
      project_id: projectId, assignee_email: email, is_public: false, ...patch,
    }))
    // In parts: the ids travel in the address, which has a length limit.
    for (let i = 0; i < updateIds.length; i += 100) {
      const { error } = await supabase.from('assignments').update(patch).in('id', updateIds.slice(i, i + 100))
      if (error) return `Stopped after ${i} of ${updateIds.length}: ${explainAssignError(error.message)}`
    }
    if (inserts.length) {
      const { error } = await supabase.from('assignments').insert(inserts)
      if (error) return explainAssignError(error.message)
    }
    toast.success([inserts.length && `Assigned to ${inserts.length} student(s).`, updateIds.length && `Times and rules updated for ${updateIds.length}.`].filter(Boolean).join(' '))
    return null
  }

  const project = chosen ? questions[0] : projects.find(p => p.id === projectId)
  const title = chosen?.title ?? project?.title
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
            <Field label="Exam or project" error={errors.project} hint={chosen && sets.length > 0 && sets.map(([s, l]) => `Set ${s}: ${l.length} question${l.length === 1 ? '' : 's'}`).join(' · ')}>
              <select className="input" value={projectId} onChange={e => setProjectId(e.target.value)}>
                <option value="">Pick one (newest first)</option>
                {exams.length > 0 && <optgroup label="Exams with sets">{exams.map(x => <option key={x.id} value={x.id}>{x.title}</option>)}</optgroup>}
                <optgroup label="Projects">{projects.filter(p => !p.exam_id).map(p => <option key={p.id} value={p.id}>{p.title}</option>)}</optgroup>
              </select>
            </Field>
          </Step>

          <Step n={2} title="Who">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Who gets it">
              {(chosen
                ? [['sets', 'Choose for each set'], ['emails', 'Share out: by email'], ['roster', 'Share out: campus + batch']] as [Mode, string][]
                : [['emails', 'By email'], ['roster', 'By campus + batch'], ['public', 'Everyone']] as [Mode, string][]).map(([k, label]) => (
                <button key={k} type="button" aria-pressed={mode === k} onClick={() => { setMode(k); setErrors({}) }} className={chip(mode === k)}>{label}</button>
              ))}
            </div>
            {mode === 'sets' && (
              <div className="space-y-3">
                {sets.map(([s]) => {
                  const n = splitEmails(perSet[s] ?? '').length
                  return (
                    <Field key={s} label={`Students for Set ${s}`} hint={n ? `${n} email${n === 1 ? '' : 's'}` : undefined}>
                      <textarea className="input min-h-[62px]" value={perSet[s] ?? ''} onChange={e => setPerSet(m => ({ ...m, [s]: e.target.value }))}
                        placeholder="one@example.com, two@example.com" />
                    </Field>
                  )
                })}
                {errors.emails && <p role="alert" className="text-xs text-bad">{errors.emails}</p>}
              </div>
            )}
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
            {chosen && mode !== 'sets' && plan.size > 0 && (
              <details className="text-sm rounded border border-vs-border px-3 py-2">
                <summary className="cursor-pointer">{sets.map(([s]) => `Set ${s}: ${[...plan.values()].filter(x => x === s).length}`).join(' · ')}</summary>
                <ul className="mt-2 max-h-48 overflow-auto text-xs text-vs-mute space-y-0.5">
                  {[...plan].map(([e, s]) => <li key={e} className="flex justify-between gap-3"><span className="break-all">{e}</span><b className="text-vs-text shrink-0">Set {s}</b></li>)}
                </ul>
              </details>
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
              {mode === 'public' ? 'Everyone has' : `${already} of them ${already === 1 ? 'has' : 'have'}`} this {chosen ? 'exam already: they keep their set' : 'project already: no second copy'}, the times and rules are changed to these. Their work is kept.
            </div>
          )}
        </div>
        <button className="btn" disabled={busy}>{busy ? 'Assigning…' : 'Assign'}</button>
      </div>
    </form>
  )
}
