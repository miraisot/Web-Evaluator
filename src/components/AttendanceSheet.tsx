import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'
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
  project: { title: string } | null
}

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

interface SheetRow {
  assignmentId: string
  email: string
  person: Person
  att: AttendanceRow | null
  submittedAt: string | null
}

type Status = 'waiting' | 'unmarked' | 'present' | 'absent'
const ORDER: Record<Status, number> = { waiting: 0, unmarked: 1, absent: 2, present: 3 }

const chunks = <T,>(xs: T[], n = 100) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '')
const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  return s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ago`
}
const groupKey = (a: ExamRow) => `${a.project_id}|${a.starts_at}|${a.ends_at}|${a.attendance_during ? 'd' : 'b'}`

function csvCell(v: unknown): string {
  const s = v == null ? '' : String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
function downloadCsv(filename: string, rows: unknown[][]) {
  const blob = new Blob(['﻿' + rows.map(r => r.map(csvCell).join(',')).join('\n')], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

const REASON: Record<string, string> = {
  results_released: 'results for this exam are already released. Hide results (Admin → Assignments) to change attendance.',
  not_assigned: 'this student is not assigned to the exam.',
  bad_status: 'unknown status.',
}

export default function AttendanceSheet() {
  const [exams, setExams] = useState<ExamRow[]>([])
  const [key, setKey] = useState('')
  const [att, setAtt] = useState<AttendanceRow[]>([])
  const [subs, setSubs] = useState<Map<string, string>>(new Map())
  const [people, setPeople] = useState<Record<string, Person>>({})
  const [markers, setMarkers] = useState<Record<string, string>>({})
  const [filter, setFilter] = useState('')
  const [show, setShow] = useState<Status | 'all'>('all')
  const [busy, setBusy] = useState<string | null>(null)

  // Exams that take attendance and haven't been over for more than a day.
  async function loadExams() {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString()
    const { data } = await supabase.from('assignments')
      .select('*, project:projects(title)')
      .eq('require_admission', true).gt('ends_at', since)
      .order('starts_at', { ascending: true }).order('id', { ascending: true })
      .limit(5000)
    const list = (data as unknown as ExamRow[]) || []
    setExams(list)
    setKey(k => {
      if (k && list.some(a => groupKey(a) === k)) return k
      const now = Date.now()
      const open = list.find(a => new Date(a.starts_at).getTime() <= now && now <= new Date(a.ends_at).getTime())
      const next = open ?? list.find(a => new Date(a.ends_at).getTime() >= now) ?? list[list.length - 1]
      return next ? groupKey(next) : ''
    })
  }
  useEffect(() => { void loadExams() }, [])

  const groups = useMemo(() => {
    const m = new Map<string, ExamRow[]>()
    for (const a of exams) m.set(groupKey(a), [...(m.get(groupKey(a)) ?? []), a])
    return [...m.entries()]
  }, [exams])
  const current = useMemo(() => groups.find(([k]) => k === key)?.[1] ?? [], [groups, key])
  const ids = useMemo(() => current.map(a => a.id), [current])
  const during = current[0] ? attendanceModeOf(current[0]) === 'during' : false
  const locked = during && current.some(a => a.results_released)

  // In "during" mode a student who opened the exam is still "not marked".
  const statusOf = (r: SheetRow): Status => {
    const s = r.att?.status
    if (!s) return 'unmarked'
    if (s === 'waiting') return during ? 'unmarked' : 'waiting'
    return s
  }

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
    const t = setInterval(loadAttendance, 5000)
    return () => clearInterval(t)
  }, [ids])

  // Rows: every assigned student (shown before the exam starts), plus anyone
  // who opened a public exam.
  const rows: SheetRow[] = useMemo(() => {
    const byKey = new Map(att.map(r => [`${r.assignment_id}|${r.email}`, r]))
    const out: SheetRow[] = []
    const seen = new Set<string>()
    const row = (assignmentId: string, email: string, a: AttendanceRow | null): SheetRow => ({
      assignmentId, email, person: people[email] ?? { name: null, uid: null }, att: a,
      submittedAt: subs.get(`${assignmentId}|${email}`) ?? null,
    })
    for (const a of current) {
      if (a.is_public || !a.assignee_email) continue
      const email = a.assignee_email.toLowerCase()
      seen.add(`${a.id}|${email}`)
      out.push(row(a.id, email, byKey.get(`${a.id}|${email}`) ?? null))
    }
    for (const r of att) {
      if (seen.has(`${r.assignment_id}|${r.email}`)) continue
      out.push(row(r.assignment_id, r.email, r))
    }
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
    setBusy(`${r.assignmentId}|${r.email}`)
    const { data, error } = await supabase.rpc('set_exam_attendance', { p_assignment: r.assignmentId, p_email: r.email, p_status: status })
    setBusy(null)
    if (error) { alert(error.message); return }
    const res = data as { ok: boolean; reason?: string }
    if (!res.ok) alert(`Could not update ${r.email}: ${REASON[res.reason ?? ''] ?? res.reason}`)
    void loadAttendance()
  }

  async function markMany(list: SheetRow[], status: 'present' | 'absent', what: string) {
    if (!list.length) return
    if (!confirm(`${what} (${list.length})?`)) return
    setBusy('bulk')
    for (const r of list) {
      const { data, error } = await supabase.rpc('set_exam_attendance', { p_assignment: r.assignmentId, p_email: r.email, p_status: status })
      const res = data as { ok: boolean; reason?: string } | null
      if (error || !res?.ok) { alert(`Stopped at ${r.email}: ${error?.message ?? REASON[res?.reason ?? ''] ?? res?.reason}`); break }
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

  const q = filter.trim().toLowerCase()
  const shown = rows.filter(r => (show === 'all' || statusOf(r) === show)
    && (!q || r.email.includes(q) || (r.person.name ?? '').toLowerCase().includes(q) || (r.person.uid ?? '').toLowerCase().includes(q)))

  const title = current[0]?.project?.title ?? 'exam'
  function exportCsv() {
    const label: Record<Status, string> = { waiting: 'Not marked (waiting)', unmarked: 'Not marked', present: 'Present', absent: 'Absent' }
    const header = ['UID', 'Name', 'Email', 'Attendance', ...(during ? ['Counted'] : []), 'Opened exam at', 'Submitted at', 'Marked at', 'Marked by', 'IP']
    const data = [...rows]
      .sort((x, y) => (x.person.uid ?? x.email).localeCompare(y.person.uid ?? y.email, undefined, { numeric: true }))
      .map(r => [
        r.person.uid ?? '', r.person.name ?? '', r.email, label[statusOf(r)],
        ...(during ? [statusOf(r) === 'present' ? 'Yes' : 'No'] : []),
        r.att?.requested_at ? new Date(r.att.requested_at).toLocaleString() : '',
        r.submittedAt ? new Date(r.submittedAt).toLocaleString() : '',
        r.att?.marked_at ? new Date(r.att.marked_at).toLocaleString() : '',
        r.att?.marked_by ? markers[r.att.marked_by] ?? '' : '',
        r.att?.ip ?? '',
      ])
    const day = current[0] ? new Date(current[0].starts_at).toISOString().slice(0, 10) : 'exam'
    downloadCsv(`attendance_${title.replace(/[^\w-]+/g, '_')}_${day}.csv`, [header, ...data])
  }

  if (!groups.length) {
    return (
      <div>
        <h3 className="text-sm font-semibold mb-1">Attendance</h3>
        <div className="text-xs text-vs-mute">
          No exams take attendance. Set <b>Attendance</b> on Admin → Assignments to <b>Before exam</b> (invigilator allows
          entry) or <b>During exam</b> (students start at once; only students marked Present are counted).
        </div>
      </div>
    )
  }

  const chip = (s: Status | 'all', text: string) => (
    <button key={s} className={`px-2 py-0.5 rounded text-xs border ${show === s ? 'border-vs-accent text-vs-text' : 'border-vs-border text-vs-mute'}`}
      onClick={() => setShow(s)}>{text}</button>
  )
  const notMarked = rows.filter(r => statusOf(r) === 'unmarked' || statusOf(r) === 'waiting')
  const examStarted = current[0] ? Date.now() >= new Date(current[0].starts_at).getTime() : false

  return (
    <div className={!during && counts.waiting ? 'rounded border border-amber-500/50 bg-amber-500/5 p-3 space-y-3' : 'space-y-3'}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold mr-2">Attendance</h3>
        <select className="input w-auto text-sm" value={key} onChange={e => { setKey(e.target.value); setShow('all') }}>
          {groups.map(([k, g]) => (
            <option key={k} value={k}>
              {g[0].project?.title ?? 'Exam'} · {new Date(g[0].starts_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
              {' · '}{attendanceModeOf(g[0]) === 'during' ? 'during exam' : 'entry gate'}
            </option>
          ))}
        </select>
        <button className="btn-ghost text-xs" onClick={() => void loadExams()}>Refresh list</button>
        <div className="flex-1" />
        <button className="btn-ghost text-xs" onClick={exportCsv} disabled={!rows.length}>Download CSV</button>
      </div>

      <div className="text-xs text-vs-mute">
        {during
          ? <>Attendance <b>during the exam</b>: students start at once. Walk round (check name and UID on screen against the ID card) or call names, and mark each student. <b>Only students marked Present are counted</b>; not marked by the end = not counted. Work is always saved, so a mark can be corrected later.</>
          : <>Attendance <b>before the exam</b>: a student can open the exam only after being marked Present.</>}
      </div>

      {locked && (
        <div className="text-xs text-amber-300">Results for this exam are released, so attendance is locked. Hide results on Admin → Assignments to change it.</div>
      )}

      {/* Totals: always visible */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {([
          ['Total', rows.length, 'text-vs-text'],
          ['Not marked', counts.unmarked + counts.waiting, 'text-amber-300'],
          ['Present', counts.present, 'text-emerald-300'],
          ['Absent', counts.absent, 'text-red-300'],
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
        <input className="input w-auto text-xs ml-auto" placeholder="Search name, UID, email" value={filter} onChange={e => setFilter(e.target.value)} />
      </div>

      {!during && counts.waiting > 0 && (
        <div className="text-xs text-amber-300">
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
          <button className="btn-ghost text-xs text-red-400" disabled={busy !== null || locked || !notMarked.length || !examStarted}
            title={examStarted ? '' : 'Available once the exam has started'}
            onClick={() => void markMany(notMarked, 'absent', 'Mark everyone still not marked ABSENT. Their submissions will not be counted')}>
            Mark everyone left absent ({notMarked.length})
          </button>
        ) : (
          <button className="btn-ghost text-xs text-red-400" disabled={busy !== null || !counts.unmarked}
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
              const rk = `${r.assignmentId}|${r.email}`
              const triedAfterAbsent = !during && s === 'absent' && r.att?.last_attempt_at && r.att.marked_at
                && r.att.last_attempt_at > r.att.marked_at
              const by = r.att?.marked_by && markers[r.att.marked_by] ? ` by ${markers[r.att.marked_by]}` : ''
              return (
                <tr key={rk} className={`border-t border-vs-border ${s === 'waiting' ? 'bg-amber-500/10' : ''}`}>
                  <td className="p-2 font-mono text-xs">{r.person.uid ?? '—'}</td>
                  <td className="p-2">
                    <div>{r.person.name ?? <span className="text-vs-mute">(no name)</span>}</div>
                    <div className="text-xs text-vs-mute font-mono">{r.email}</div>
                  </td>
                  <td className="p-2 text-xs">
                    {s === 'waiting' && <span className="text-amber-300">✋ Waiting · {r.att?.requested_at ? ago(r.att.requested_at) : ''}{r.att?.ip ? ` · IP ${r.att.ip}` : ''}</span>}
                    {s === 'unmarked' && <span className="text-amber-300/80">Not marked{during ? ' · not counted yet' : ''}</span>}
                    {s === 'present' && <span className="text-emerald-300">Present · {during ? 'counted' : 'allowed'} {time(r.att?.marked_at ?? null)}{by}</span>}
                    {s === 'absent' && <span className="text-red-300">Absent{during ? ' · not counted' : ''} · {time(r.att?.marked_at ?? null)}{by}</span>}
                    {triedAfterAbsent && <div className="text-red-300">Tried to open the exam {ago(r.att!.last_attempt_at!)}{r.att?.ip ? ` · IP ${r.att.ip}` : ''}</div>}
                  </td>
                  <td className="p-2 text-xs text-vs-mute">
                    {r.submittedAt
                      ? <div className="text-emerald-300/80">Submitted {time(r.submittedAt)}</div>
                      : r.att?.requested_at
                        ? <div>Opened {time(r.att.requested_at)}</div>
                        : <div>Not opened</div>}
                    {s !== 'waiting' && r.att?.ip && r.att.requested_at && <div>IP {r.att.ip}</div>}
                  </td>
                  <td className="p-2 text-right whitespace-nowrap">
                    {s !== 'present' && (
                      <button className="btn text-xs" disabled={busy !== null || locked} onClick={() => void mark(r, 'present')}>
                        {during ? 'Present' : 'Allow'}
                      </button>
                    )}
                    {s !== 'absent' && (
                      <button className="btn-ghost text-xs text-red-400 ml-1" disabled={busy !== null || locked} onClick={() => void mark(r, 'absent')}>Absent</button>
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
