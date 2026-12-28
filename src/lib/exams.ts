import type { Project } from './types'

// An exam has sets (A, B, …) and each set has numbered questions. A question
// is a project with a place in an exam (projects.exam_id, exam_set,
// question_no); each student gets one set. See
// supabase/migration_4_exams_with_sets.sql.

export interface Exam { id: string; title: string; created_at: string }
export type Place = Pick<Project, 'exam_id' | 'exam_set' | 'question_no'>
export type Question = Place & Pick<Project, 'id' | 'title'>

export const SET_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
export const MAX_QUESTIONS = 100

export const setLabel = (examTitle: string, set: string | null | undefined) => `${examTitle} · Set ${set}`

/** "JU End Sem · Set A · Q1 · Book Shelf"; the plain title outside an exam. */
export function fullTitle(p: Titled | null | undefined, examTitle = p?.exam?.title): string {
  if (!p) return ''
  return p.exam_id && examTitle ? `${setLabel(examTitle, p.exam_set)} · Q${p.question_no} · ${p.title}` : p.title
}

export const byPlace = (a: Place, b: Place) =>
  (a.exam_set ?? '').localeCompare(b.exam_set ?? '') || (a.question_no ?? 0) - (b.question_no ?? 0)

/** The questions of one exam by set, in order. */
export function setsOf<T extends Place>(questions: T[], examId: string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const q of questions.filter(x => x.exam_id === examId).sort(byPlace)) out.set(q.exam_set!, [...(out.get(q.exam_set!) ?? []), q])
  return out
}

/**
 * Shares sets out evenly: each student goes to the set with the fewest
 * students, so neighbours in the list get different sets. Whoever has a set
 * already keeps it.
 */
export function shareOut(emails: string[], sets: string[], has: Map<string, string> = new Map()): Map<string, string> {
  const out = new Map<string, string>()
  const size = new Map(sets.map(s => [s, 0]))
  for (const e of emails) {
    const set = has.get(e)
    if (!set) continue
    out.set(e, set)
    size.set(set, (size.get(set) ?? 0) + 1)
  }
  for (const e of emails) {
    if (out.has(e) || !sets.length) continue
    const set = sets.reduce((a, b) => (size.get(b)! < size.get(a)! ? b : a))
    out.set(e, set)
    size.set(set, size.get(set)! + 1)
  }
  return out
}

/** One row of my_exam_questions(): where one of my assignments belongs. */
export interface MyQuestion { assignment_id: string; exam_id: string; exam_title: string; exam_set: string; question_no: number }

type Timed = { id: string; starts_at: string; ends_at: string; seb_config_id?: string | null }
export interface Sitting<T> { key: string; exam: { title: string; set: string } | null; rows: T[] }

/** A student's assignments as they should see them: the questions of one exam are one entry. Keeps the order. */
export function sittings<T extends Timed>(rows: T[], mine: MyQuestion[]): Sitting<T>[] {
  const place = new Map(mine.map(m => [m.assignment_id, m]))
  const out = new Map<string, Sitting<T>>()
  for (const r of rows) {
    const p = place.get(r.id)
    const key = p ? [p.exam_id, p.exam_set, +new Date(r.starts_at), +new Date(r.ends_at), r.seb_config_id ?? ''].join(' ') : r.id
    const s = out.get(key)
    if (s) s.rows.push(r)
    else out.set(key, { key, exam: p ? { title: p.exam_title, set: p.exam_set } : null, rows: [r] })
  }
  for (const s of out.values()) if (s.exam) s.rows.sort((a, b) => place.get(a.id)!.question_no - place.get(b.id)!.question_no)
  return [...out.values()]
}

/** What fullTitle needs of an embedded project. */
export const TITLE_SELECT = 'title, exam_id, exam_set, question_no, exam:exams(title)'
export type Titled = Place & { title: string; exam?: { title: string } | null }
