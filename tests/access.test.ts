// Who can read and change what, checked against the real schema.sql.
import { beforeAll, describe, expect, it } from 'vitest'
import { addAssignment, addProject, addUser, as, freshDb, type Db } from './db'

let db: Db
let asha: string, bela: string, admin: string
const DENIED = /row-level security|permission denied/

beforeAll(async () => {
  db = await freshDb()
  asha = await addUser(db, 'asha@example.com', { full_name: 'Asha', uid: 'U1' })
  bela = await addUser(db, 'bela@example.com', { full_name: 'Bela', uid: 'U2' })
  admin = await addUser(db, 'admin@example.com', {}, true)
})

const submit = (uid: string, assignment: string, extra: Record<string, unknown> = {}) => as(db, uid, async tx => {
  const cols = { assignment_id: assignment, student_id: uid, files: { 'index.html': '<h1>hi</h1>' }, ...extra }
  const keys = Object.keys(cols)
  const { rows } = await tx.query<{ id: string; submitted_at: Date; auto_collected: boolean }>(
    `insert into public.submissions (${keys.join(', ')}) values (${keys.map((_, i) => `$${i + 1}`).join(', ')})
     returning id, submitted_at, auto_collected`, Object.values(cols))
  return rows[0]
})

describe('sign-up and roles', () => {
  it('creates a student profile from the sign-up form, whatever role it asks for', async () => {
    const id = await addUser(db, 'Mixed.Case@Example.com', { full_name: 'M', uid: 'U9', role: 'admin' })
    const { rows } = await db.query('select email, role, uid from public.profiles where id = $1', [id])
    expect(rows).toEqual([{ email: 'mixed.case@example.com', role: 'student', uid: 'U9' }])
  })

  it('shows a student only their own profile, and an admin every profile', async () => {
    expect((await as(db, asha, tx => tx.query('select id from public.profiles'))).rows).toEqual([{ id: asha }])
    expect((await as(db, admin, tx => tx.query('select id from public.profiles'))).rows.length).toBeGreaterThan(2)
    await expect(as(db, null, tx => tx.query('select id from public.profiles'))).rejects.toThrow(DENIED)
  })

  it.each([
    ['role', 'admin'], ['email', 'nisha@example.com'], ['email', 'BELA@example.com'], ['uid', 'U2'], ['batch', '2025'],
  ])('does not let a student change their own %s to %s', async (column, value) => {
    const res = await as(db, asha, tx => tx.query(`update public.profiles set ${column} = $1 where id = $2 returning id`, [value, asha]))
    expect(res.rows).toEqual([])
    const { rows } = await db.query('select email, role, uid, batch from public.profiles where id = $1', [asha])
    expect(rows).toEqual([{ email: 'asha@example.com', role: 'student', uid: 'U1', batch: null }])
  })

  it('still lets an admin correct a student profile', async () => {
    const res = await as(db, admin, tx => tx.query("update public.profiles set section = 'B' where id = $1 returning section", [asha]))
    expect(res.rows).toEqual([{ section: 'B' }])
  })
})

