// Admin pages: one test instead of a row per student, and safe regrading.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dayLabel, groupTests, localDay, type AssignmentRow } from '../src/lib/testGroups'
import { matches } from '../src/pages/admin/Students'

const h = vi.hoisted(() => ({ grades: new Map<string, Record<string, unknown>>(), grade: vi.fn(), failRead: false, v: 0 }))
vi.mock('../src/lib/aiGrade', () => ({ gradeSubmission: h.grade }))
vi.mock('../src/lib/supabase', () => ({ supabase: { from: () => {
  const where: [string, unknown][] = []
  let patch: Record<string, unknown> | null = null
  const run = async () => {
    if (h.failRead) return { data: null, error: { message: 'down', code: '42501' } }
    const found = [...h.grades.values()].filter(g => where.every(([k, v]) => (Array.isArray(v) ? v.includes(g[k]) : g[k] === v)))
    if (patch) for (const g of found) Object.assign(g, patch)
    return { data: found.map(g => ({ ...g })), error: null }
  }
  const q = {
    select: () => q, update: (p: Record<string, unknown>) => { patch = p; return q },
    in: (k: string, v: unknown) => { where.push([k, v]); return q }, eq: (k: string, v: unknown) => { where.push([k, v]); return q },
    maybeSingle: async () => ({ data: (await run()).data?.[0] ?? null, error: null }),
    then: (ok: (r: unknown) => unknown, no: (e: unknown) => unknown) => run().then(ok, no),
  }
  return q
} } }))
import { gradingNow, resetGrading, startGrading, stopGrading, undoRegrade } from '../src/lib/gradingRun'

const NOW = new Date(2026, 11, 28, 12, 0).getTime()
const HOUR = 3_600_000
let n = 0
const row = (title: string, startH: number, endH: number, o: Partial<AssignmentRow> = {}): AssignmentRow => ({
  id: `a${n++}`, project_id: title, assignee_email: `s${n}@x.test`, is_public: false, created_at: '',
  starts_at: new Date(NOW + startH * HOUR).toISOString(), ends_at: new Date(NOW + endH * HOUR).toISOString(),
  project: { title, project_type: 'html', category: 'Assignments' }, ...o,
})

describe('assigned tests', () => {
  it('shows one test per project and day, newest first', () => {
    const rows = [row('Old', -200, -198), row('Q10', -1, 1), row('Q2', -1, 1), row('Next', 24, 25), row('Old', -200, -198), row('Q2', -1, 2)]
    const g = groupTests(rows, NOW)
    expect(g.map(t => [t.project.title, t.rows.length, t.status])).toEqual([
      ['Next', 1, 'upcoming'], ['Q2', 2, 'live'], ['Q10', 1, 'live'], ['Old', 2, 'finished']])
    expect(g.flatMap(t => t.rows)).toHaveLength(rows.length) // nobody is lost
  })

  it('keeps the same project on two days apart, and puts the usual time first', () => {
    const g = groupTests([row('A', 0, 1), row('A', 0, 2), row('A', 0, 1), row('A', -72, -71)], NOW)
    expect(g).toHaveLength(2)
    expect(g[0].slots.map(s => s.rows.length)).toEqual([2, 1])
    expect(new Date(g[0].endsAt).getTime()).toBe(NOW + 2 * HOUR)
  })

  it('names the near days', () => {
    expect(dayLabel(localDay(NOW), NOW)).toMatch(/^Today/)
    expect(dayLabel(localDay(NOW + 24 * HOUR), NOW)).toMatch(/^Tomorrow/)
    expect(dayLabel(localDay(NOW - 24 * HOUR), NOW)).toMatch(/^Yesterday/)
    expect(dayLabel(localDay(NOW - 72 * HOUR), NOW)).not.toMatch(/day ·/)
  })
})

