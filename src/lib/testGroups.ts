import type { Assignment, Project } from './types'
import type { Place } from './exams'

// The database keeps one row per student. A teacher thinks in tests: "Set A,
// Monday, 42 students". This puts the rows back together: one test is one
// project on one day, however many students or time slots it has. An exam with
// sets is one test too: a student has a row there for each question of their set.

export type AssignmentRow = Assignment & { project: Pick<Project, 'title' | 'project_type' | 'category'> & Place & { exam?: { title: string } | null } }
/** The exam's name for one of its questions, otherwise the project's. */
export const testTitle = (r: AssignmentRow) => r.project.exam?.title ?? r.project.title
export const testId = (r: AssignmentRow) => (r.project.exam ? r.project.exam_id! : r.project_id)
/** One student in a test (email null = everyone), with all their rows. */
export interface Person { key: string; email: string | null; set: string | null; rows: AssignmentRow[] }

export function peopleOf(rows: AssignmentRow[]): Person[] {
  const out = new Map<string, Person>()
  for (const r of rows) {
    const key = r.project.exam ? `${testId(r)} ${r.assignee_email?.toLowerCase() ?? '*'} ${r.project.exam_set}` : r.id
    const p = out.get(key)
    if (p) p.rows.push(r)
    else out.set(key, { key, email: r.is_public ? null : r.assignee_email, set: r.project.exam ? r.project.exam_set ?? null : null, rows: [r] })
  }
  return [...out.values()]
}
export type TestStatus = 'live' | 'upcoming' | 'finished'
export interface Slot { startsAt: string; endsAt: string; rows: AssignmentRow[] }
export interface TestGroup {
  key: string
  /** The project, or the exam with sets. */
  id: string
  title: string
  /** The sets given out, e.g. ["A", "B"]. Empty outside an exam. */
  sets: string[]
  people: Person[]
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
    const key = `${testId(r)} ${localDay(r.starts_at)}`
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
    const rows = list.sort((a, b) => (a.project.exam_set ?? '').localeCompare(b.project.exam_set ?? '')
      || (a.assignee_email ?? '').localeCompare(b.assignee_email ?? '') || (a.project.question_no ?? 0) - (b.project.question_no ?? 0))
    const people = peopleOf(rows)
    return {
      key, id: testId(list[0]), title: testTitle(list[0]), project: list[0].project, day: localDay(list[0].starts_at),
      sets: [...new Set(people.flatMap(p => p.set ?? []))], people, rows,
      slots, startsAt: starts[0], endsAt: ends[0],
      status: slots.some(s => time(s.startsAt) <= now && now <= time(s.endsAt)) ? 'live'
        : slots.some(s => now < time(s.startsAt)) ? 'upcoming' : 'finished',
    }
  })
  return groups.sort((a, b) => time(b.startsAt) - time(a.startsAt)
    || a.title.localeCompare(b.title, undefined, { numeric: true }))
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