describe('exams', () => {
  it('hides an exam from everyone it is not assigned to, and before it opens', async () => {
    const mine = await addProject(db, { title: 'Mine' })
    const later = await addProject(db, { title: 'Later' })
    await addAssignment(db, mine, 'asha@example.com')
    await addAssignment(db, later, 'asha@example.com', [30, 90])
    const titles = (uid: string) => as(db, uid, tx => tx.query<{ title: string }>(
      "select title from public.projects where title in ('Mine', 'Later')")).then(r => r.rows.map(x => x.title))
    expect(await titles(asha)).toEqual(['Mine'])
    expect(await titles(bela)).toEqual([])
  })

  it('refuses student writes to admin tables and admin-only functions', async () => {
    const p = await addProject(db)
    await expect(as(db, asha, tx => tx.query("insert into public.projects (title) values ('x')"))).rejects.toThrow(DENIED)
    await expect(as(db, asha, tx => tx.query("insert into public.student_roster (email, batch) values ('x', '2025')"))).rejects.toThrow(DENIED)
    await expect(as(db, asha, tx => tx.query('select public.regrade_quiz_project($1)', [p]))).rejects.toThrow(/admin only/)
    await expect(as(db, asha, tx => tx.query("select public.set_exam_attendance($1, 'a', 'present')", [p]))).rejects.toThrow(/not allowed/)
    await expect(as(db, asha, tx => tx.query("select public.take_rate_limit('x', 1, 1)"))).rejects.toThrow(DENIED)
    expect((await as(db, asha, tx => tx.query('select * from public.quiz_answer_keys'))).rows).toEqual([])
  })

  it('keeps an entry-gate exam locked until the student is marked present', async () => {
    const p = await addProject(db, { title: 'Gated' })
    const a = await addAssignment(db, p, 'asha@example.com', [-5, 60], { require_admission: true })
    const see = () => as(db, asha, tx => tx.query("select 1 from public.projects where title = 'Gated'")).then(r => r.rows.length)
    expect(await see()).toBe(0)
    await expect(submit(asha, a)).rejects.toThrow(DENIED)
    await as(db, admin, tx => tx.query("select public.set_exam_attendance($1, 'asha@example.com', 'present')", [a]))
    expect(await see()).toBe(1)
    await submit(asha, a)
  })
})

describe('submissions', () => {
  it('takes one per student, only in the window, only as yourself', async () => {
    const p = await addProject(db)
    const open = await addAssignment(db, p, 'asha@example.com')
    const closed = await addAssignment(db, await addProject(db), 'asha@example.com', [-60, -5])
    await submit(asha, open)
    await expect(submit(asha, open)).rejects.toMatchObject({ code: '23505' })
    await expect(submit(asha, closed)).rejects.toThrow(DENIED)
    await expect(submit(bela, open)).rejects.toThrow(DENIED)
    const other = await addAssignment(db, await addProject(db), null)
    await expect(submit(bela, other, { student_id: asha })).rejects.toThrow(DENIED)
    expect((await as(db, bela, tx => tx.query('select id from public.submissions'))).rows).toEqual([])
  })

  it('stamps the arrival time itself instead of trusting the browser', async () => {
    const a = await addAssignment(db, await addProject(db), 'asha@example.com')
    const row = await submit(asha, a, { submitted_at: '2020-01-01T00:00:00Z', auto_collected: true })
    expect(Math.abs(row.submitted_at.getTime() - Date.now())).toBeLessThan(60_000)
    expect(row.auto_collected).toBe(false)
  })

  it('turns a leftover draft into a submission with the time it was last saved', async () => {
    const a = await addAssignment(db, await addProject(db), 'asha@example.com', [-90, -30])
    const saved = new Date(Date.now() - 35 * 60_000)
    await db.query('insert into public.submission_drafts (assignment_id, student_id, files, updated_at) values ($1, $2, $3, $4)',
      [a, asha, { 'index.html': 'draft' }, saved.toISOString()])
    await db.query('select public.collect_expired_drafts()')
    const { rows } = await db.query<{ submitted_at: Date; auto_collected: boolean }>(
      'select submitted_at, auto_collected from public.submissions where assignment_id = $1', [a])
    expect(rows).toEqual([{ submitted_at: saved, auto_collected: true }])
  })
})