describe('regrading', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} })
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    resetGrading()
    h.failRead = false
    h.grade.mockReset()
    h.grades.clear()
    for (const id of ['s1', 's2', 's3']) h.grades.set(id, { id: `e-${id}`, submission_id: id, total: 5, max_total: 30, feedback: 'old', updated_at: 't0' })
    h.grade.mockImplementation(async ({ submissionId }: { submissionId: string }) => {
      Object.assign(h.grades.get(submissionId)!, { total: 9, feedback: 'new', updated_at: `t${++h.v}` })
      return { total: 9, max_total: 30, scores: {}, feedback_by_criterion: {} }
    })
  })
  const targets = ['s1', 's2', 's3'].map(id => ({ id, label: id }))
  const go = async (o: Partial<Parameters<typeof startGrading>[0]> = {}) => {
    const p = startGrading({ targets, instructions: '', gradedBy: 'me', regrade: true, ...o })
    await vi.runAllTimersAsync()
    await p
  }

  it('grades everyone again, and puts the old grades back on request', async () => {
    await go()
    expect(gradingNow()).toMatchObject({ running: false, done: 3, failed: 0, undoable: 3 })
    expect(h.grade.mock.calls.every(([o]) => o.force === true)).toBe(true)
    Object.assign(h.grades.get('s2')!, { total: 20, updated_at: 'by hand' }) // corrected after the regrade
    await undoRegrade()
    expect([...h.grades.values()].map(g => [g.total, g.feedback])).toEqual([[5, 'old'], [20, 'new'], [5, 'old']])
  })

  it('regrades nothing when the old grades cannot be copied first', async () => {
    h.failRead = true
    await go()
    expect(h.grade).not.toHaveBeenCalled()
    expect(gradingNow().note).toContain('nothing was regraded')
  })

  it('a failure keeps the old grade and does not stop the others', async () => {
    h.grade.mockRejectedValueOnce(new Error('unusable answer'))
    await go()
    expect(gradingNow()).toMatchObject({ done: 2, failed: 1, undoable: 2 })
    expect(h.grades.get('s1')).toMatchObject({ total: 5 })
  })

  it('stops for all when grading is switched off, and when asked to', async () => {
    h.grade.mockRejectedValueOnce(Object.assign(new Error('switched off'), { status: 503 }))
    await go()
    expect(h.grade).toHaveBeenCalledTimes(1)
    expect(gradingNow().note).toBe('switched off')
    const p = startGrading({ targets, instructions: '', gradedBy: null })
    await vi.advanceTimersByTimeAsync(1000)
    stopGrading()
    await vi.advanceTimersByTimeAsync(1000)
    await p
    expect(gradingNow()).toMatchObject({ running: false, done: 1 })
  })

  it('waits when Gemini asks to slow down, then goes on', async () => {
    h.grade.mockRejectedValueOnce(Object.assign(new Error('slow down'), { status: 429, retryAfterMs: 30_000 }))
    await go()
    expect(gradingNow()).toMatchObject({ done: 3, failed: 0 })
    expect(h.grade).toHaveBeenCalledTimes(4)
  })

  it('never writes for the next person after a sign-out', async () => {
    const p = startGrading({ targets, instructions: '', gradedBy: 'me', regrade: true })
    await vi.advanceTimersByTimeAsync(1000)
    resetGrading()
    await vi.runAllTimersAsync()
    await p
    expect(h.grade).toHaveBeenCalledTimes(1)
    expect(gradingNow()).toMatchObject({ total: 0, undoable: 0 })
  })
})

it('finds a student by any mix of name, email, UID and campus', () => {
  const s = { id: '1', email: 'asha.k@x.test', full_name: 'Asha Kumar', uid: 'JU-042', campus: 'JU' as const, semester: '1', section: 'B' }
  for (const q of ['', 'asha', 'KUMAR asha', 'ju-042', 'asha ju', 'section b', ' x.test ']) expect(matches(s, q), q).toBe(true)
  for (const q of ['asha rgib', 'ashaa', 'section c']) expect(matches(s, q), q).toBe(false)
})
