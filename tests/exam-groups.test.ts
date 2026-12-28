// Exams with sets: who gets which set, and several questions shown as one exam.
import { describe, expect, it } from 'vitest'
import { fullTitle, setsOf, shareOut, sittings, type MyQuestion } from '../src/lib/exams'
import { groupTests, type AssignmentRow } from '../src/lib/testGroups'

const q = (exam_set: string, question_no: number) => ({ id: `${exam_set}${question_no}`, title: `T${question_no}`, exam_id: 'x', exam_set, question_no })

describe('sharing sets out', () => {
  const people = Array.from({ length: 13 }, (_, i) => `s${i}@x.test`)
  const count = (m: Map<string, string>) => [...new Set(m.values())].sort().map(s => [...m.values()].filter(v => v === s).length)

  it('gives everyone one set, evenly, neighbours a different one', () => {
    const m = shareOut(people, ['A', 'B', 'C', 'D', 'E'])
    expect(m.size).toBe(13)
    expect(count(m)).toEqual([3, 3, 3, 2, 2])
    expect(people.slice(1).every((p, i) => m.get(p) !== m.get(people[i]))).toBe(true)
  })
  it('nobody loses the set they have, and the others fill up the smaller sets', () => {
    const m = shareOut(people, ['A', 'B'], new Map(people.slice(0, 6).map(p => [p, 'B'])))
    expect(people.slice(0, 6).every(p => m.get(p) === 'B')).toBe(true)
    expect(count(m)).toEqual([7, 6])
  })
  it('gives nothing when the exam has no sets', () => expect(shareOut(people, []).size).toBe(0))
})

it('orders sets and questions by letter and number', () => {
  const m = setsOf([q('B', 2), q('A', 10), q('A', 2), q('B', 1), { ...q('A', 1), exam_id: 'other' }], 'x')
  expect([...m].map(([s, l]) => [s, l.map(x => x.question_no)])).toEqual([['A', [2, 10]], ['B', [1, 2]]])
  expect(fullTitle({ ...q('D', 2), exam: { title: 'JU End Sem' } })).toBe('JU End Sem · Set D · Q2 · T2')
  expect(fullTitle({ title: 'Alone' })).toBe('Alone')
})

describe('one entry per exam', () => {
  const at = (h: number) => new Date(Date.UTC(2026, 11, 29, h)).toISOString()
  const mine = (id: string, n: number): MyQuestion => ({ assignment_id: id, exam_id: 'x', exam_title: 'Testing exam', exam_set: 'A', question_no: n })
  const a = (id: string, from = 9) => ({ id, starts_at: at(from), ends_at: at(from + 1), seb_config_id: null })

  it('for a student: questions in order, single tests and other times stay apart', () => {
    const s = sittings([a('q2'), a('single'), a('q1'), a('later', 12)], [mine('q1', 1), mine('q2', 2), mine('later', 3)])
    expect(s.map(x => [x.exam?.title ?? null, x.rows.map(r => r.id)])).toEqual([
      ['Testing exam', ['q1', 'q2']], [null, ['single']], ['Testing exam', ['later']]])
  })

  it('for a teacher: one test, each student once with their set', () => {
    const row = (email: string, set: string, n: number) => ({
      ...a(`${email}${n}`), project_id: `${set}${n}`, assignee_email: email, is_public: false,
      project: { title: `T${n}`, project_type: 'html', category: 'Assignments', exam_id: 'x', exam_set: set, question_no: n, exam: { title: 'Testing exam' } },
    }) as unknown as AssignmentRow
    const g = groupTests([row('b@x', 'A', 2), row('a@x', 'B', 1), row('b@x', 'A', 1), row('a@x', 'B', 2)], Date.UTC(2026, 11, 29, 9, 30))
    expect(g).toHaveLength(1)
    expect([g[0].id, g[0].title, g[0].sets, g[0].status]).toEqual(['x', 'Testing exam', ['A', 'B'], 'live'])
    expect(g[0].people.map(p => [p.email, p.set, p.rows.map(r => r.project.question_no)])).toEqual([['b@x', 'A', [1, 2]], ['a@x', 'B', [1, 2]]])
  })
})