describe('marks', () => {
  const quiz = { questions: [{ id: 'q1', type: 'single', prompt: '?', points: 2, options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }] }] }

  async function quizFor(fields: Record<string, unknown> = {}) {
    const p = await addProject(db, { project_type: 'quiz', quiz })
    await db.query("insert into public.quiz_answer_keys (project_id, answers) values ($1, $2)", [p, { q1: { correct: ['b'] } }])
    const a = await addAssignment(db, p, 'asha@example.com', [-10, 60], fields)
    const s = await submit(asha, a, { files: { q1: 'b' } })
    return { a, s: s.id }
  }
  const total = (uid: string, s: string) => as(db, uid, tx => tx.query<{ total: string }>(
    'select total from public.evaluations where submission_id = $1', [s])).then(r => r.rows.map(x => Number(x.total)))

  it('are scored on submit but hidden from the student until released', async () => {
    const { a, s } = await quizFor()
    expect(await total(admin, s)).toEqual([2])
    expect(await total(asha, s)).toEqual([])
    await as(db, admin, tx => tx.query('update public.assignments set results_released = true where id = $1', [a]))
    expect(await total(asha, s)).toEqual([2])
    expect(await total(bela, s)).toEqual([])
    await expect(as(db, asha, tx => tx.query('insert into public.evaluations (submission_id, total) values ($1, 99)', [s]))).rejects.toThrow(DENIED)
    expect((await as(db, asha, tx => tx.query('update public.evaluations set total = 99 where submission_id = $1 returning id', [s]))).rows).toEqual([])
  })

  it('stay hidden after release when the student was not marked present', async () => {
    const { a, s } = await quizFor({ require_admission: true, attendance_during: true, results_released: true })
    expect(await total(asha, s)).toEqual([])
    await db.query("insert into public.exam_attendance (assignment_id, email, status) values ($1, 'asha@example.com', 'present')", [a])
    expect(await total(asha, s)).toEqual([2])
  })
})

describe('uploads', () => {
  const upload = (uid: string, bucket: string, name: string) =>
    as(db, uid, tx => tx.query('insert into storage.objects (bucket_id, name) values ($1, $2)', [bucket, name]))

  it('lets only admins add project files', async () => {
    await expect(upload(asha, 'project-assets', 'p/logo.png')).rejects.toThrow(DENIED)
    await upload(admin, 'project-assets', 'p/logo.png')
  })

  it('takes camera stills only into your own folder, during your own exam', async () => {
    const open = await addAssignment(db, await addProject(db), 'asha@example.com')
    const closed = await addAssignment(db, await addProject(db), 'asha@example.com', [-60, -5])
    const still = `${Date.now()}-routine.jpg`
    await upload(asha, 'proctoring', `${open}/${asha}/${still}`)
    await expect(upload(asha, 'proctoring', `${open}/${bela}/${still}`)).rejects.toThrow(DENIED)
    await expect(upload(asha, 'proctoring', `${closed}/${asha}/${still}`)).rejects.toThrow(DENIED)
    await expect(upload(bela, 'proctoring', `${open}/${bela}/${still}`)).rejects.toThrow(DENIED)
    await expect(upload(asha, 'proctoring', `${open}/${asha}/page.html`)).rejects.toThrow(DENIED)
    expect((await as(db, asha, tx => tx.query("select 1 from storage.objects where bucket_id = 'proctoring'"))).rows).toEqual([])
    expect((await db.query("select file_size_limit, allowed_mime_types from storage.buckets where id = 'proctoring'")).rows)
      .toEqual([{ file_size_limit: 1048576, allowed_mime_types: ['image/jpeg'] }])
  })
})

describe('AI safeguards', () => {
  const one = async <T>(sql: string, params: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, params)).rows[0])[0]

  it('limits calls per person and window', async () => {
    const take = () => one<boolean>("select public.take_rate_limit('ai:asha', 2, 60)")
    expect([await take(), await take(), await take()]).toEqual([true, true, false])
    expect(await one("select public.take_rate_limit('ai:bela', 2, 60)")).toBe(true)
    await db.query("update public.api_rate_limits set window_start = now() - interval '61 seconds' where key = 'ai:asha'")
    expect(await take()).toBe(true)
  })

  it('pauses after five failures in a row and recovers on a success', async () => {
    const paused = () => one<number>("select public.service_paused_for('gemini')")
    const report = (ok: boolean) => db.query("select public.report_service('gemini', $1)", [ok])
    for (let i = 0; i < 4; i++) await report(false)
    expect(await paused()).toBe(0)
    await report(false)
    expect(await paused()).toBeGreaterThan(50)
    await db.query("update public.service_health set open_until = now() - interval '1 second'")
    expect(await paused()).toBe(0)
    await report(false)
    expect(await paused()).toBeGreaterThan(50)
    await report(true)
    expect(await paused()).toBe(0)
  })
})
