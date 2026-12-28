import type { Assignment, Project } from './types'

// The database keeps one row per student. A teacher thinks in tests: "Set A,
// Monday, 42 students". This puts the rows back together: one test is one
// project on one day, however many students or time slots it has.

export type AssignmentRow = Assignment & { project: Pick<Project, 'title' | 'project_type' | 'category'> }
export type TestStatus = 'live' | 'upcoming' | 'finished'
export interface Slot { startsAt: string; endsAt: string; rows: AssignmentRow[] }
export interface TestGroup {
  key: string
  projectId: string
  project: AssignmentRow['project']
  /** Local day it opens, e.g. "2026-12-28". */
  day: string
  rows: AssignmentRow[]
  /** The different times, the one most students have first. */
  slots: Slot[]
  startsAt: string
  endsAt: string
  status: TestStatus
}

const time = (iso: string) => new Date(iso).getTime()

export function localDay(at: string | number | Date): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Newest first: the latest opening time on top, the oldest test at the bottom. */
export function groupTests(rows: AssignmentRow[], now = Date.now()): TestGroup[] {
  const byKey = new Map<string, AssignmentRow[]>()
  for (const r of rows) {
    const key = `${r.project_id} ${localDay(r.starts_at)}`
    const list = byKey.get(key)
    if (list) list.push(r); else byKey.set(key, [r])
  }
  const groups = [...byKey].map(([key, list]): TestGroup => {
    const bySlot = new Map<string, Slot>()
    for (const r of list) {
      const at = `${time(r.starts_at)} ${time(r.ends_at)}`
      const slot = bySlot.get(at)
      if (slot) slot.rows.push(r); else bySlot.set(at, { startsAt: r.starts_at, endsAt: r.ends_at, rows: [r] })
    }
    const slots = [...bySlot.values()].sort((a, b) => b.rows.length - a.rows.length || time(a.startsAt) - time(b.startsAt))
    const starts = slots.map(s => s.startsAt).sort((a, b) => time(a) - time(b))
    const ends = slots.map(s => s.endsAt).sort((a, b) => time(b) - time(a))
    return {
      key, projectId: list[0].project_id, project: list[0].project, day: localDay(list[0].starts_at),
      rows: list.sort((a, b) => (a.assignee_email ?? '').localeCompare(b.assignee_email ?? '')),
      slots, startsAt: starts[0], endsAt: ends[0],
      status: slots.some(s => time(s.startsAt) <= now && now <= time(s.endsAt)) ? 'live'
        : slots.some(s => now < time(s.startsAt)) ? 'upcoming' : 'finished',
    }
  })
  return groups.sort((a, b) => time(b.startsAt) - time(a.startsAt)
    || a.project.title.localeCompare(b.project.title, undefined, { numeric: true }))
}

/** "Today", "Tomorrow", "Yesterday" or the date. */
export function dayLabel(day: string, now = Date.now()): string {
  const [y, m, d] = day.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  const text = date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const today = new Date(now)
  const away = Math.round((date.getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) / 86_400_000)
  const near = away === 0 ? 'Today' : away === 1 ? 'Tomorrow' : away === -1 ? 'Yesterday' : ''
  return near ? `${near} · ${text}` : text
}
