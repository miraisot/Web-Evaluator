import { useEffect, useMemo, useState } from 'react'
import { repeatEvery } from '../lib/timers'
import { toast } from '../lib/toast'
import { TITLE_SELECT, type Titled } from '../lib/exams'
import { supabase } from '../lib/supabase'
import { fetchAll } from '../lib/fetchAll'
import { downloadCsv } from '../lib/csv'
import { useDebounced } from '../lib/useDebounced'
import { LoadError, SkeletonList } from './ListStates'
import { attendanceModeOf } from '../lib/types'

// Manual attendance for exams that take attendance (assignments.require_admission).
// Two modes (assignments.attendance_during):
//  * Before exam (entry gate): marking a student Present is what lets them
//    into the exam; Absent keeps them out (and ends an open session).
//    Students who open the exam before being marked show up as "Waiting".
//  * During exam: every assigned student starts at once and is listed from
//    before the exam starts. The invigilator walks round / calls names and
//    marks Present or Absent. Only students marked Present are counted; the
//    database decides that (see migration_attendance_during.sql), and nothing
//    is ever deleted: work is always saved.
// Polls every 5 s.

interface ExamRow {
  id: string
  project_id: string
  assignee_email: string | null
  is_public: boolean
  starts_at: string
  ends_at: string
  attendance_during?: boolean
  results_released?: boolean
  require_admission?: boolean
  seb_config_id?: string | null
  project: Titled | null
}
/** All sets and questions of an exam are one title. */
const examTitle = (a: ExamRow) => a.project?.exam?.title ?? a.project?.title ?? 'Exam'
/** One student's part: "Set A · Q2" of an exam. */
const partTitle = (a: ExamRow | undefined) => (a?.project?.exam ? `Set ${a.project.exam_set} · Q${a.project.question_no}` : a?.project?.title ?? 'Exam')

interface AttendanceRow {
  assignment_id: string
  email: string
  status: 'waiting' | 'present' | 'absent'
  requested_at: string | null
  last_attempt_at: string | null
  ip: string | null
  marked_at: string | null
  marked_by: string | null
}

interface Person { name: string | null; uid: string | null }

// One part of a sitting: a student's assignment for one project.
interface PartRow {
  assignmentId: string
  title: string
  att: AttendanceRow | null
  submittedAt: string | null
}

// One row per student per sitting. A sitting can have several parts (e.g.
// quiz part 1 + coding part 2 at the same time); marking the row marks all.
interface SheetRow {
  email: string
  person: Person
  parts: PartRow[]
  att: AttendanceRow | null        // the part that was marked / opened most recently
  submittedAt: string | null       // latest submission over the parts
}

type Status = 'waiting' | 'unmarked' | 'present' | 'absent'
const ORDER: Record<Status, number> = { waiting: 0, unmarked: 1, absent: 2, present: 3 }

