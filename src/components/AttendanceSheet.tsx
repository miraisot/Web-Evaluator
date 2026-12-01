import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'

// Manual attendance for exams that need the invigilator to allow entry
// (assignments.require_admission). Marking a student Present is what lets
// them into the exam; Absent keeps them out (and ends an open session).
// Students who open the exam before being marked show up as "Waiting".
// Polls every 5 s so a raised hand appears quickly.

interface ExamRow {
  id: string
  project_id: string
  assignee_email: string | null
  is_public: boolean
  starts_at: string
  ends_at: string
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
}

type Status = 'waiting' | 'unmarked' | 'present' | 'absent'
const statusOf = (r: SheetRow): Status => r.att?.status ?? 'unmarked'
const ORDER: Record<Status, number> = { waiting: 0, unmarked: 1, absent: 2, present: 3 }

const chunks = <T,>(xs: T[], n = 100) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '')
const ago = (iso: string) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  return s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ago`
}
const groupKey = (a: ExamRow) => `${a.project_id}|${a.starts_at}|${a.ends_at}`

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

export default function AttendanceSheet() {
  const [exams, setExams] = useState<ExamRow[]>([])
  const [key, setKey] = useState('')
  const [att, setAtt] = useState<AttendanceRow[]>([])
  const [people, setPeople] = useState<Record<string, Person>>({})
  const [markers, setMarkers] = useState<Record<string, string>>({})
  const [filter, setFilter] = useState('')
  const [show, setShow] = useState<Status | 'all'>('all')
  const [busy, setBusy] = useState<string | null>(null)

  // Exams that need admission and haven't been over for more than a day.
  async function loadExams() {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString()
    const { data } = await supabase.from('assignments')
      .select('id, project_id, assignee_email, is_public, starts_at, ends_at, project:projects(title)')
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

  async function loadAttendance() {
    if (!ids.length) { setAtt([]); return }
    const parts = await Promise.all(chunks(ids).map(c =>
      supabase.from('exam_attendance').select('*').in('assignment_id', c)))
    setAtt(parts.flatMap(p => (p.data as AttendanceRow[]) || []))
  }
  useEffect(() => {
    void loadAttendance()
    const t = setInterval(loadAttendance, 5000)
    return () => clearInterval(t)
  }, [ids])

  // Rows: every assigned student, plus anyone who opened a public exam.
  const rows: SheetRow[] = useMemo(() => {
    const byKey = new Map(att.map(r => [`${r.assignment_id}|${r.email}`, r]))
    const out: SheetRow[] = []
    const seen = new Set<string>()
    for (const a of current) {
      if (a.is_public || !a.assignee_email) continue
      const email = a.assignee_email.toLowerCase()
      seen.add(`${a.id}|${email}`)
      out.push({ assignmentId: a.id, email, person: people[email] ?? { name: null, uid: null }, att: byKey.get(`${a.id}|${email}`) ?? null })
    }
    for (const r of att) {
      if (seen.has(`${r.assignment_id}|${r.email}`)) continue
      out.push({ assignmentId: r.assignment_id, email: r.email, person: people[r.email] ?? { name: null, uid: null }, att: r })
    }
    return out.sort((x, y) => ORDER[statusOf(x)] - ORDER[statusOf(y)]
      || (statusOf(x) === 'waiting' ? (x.att?.requested_at ?? '').localeCompare(y.att?.requested_at ?? '') : 0)
      || (x.person.uid ?? x.email).localeCompare(y.person.uid ?? y.email, undefined, { numeric: true }))
  }, [current, att, people])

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
    if (ask && status === 'absent' && statusOf(r) === 'present'
      && !confirm(`Mark ${r.email} absent? If they are already in the exam they are locked out at once and can't save.`)) return
    if (ask && status === null && !confirm(`Clear the mark for ${r.email}? If they were present they are locked out until marked again.`)) return
    setBusy(`${r.assignmentId}|${r.email}`)
    const { data, error } = await supabase.rpc('set_exam_attendance', { p_assignment: r.assignmentId, p_email: r.email, p_status: status })
    setBusy(null)
    if (error) { alert(error.message); return }
    if (!(data as { ok: boolean }).ok) alert(`Could not update ${r.email}: ${(data as { reason?: string }).reason}`)
    void loadAttendance()
  }

  async function markMany(list: SheetRow[], status: 'present' | 'absent', what: string) {
    if (!list.length) return
    if (!confirm(`${what} (${list.length})?`)) return
    setBusy('bulk')
    for (const r of list) {
      const { error } = await supabase.rpc('set_exam_attendance', { p_assignment: r.assignmentId, p_email: r.email, p_status: status })
      if (error) { alert(`Stopped at ${r.email}: ${error.message}`); break }
    }
    setBusy(null)
    void loadAttendance()
  }

  const counts = useMemo(() => {
    const c: Record<Status, number> = { waiting: 0, unmarked: 0, present: 0, absent: 0 }
    for (const r of rows) c[statusOf(r)]++
    return c
  }, [rows])

  const q = filter.trim().toLowerCase()
  const shown = rows.filter(r => (show === 'all' || statusOf(r) === show)
    && (!q || r.email.includes(q) || (r.person.name ?? '').toLowerCase().includes(q) || (r.person.uid ?? '').toLowerCase().includes(q)))

  const title = current[0]?.project?.title ?? 'exam'
  function exportCsv() {
    const header = ['UID', 'Name', 'Email', 'Attendance', 'Opened exam at', 'Marked at', 'Marked by', 'IP']
    const label: Record<Status, string> = { waiting: 'Not marked (waiting)', unmarked: 'Not marked', present: 'Present', absent: 'Absent' }
    const data = [...rows]
      .sort((x, y) => (x.person.uid ?? x.email).localeCompare(y.person.uid ?? y.email, undefined, { numeric: true }))
      .map(r => [
        r.person.uid ?? '', r.person.name ?? '', r.email, label[statusOf(r)],
        r.att?.requested_at ? new Date(r.att.requested_at).toLocaleString() : '',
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
          No exams need the invigilator to allow entry. Tick <b>Invigilator must allow entry</b> on Admin → Assignments
          to lock an exam until students are marked present here.
        </div>
      </div>
    )
  }

  const chip = (s: Status | 'all', text: string) => (
    <button key={s} className={`px-2 py-0.5 rounded text-xs border ${show === s ? 'border-vs-accent text-vs-text' : 'border-vs-border text-vs-mute'}`}
      onClick={() => setShow(s)}>{text}</button>
  )

  return (
    <div className={counts.waiting ? 'rounded border border-amber-500/50 bg-amber-500/5 p-3 space-y-3' : 'space-y-3'}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold mr-2">Attendance</h3>
        <select className="input w-auto text-sm" value={key} onChange={e => { setKey(e.target.value); setShow('all') }}>
          {groups.map(([k, g]) => (
            <option key={k} value={k}>
              {g[0].project?.title ?? 'Exam'} · {new Date(g[0].starts_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
            </option>
          ))}
        </select>
        <button className="btn-ghost text-xs" onClick={() => void loadExams()}>Refresh list</button>
        <div className="flex-1" />
        <button className="btn-ghost text-xs" onClick={exportCsv} disabled={!rows.length}>Download CSV</button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {chip('all', `All ${rows.length}`)}
        {chip('waiting', `Waiting ${counts.waiting}`)}
        {chip('unmarked', `Not marked ${counts.unmarked}`)}
        {chip('present', `Present ${counts.present}`)}
        {chip('absent', `Absent ${counts.absent}`)}
        <input className="input w-auto text-xs ml-auto" placeholder="Search name, UID, email" value={filter} onChange={e => setFilter(e.target.value)} />
      </div>

      {counts.waiting > 0 && (
        <div className="text-xs text-amber-300">
          {counts.waiting} student(s) waiting. Check each one is in the room before allowing them in.
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button className="btn-ghost text-xs" disabled={busy !== null || !counts.waiting}
          onClick={() => void markMany(rows.filter(r => statusOf(r) === 'waiting'), 'present', 'Allow everyone who is waiting')}>
          Allow all waiting ({counts.waiting})
        </button>
        <button className="btn-ghost text-xs text-red-400" disabled={busy !== null || !counts.unmarked}
          onClick={() => void markMany(rows.filter(r => statusOf(r) === 'unmarked'), 'absent', 'Mark everyone not marked (and not waiting) absent')}>
          Mark not-marked absent ({counts.unmarked})
        </button>
      </div>

      <div className="max-h-[60vh] overflow-auto border border-vs-border rounded">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-vs-panel text-xs text-vs-mute">
            <tr>
              <th className="text-left p-2">UID</th>
              <th className="text-left p-2">Student</th>
              <th className="text-left p-2">Status</th>
              <th className="text-right p-2">Mark</th>
            </tr>
          </thead>
          <tbody>
            {shown.map(r => {
              const s = statusOf(r)
              const rk = `${r.assignmentId}|${r.email}`
              const triedAfterAbsent = s === 'absent' && r.att?.last_attempt_at && r.att.marked_at
                && r.att.last_attempt_at > r.att.marked_at
              return (
                <tr key={rk} className={`border-t border-vs-border ${s === 'waiting' ? 'bg-amber-500/10' : ''}`}>
                  <td className="p-2 font-mono text-xs">{r.person.uid ?? '—'}</td>
                  <td className="p-2">
                    <div>{r.person.name ?? <span className="text-vs-mute">(no name)</span>}</div>
                    <div className="text-xs text-vs-mute font-mono">{r.email}</div>
                  </td>
                  <td className="p-2 text-xs">
                    {s === 'waiting' && <span className="text-amber-300">✋ Waiting · {r.att?.requested_at ? ago(r.att.requested_at) : ''}{r.att?.ip ? ` · IP ${r.att.ip}` : ''}</span>}
                    {s === 'unmarked' && <span className="text-vs-mute">Not marked</span>}
                    {s === 'present' && <span className="text-emerald-300">Present · allowed {time(r.att?.marked_at ?? null)}{r.att?.marked_by && markers[r.att.marked_by] ? ` by ${markers[r.att.marked_by]}` : ''}</span>}
                    {s === 'absent' && <span className="text-red-300">Absent · {time(r.att?.marked_at ?? null)}</span>}
                    {triedAfterAbsent && <div className="text-red-300">Tried to open the exam {ago(r.att!.last_attempt_at!)}{r.att?.ip ? ` · IP ${r.att.ip}` : ''}</div>}
                  </td>
                  <td className="p-2 text-right whitespace-nowrap">
                    {s !== 'present' && (
                      <button className="btn text-xs" disabled={busy !== null} onClick={() => void mark(r, 'present')}>Allow</button>
                    )}
                    {s !== 'absent' && (
                      <button className="btn-ghost text-xs text-red-400 ml-1" disabled={busy !== null} onClick={() => void mark(r, 'absent')}>Absent</button>
                    )}
                    {(s === 'present' || s === 'absent') && (
                      <button className="btn-ghost text-xs ml-1" disabled={busy !== null} onClick={() => void mark(r, null)}>Clear</button>
                    )}
                    {busy === rk && <span className="ml-1 text-xs text-vs-mute">…</span>}
                  </td>
                </tr>
              )
            })}
            {!shown.length && (
              <tr><td colSpan={4} className="p-3 text-xs text-vs-mute">No students{show !== 'all' || q ? ' match' : ''}.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