const chunks = <T,>(xs: T[], n = 100) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '')
const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  return s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ago`
}
// A sitting = same times, same Safe Exam Browser config, same attendance mode.
// Projects held together (parts of one exam) share one sheet.
const groupKey = (a: ExamRow) => `${a.starts_at}|${a.ends_at}|${a.seb_config_id ?? ''}|${a.attendance_during ? 'd' : 'b'}`
const dayOf = (d: Date) => d.toLocaleDateString('en-CA') // local YYYY-MM-DD
const addDays = (day: string, n: number) => { const d = new Date(`${day}T12:00:00`); d.setDate(d.getDate() + n); return dayOf(d) }
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })


const REASON: Record<string, string> = {
  results_released: 'results for this exam are already released. Hide the marks (Admin → Assigned tests) to change attendance.',
  not_assigned: 'this student is not assigned to the exam.',
  bad_status: 'unknown status.',
}

export default function AttendanceSheet() {
  const [exams, setExams] = useState<ExamRow[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [key, setKey] = useState('')
  const [att, setAtt] = useState<AttendanceRow[]>([])
  const [subs, setSubs] = useState<Map<string, string>>(new Map())
  const [people, setPeople] = useState<Record<string, Person>>({})
  const [markers, setMarkers] = useState<Record<string, string>>({})
  const [filter, setFilter] = useState('')
  const [show, setShow] = useState<Status | 'all'>('all')
  const [busy, setBusy] = useState<string | null>(null)
  const [day, setDay] = useState(dayOf(new Date()))

  // Exams that take attendance on the chosen day (paged: more than 1000 rows).
  async function loadExams() {
    const dayStart = new Date(`${day}T00:00:00`)
    const dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1)
    let list: ExamRow[]
    try {
      list = (await fetchAll((from, to) => supabase.from('assignments')
        .select('*, project:projects(' + TITLE_SELECT + ')')
        .eq('require_admission', true)
        .lt('starts_at', dayEnd.toISOString()).gte('ends_at', dayStart.toISOString())
        .order('starts_at', { ascending: true }).order('id', { ascending: true })
        .range(from, to))) as unknown as ExamRow[]
    } catch (e) {
      setLoadError((e as Error).message)
      setLoading(false)
      return // keep what is on screen
    }
    setLoadError(null)
    setLoading(false)
    setExams(list)
    setKey(k => {
      if (k && list.some(a => groupKey(a) === k)) return k
      const now = Date.now()
      const open = list.find(a => new Date(a.starts_at).getTime() <= now && now <= new Date(a.ends_at).getTime())
      const next = open ?? list.find(a => new Date(a.ends_at).getTime() >= now) ?? list[list.length - 1]
      return next ? groupKey(next) : ''
    })
  }
  useEffect(() => { void loadExams() }, [day])

  const groups = useMemo(() => {
    const m = new Map<string, ExamRow[]>()
    for (const a of exams) m.set(groupKey(a), [...(m.get(groupKey(a)) ?? []), a])
    return [...m.entries()].sort((x, y) => x[1][0].starts_at.localeCompare(y[1][0].starts_at))
  }, [exams])
  const current = useMemo(() => groups.find(([k]) => k === key)?.[1] ?? [], [groups, key])
  const ids = useMemo(() => current.map(a => a.id), [current])
  const during = current[0] ? attendanceModeOf(current[0]) === 'during' : false
  const locked = during && current.some(a => a.results_released)

  // In "during" mode a student who opened the exam is still "not marked".
  const partStatus = (p: PartRow): Status => {
    const s = p.att?.status
    if (!s) return 'unmarked'
    if (s === 'waiting') return during ? 'unmarked' : 'waiting'
    return s
  }
  // Parts marked differently (e.g. marked before the parts were synced) show
  // as not marked; marking the row again sets every part the same.
  const statusOf = (r: SheetRow): Status => {
    const st = r.parts.map(partStatus)
    if (st.every(x => x === st[0])) return st[0] ?? 'unmarked'
    return st.includes('waiting') ? 'waiting' : 'unmarked'
  }
  const partly = (r: SheetRow) => new Set(r.parts.map(partStatus)).size > 1

  async function loadAttendance() {
    if (!ids.length) { setAtt([]); setSubs(new Map()); return }
    const byId = new Map(current.map(a => [a.id, a]))
    const [attParts, subParts] = await Promise.all([
      Promise.all(chunks(ids).map(c => supabase.from('exam_attendance').select('*').in('assignment_id', c))),
      Promise.all(chunks(ids).map(c => supabase.from('submissions')
        .select('assignment_id, submitted_at, student:profiles(email)').in('assignment_id', c))),
    ])
    // A failed poll keeps the last good data instead of blanking the sheet.
    if (attParts.every(p => !p.error)) setAtt(attParts.flatMap(p => (p.data as AttendanceRow[]) || []))
    if (subParts.every(p => !p.error)) {
      const m = new Map<string, string>()
      type S = { assignment_id: string; submitted_at: string; student: { email: string } | { email: string }[] | null }
      for (const s of subParts.flatMap(p => (p.data as unknown as S[]) || [])) {
        const a = byId.get(s.assignment_id)
        const st = Array.isArray(s.student) ? s.student[0] : s.student
        const email = (a && !a.is_public ? a.assignee_email : st?.email)?.toLowerCase()
        if (email) m.set(`${s.assignment_id}|${email}`, s.submitted_at)
      }
      setSubs(m)
    }
  }
  useEffect(() => {
    void loadAttendance()
    // Every 15–20 s, paused while this tab is hidden (refreshes when shown).
    // Marks made here update the sheet straight away; this only picks up
    // students opening the exam and other invigilators' marks.
    return repeatEvery(loadAttendance, { baseMs: 15_000, jitterMs: 5000, pauseWhenHidden: true })
  }, [ids])

  // Rows: every assigned student (shown before the exam starts), plus anyone
  // who opened a public exam.
  const rows: SheetRow[] = useMemo(() => {
    const byKey = new Map(att.map(r => [`${r.assignment_id}|${r.email}`, r]))
    const byId = new Map(current.map(a => [a.id, a]))
    const partsOf = new Map<string, PartRow[]>()
    const seen = new Set<string>()
    const addPart = (assignmentId: string, email: string, a: AttendanceRow | null) => {
      const k = `${assignmentId}|${email}`
      if (seen.has(k)) return
      seen.add(k)
      partsOf.set(email, [...(partsOf.get(email) ?? []), {
        assignmentId, title: partTitle(byId.get(assignmentId)), att: a,
        submittedAt: subs.get(k) ?? null,
      }])
    }
    for (const a of current) {
      if (a.is_public || !a.assignee_email) continue
      const email = a.assignee_email.toLowerCase()
      addPart(a.id, email, byKey.get(`${a.id}|${email}`) ?? null)
    }
    for (const r of att) addPart(r.assignment_id, r.email, r)
    const latest = (xs: (string | null | undefined)[]) => xs.filter(Boolean).sort().pop() ?? null
    const out: SheetRow[] = [...partsOf.entries()].map(([email, parts]) => {
      parts.sort((x, y) => x.title.localeCompare(y.title, undefined, { numeric: true }))
      const withAtt = parts.filter(p => p.att)
        .sort((x, y) => (x.att!.marked_at ?? x.att!.requested_at ?? '').localeCompare(y.att!.marked_at ?? y.att!.requested_at ?? ''))
      return {
        email, person: people[email] ?? { name: null, uid: null }, parts,
        att: withAtt.length ? withAtt[withAtt.length - 1].att : null,
        submittedAt: latest(parts.map(p => p.submittedAt)),
      }
    })
    return out.sort((x, y) => ORDER[statusOf(x)] - ORDER[statusOf(y)]
      || (statusOf(x) === 'waiting' ? (x.att?.requested_at ?? '').localeCompare(y.att?.requested_at ?? '') : 0)
      || (x.person.uid ?? x.email).localeCompare(y.person.uid ?? y.email, undefined, { numeric: true }))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, att, subs, people, during])

  // Names and UIDs: profile first, roster for students who haven't signed up.
  const emailsKey = rows.map(r => r.email).sort().join(',')
  useEffect(() => {
    const emails = [...new Set(rows.map(r => r.email))].filter(e => !(e in people))
    if (!emails.length) return
    void (async () => {
      const next: Record<string, Person> = {}
      for (const c of chunks(emails)) {
        const [{ data: ros }, { data: prof }] = await Promise.all([
          supabase.from('student_roster').select('email, name, uid').in('email', c),
          supabase.from('profiles').select('email, full_name, uid').in('email', c),
        ])
        for (const r of (ros as { email: string; name: string | null; uid: string | null }[]) || [])
          next[r.email.toLowerCase()] = { name: r.name, uid: r.uid }
        for (const p of (prof as { email: string; full_name: string | null; uid: string | null }[]) || []) {
          const e = p.email.toLowerCase()
          next[e] = { name: p.full_name || next[e]?.name || null, uid: p.uid || next[e]?.uid || null }
        }
        for (const e of c) if (!(e in next)) next[e] = { name: null, uid: null }
      }
      setPeople(p => ({ ...p, ...next }))
    })()
  }, [emailsKey])

  // Who marked: invigilator emails.
  const markerKey = [...new Set(att.map(r => r.marked_by).filter(Boolean))].sort().join(',')
  useEffect(() => {
    const missing = markerKey.split(',').filter(id => id && !(id in markers))
    if (!missing.length) return
    void supabase.from('profiles').select('id, email').in('id', missing).then(({ data }) => {
      const next: Record<string, string> = {}
      for (const p of (data as { id: string; email: string }[]) || []) next[p.id] = p.email
      setMarkers(m => ({ ...m, ...next }))
    })
  }, [markerKey])

  async function mark(r: SheetRow, status: 'present' | 'absent' | null, ask = true) {
    if (ask && status === 'absent' && statusOf(r) === 'present') {
      const msg = during
        ? `Mark ${r.email} absent? Their work is kept, but their submission will NOT be counted unless marked Present again.`
        : `Mark ${r.email} absent? If they are already in the exam they are locked out at once and can't save.`
      if (!confirm(msg)) return
    }
    if (ask && status === null) {
      const msg = during
        ? `Set ${r.email} back to "not marked"? Their submission is not counted until they are marked Present.`
        : `Clear the mark for ${r.email}? If they were present they are locked out until marked again.`
      if (!confirm(msg)) return
    }
    setBusy(r.email)
    // Show the mark at once; put the old one back if the server refuses it.
    const partIds = new Set(r.parts.map(p => p.assignmentId))
    const isTheirs = (x: AttendanceRow) => x.email === r.email && partIds.has(x.assignment_id)
    const before = att.filter(isTheirs)
    const shownNow: AttendanceRow[] = status === null ? [] : r.parts.map(p => ({
      ...(p.att ?? { assignment_id: p.assignmentId, email: r.email, requested_at: null, last_attempt_at: null, ip: null }),
      status, marked_at: new Date().toISOString(), marked_by: null,
    }))
    setAtt(all => [...all.filter(x => !isTheirs(x)), ...shownNow])
    const err = await markParts(r, status)
    setBusy(null)
    if (err) {
      setAtt(all => [...all.filter(x => !isTheirs(x)), ...before])
      toast.error(`Could not update ${r.email}: ${err}`)
    } else if (ask && status !== 'present') {
      // Present is one click to correct; the others can lock a student out.
      const was = statusOf(r)
      toast.success(`${r.person.name ?? r.email}: ${status === 'absent' ? 'marked absent' : 'mark cleared'}`, {
        action: { label: 'Undo', run: () => void mark(r, was === 'present' || was === 'absent' ? was : null, false) },
      })
    }
    void loadAttendance()
  }

  // Marks every part of the student's sitting (the database also mirrors a
  // mark to the other parts; marking each one here makes sure, and it is the
  // same idempotent call). Stops at the first failure and returns why.
  async function markParts(r: SheetRow, status: 'present' | 'absent' | null): Promise<string | null> {
    for (const p of r.parts) {
      const { data, error } = await supabase.rpc('set_exam_attendance', { p_assignment: p.assignmentId, p_email: r.email, p_status: status })
      if (error) return error.message
      const res = data as { ok: boolean; reason?: string } | null
      if (!res?.ok) return REASON[res?.reason ?? ''] ?? res?.reason ?? 'unknown error'
    }
    return null
  }

  async function markMany(list: SheetRow[], status: 'present' | 'absent', what: string) {
    if (!list.length) return
    if (!confirm(`${what} (${list.length})?`)) return
    setBusy('bulk')
    // Five students at a time: one by one, a full hall took minutes.
    for (const group of chunks(list, 5)) {
      const errs = await Promise.all(group.map(async r => ({ r, err: await markParts(r, status) })))
      const bad = errs.find(x => x.err)
      if (bad) { toast.error(`Stopped at ${bad.r.email}: ${bad.err}`); break }
    }
    setBusy(null)
    void loadAttendance()
  }

  const counts = useMemo(() => {
    const c: Record<Status, number> = { waiting: 0, unmarked: 0, present: 0, absent: 0 }
    for (const r of rows) c[statusOf(r)]++
    return c
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, during])

  const q = useDebounced(filter).trim().toLowerCase()
  const shown = rows.filter(r => (show === 'all' || statusOf(r) === show)
    && (!q || r.email.includes(q) || (r.person.name ?? '').toLowerCase().includes(q) || (r.person.uid ?? '').toLowerCase().includes(q)))

  const titles = [...new Set(current.map(examTitle))].sort((x, y) => x.localeCompare(y, undefined, { numeric: true }))
  const title = titles.join(' + ') || 'exam'
  function exportCsv() {
    const label: Record<Status, string> = { waiting: 'Not marked (waiting)', unmarked: 'Not marked', present: 'Present', absent: 'Absent' }
    const header = ['UID', 'Name', 'Email', 'Attendance', ...(during ? ['Counted'] : []), 'Opened exam at', 'Submitted at', 'Marked at', 'Marked by', 'IP']
    const data = [...rows]
      .sort((x, y) => (x.person.uid ?? x.email).localeCompare(y.person.uid ?? y.email, undefined, { numeric: true }))
      .map(r => [
        r.person.uid ?? '', r.person.name ?? '', r.email, label[statusOf(r)],
        ...(during ? [statusOf(r) === 'present' ? 'Yes' : 'No'] : []),
        r.att?.requested_at ? new Date(r.att.requested_at).toLocaleString() : '',
        r.parts.length > 1
          ? r.parts.map(p => `${p.title}: ${p.submittedAt ? new Date(p.submittedAt).toLocaleString() : 'not submitted'}`).join(' | ')
          : r.submittedAt ? new Date(r.submittedAt).toLocaleString() : '',
        r.att?.marked_at ? new Date(r.att.marked_at).toLocaleString() : '',
        r.att?.marked_by ? markers[r.att.marked_by] ?? '' : '',
        r.att?.ip ?? '',
      ])
    const day = current[0] ? new Date(current[0].starts_at).toISOString().slice(0, 10) : 'exam'
    downloadCsv(`attendance_${title.replace(/[^\w-]+/g, '_')}_${day}.csv`, [header, ...data])
  }

  const today = dayOf(new Date())
  const dayName = day === today ? 'Today' : day === addDays(today, -1) ? 'Yesterday' : day === addDays(today, 1) ? 'Tomorrow' : ''
  const dayBar = (
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="text-sm font-semibold mr-2">Attendance</h3>
      <button className="btn-ghost text-xs" onClick={() => setDay(d => addDays(d, -1))} title="Previous day">‹</button>
      <input type="date" className="input w-auto text-sm" value={day} onChange={e => e.target.value && setDay(e.target.value)} />
      <button className="btn-ghost text-xs" onClick={() => setDay(d => addDays(d, 1))} title="Next day">›</button>
      {day !== today && <button className="btn-ghost text-xs" onClick={() => setDay(today)}>Today</button>}
      <span className="text-sm text-vs-mute">
        {dayName && <b className="text-vs-text mr-1">{dayName}</b>}
        {new Date(`${day}T12:00:00`).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' })}
      </span>
      <div className="flex-1" />
      <button className="btn-ghost text-xs" onClick={() => void loadExams()}>Refresh list</button>
    </div>
  )

  if (!groups.length) {
    return (
      <div className="space-y-3">
        {dayBar}
        {loading ? <SkeletonList rows={2} /> : loadError ? <LoadError what="attendance" message={loadError} onRetry={() => void loadExams()} /> : <div className="text-xs text-vs-mute">
          No exams take attendance on this day. Set <b>Attendance</b> on Admin → Assigned tests to <b>Before exam</b> (invigilator allows
          entry) or <b>During exam</b> (students start at once; only students marked Present are counted).
        </div>}
      </div>
    )
  }

  const chip = (s: Status | 'all', text: string) => (
    <button key={s} className={`px-2 py-0.5 rounded text-xs border ${show === s ? 'border-vs-accent text-vs-text' : 'border-vs-border text-vs-mute'}`}
      onClick={() => setShow(s)}>{text}</button>
  )
  const notMarked = rows.filter(r => statusOf(r) === 'unmarked' || statusOf(r) === 'waiting')
  const examStarted = current[0] ? Date.now() >= new Date(current[0].starts_at).getTime() : false

  // "11:00 AM – 12:30 PM"; a sitting reaching into other days also shows dates.
  const span = (a: ExamRow) => {
    const s = new Date(a.starts_at), e = new Date(a.ends_at)
    const d = (x: Date) => (dayOf(x) === day ? '' : `${x.toLocaleDateString([], { day: 'numeric', month: 'short' })}, `)
    return `${d(s)}${clock(a.starts_at)} – ${d(e)}${clock(a.ends_at)}`
  }
  const now = Date.now()
  const phase =(g: ExamRow[]) => {
    const st = new Date(g[0].starts_at).getTime(), en = new Date(g[0].ends_at).getTime()
    return now < st ? 'upcoming' : now > en ? 'ended' : 'live'
  }
  const PHASE: Record<string, [string, string]> = {
    live: ['Live now', 'bg-ok/15 text-ok border-ok/50'],
    upcoming: ['Upcoming', 'bg-info/15 text-info border-info/50'],
    ended: ['Ended', 'bg-vs-bg text-vs-mute border-vs-border'],
  }
  const card = ([k, g]: [string, ExamRow[]]) => {
    const ph = phase(g)
    const parts = [...new Set(g.map(examTitle))].sort((x, y) => x.localeCompare(y, undefined, { numeric: true }))
    const students = new Set(g.filter(a => !a.is_public && a.assignee_email).map(a => a.assignee_email!.toLowerCase())).size
    const isPublic = g.some(a => a.is_public)
    return (
      <button key={k} type="button" onClick={() => { setKey(k); setShow('all') }}
        className={`text-left rounded border p-3 w-full sm:w-[calc(50%-0.25rem)] lg:w-[calc(33.333%-0.34rem)] transition-colors ${k === key ? 'border-vs-accent bg-vs-accent/10' : 'border-vs-border hover:border-vs-mute'} ${ph === 'ended' && k !== key ? 'opacity-70' : ''}`}>
        <div className="flex items-center gap-2 text-sm font-semibold">
          <span>{span(g[0])}</span>
          <span className={`ml-auto px-1.5 py-0.5 rounded border text-[10px] uppercase tracking-wide ${PHASE[ph][1]}`}>{PHASE[ph][0]}</span>
        </div>
        <div className="mt-1 text-sm">
          {parts.map(t => <div key={t} className="truncate" title={t}>{t}</div>)}
        </div>
        <div className="mt-1 text-[11px] text-vs-mute">
          {parts.length > 1 && <>{parts.length} parts · </>}
          {isPublic ? 'everyone' : `${students} student${students === 1 ? '' : 's'}`}
          {' · '}{attendanceModeOf(g[0]) === 'during' ? 'during exam' : 'entry gate'}
        </div>
      </button>
    )
  }
  const active = groups.filter(gr => phase(gr[1]) !== 'ended')
  const ended = groups.filter(gr => phase(gr[1]) === 'ended')
  const selectedEnded = ended.some(([k]) => k === key)

  return (
    <div className={!during && counts.waiting ? 'rounded border border-warn/50 bg-warn/5 p-3 space-y-3' : 'space-y-3'}>
      {dayBar}
      {loadError && <LoadError what="this day's exams" message={loadError} onRetry={() => void loadExams()} />}

      <div className="flex flex-wrap gap-2">
        {active.map(card)}
        {!active.length && <div className="text-xs text-vs-mute">No exam is running or upcoming on this day.</div>}
      </div>
      {ended.length > 0 && (
        <details open={selectedEnded || !active.length} className="text-sm">
          <summary className="cursor-pointer text-xs text-vs-mute">Ended ({ended.length})</summary>
          <div className="flex flex-wrap gap-2 mt-2">{ended.map(card)}</div>
        </details>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-vs-border pt-3">
        <div className="text-sm font-semibold">{title}</div>
        {current[0] && <div className="text-xs text-vs-mute">{span(current[0])}</div>}
        <div className="flex-1" />
        <button className="btn-ghost text-xs" onClick={exportCsv} disabled={!rows.length}>Download CSV</button>
      </div>

      <div className="text-xs text-vs-mute">
        {during
          ? <>Attendance <b>during the exam</b>: students start at once. Walk round (check name and UID on screen against the ID card) or call names, and mark each student. <b>Only students marked Present are counted</b>; not marked by the end = not counted. Work is always saved, so a mark can be corrected later.</>
          : <>Attendance <b>before the exam</b>: a student can open the exam only after being marked Present.</>}
      </div>

      {locked && (
        <div className="text-xs text-warn">Results for this exam are released, so attendance is locked. Hide the marks on Admin → Assigned tests to change it.</div>
      )}

      {/* Totals: always visible */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {([
          ['Total', rows.length, 'text-vs-text'],
          ['Not marked', counts.unmarked + counts.waiting, 'text-warn'],
          ['Present', counts.present, 'text-ok'],
          ['Absent', counts.absent, 'text-bad'],
        ] as const).map(([label, n, cls]) => (
          <div key={label} className="rounded border border-vs-border px-3 py-2">
            <div className="text-[11px] text-vs-mute">{label}</div>
            <div className={`text-xl font-semibold ${cls}`}>{n}</div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {chip('all', `All ${rows.length}`)}
        {!during && chip('waiting', `Waiting ${counts.waiting}`)}
        {chip('unmarked', `Not marked ${counts.unmarked}`)}
        {chip('present', `Present ${counts.present}`)}
        {chip('absent', `Absent ${counts.absent}`)}
        <input className="input w-auto text-xs ml-auto" type="search" aria-label="Search students" placeholder="Search name, UID, email" value={filter} onChange={e => setFilter(e.target.value)} />
      </div>

      {!during && counts.waiting > 0 && (
        <div className="text-xs text-warn">
          {counts.waiting} student(s) waiting. Check each one is in the room before allowing them in.
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {!during && (
          <button className="btn-ghost text-xs" disabled={busy !== null || !counts.waiting}
            onClick={() => void markMany(rows.filter(r => statusOf(r) === 'waiting'), 'present', 'Allow everyone who is waiting')}>
            Allow all waiting ({counts.waiting})
          </button>
        )}
        {during ? (
          <button className="btn-ghost text-xs text-bad" disabled={busy !== null || locked || !notMarked.length || !examStarted}
            title={examStarted ? '' : 'Available once the exam has started'}
            onClick={() => void markMany(notMarked, 'absent', 'Mark everyone still not marked ABSENT. Their submissions will not be counted')}>
            Mark everyone left absent ({notMarked.length})
          </button>
        ) : (
          <button className="btn-ghost text-xs text-bad" disabled={busy !== null || !counts.unmarked}
            onClick={() => void markMany(rows.filter(r => statusOf(r) === 'unmarked'), 'absent', 'Mark everyone not marked (and not waiting) absent')}>
            Mark not-marked absent ({counts.unmarked})
          </button>
        )}
      </div>

      <div className="max-h-[60vh] overflow-auto border border-vs-border rounded">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-vs-panel text-xs text-vs-mute">
            <tr>
              <th className="text-left p-2">UID</th>
              <th className="text-left p-2">Student</th>
              <th className="text-left p-2">Status</th>
              <th className="text-left p-2">Exam</th>
              <th className="text-right p-2">Mark</th>
            </tr>
          </thead>
          <tbody>
            {shown.map(r => {
              const s = statusOf(r)
              const rk = r.email
              const triedAfterAbsent = !during && s === 'absent' && r.att?.last_attempt_at && r.att.marked_at
                && r.att.last_attempt_at > r.att.marked_at
              const by = r.att?.marked_by && markers[r.att.marked_by] ? ` by ${markers[r.att.marked_by]}` : ''
              return (
                <tr key={rk} className={`border-t border-vs-border ${s === 'waiting' ? 'bg-warn/10' : ''}`}>
                  <td className="p-2 font-mono text-xs">{r.person.uid ?? '—'}</td>
                  <td className="p-2">
                    <div>{r.person.name ?? <span className="text-vs-mute">(no name)</span>}</div>
                    <div className="text-xs text-vs-mute font-mono">{r.email}</div>
                  </td>
                  <td className="p-2 text-xs">
                    {s === 'waiting' && <span className="text-warn">✋ Waiting · {r.att?.requested_at ? ago(r.att.requested_at) : ''}{r.att?.ip ? ` · IP ${r.att.ip}` : ''}</span>}
                    {s === 'unmarked' && <span className="text-warn">{partly(r) ? 'Partly marked · mark again to set every part' : 'Not marked'}{during ? ' · not counted yet' : ''}</span>}
                    {s === 'present' && <span className="text-ok">Present · {during ? 'counted' : 'allowed'} {time(r.att?.marked_at ?? null)}{by}</span>}
                    {s === 'absent' && <span className="text-bad">Absent{during ? ' · not counted' : ''} · {time(r.att?.marked_at ?? null)}{by}</span>}
                    {triedAfterAbsent && <div className="text-bad">Tried to open the exam {ago(r.att!.last_attempt_at!)}{r.att?.ip ? ` · IP ${r.att.ip}` : ''}</div>}
                  </td>
                  <td className="p-2 text-xs text-vs-mute">
                    {r.parts.map(p => (
                      <div key={p.assignmentId}>
                        {r.parts.length > 1 && <span className="text-vs-text/70">{p.title}: </span>}
                        {p.submittedAt
                          ? <span className="text-ok">Submitted {time(p.submittedAt)}</span>
                          : p.att?.requested_at
                            ? <span>Opened {time(p.att.requested_at)}</span>
                            : <span>Not opened</span>}
                      </div>
                    ))}
                    {s !== 'waiting' && r.att?.ip && r.att.requested_at && <div>IP {r.att.ip}</div>}
                  </td>
                  <td className="p-2 text-right whitespace-nowrap">
                    {s !== 'present' && (
                      <button className="btn text-xs" disabled={busy !== null || locked} onClick={() => void mark(r, 'present')}>
                        {during ? 'Present' : 'Allow'}
                      </button>
                    )}
                    {s !== 'absent' && (
                      <button className="btn-ghost text-xs text-bad ml-1" disabled={busy !== null || locked} onClick={() => void mark(r, 'absent')}>Absent</button>
                    )}
                    {(s === 'present' || s === 'absent') && (
                      <button className="btn-ghost text-xs ml-1" disabled={busy !== null || locked} onClick={() => void mark(r, null)}>Clear</button>
                    )}
                    {busy === rk && <span className="ml-1 text-xs text-vs-mute">…</span>}
                  </td>
                </tr>
              )
            })}
            {!shown.length && (
              <tr><td colSpan={5} className="p-3 text-xs text-vs-mute">No students{show !== 'all' || q ? ' match' : ''}.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
