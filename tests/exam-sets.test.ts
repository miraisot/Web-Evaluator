// Exams with sets and numbered questions, checked against the real schema.sql:
// each student gets one set, and one start opens all of its questions.
import { createHash } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { addAssignment, addProject, addUser, as, freshDb, type Db } from './db'

let db: Db
let asha: string, bela: string, admin: string, exam: string
const q: Record<string, string> = {} // "A1" -> project
const DENIED = /row-level security|permission denied/

async function question(set: string, no: number, examId = exam) {
  const id = await addProject(db, { title: `Question ${set}${no}` })
  await db.query('update public.projects set exam_id = $1, exam_set = $2, question_no = $3 where id = $4', [examId, set, no, id])
  return id
}
const mine = (uid: string, assignment: string | null = null) => as(db, uid, tx => tx.query<{ assignment_id: string; exam_title: string; exam_set: string; question_no: number }>(
  'select * from public.my_exam_questions($1)', [assignment])).then(r => r.rows)
const places = (rows: { exam_set: string; question_no: number }[]) => rows.map(r => r.exam_set + r.question_no)

beforeAll(async () => {
  db = await freshDb()
  asha = await addUser(db, 'asha@example.com')
  bela = await addUser(db, 'bela@example.com')
  admin = await addUser(db, 'admin@example.com', {}, true)
  exam = (await as(db, admin, tx => tx.query<{ id: string }>("insert into public.exams (title) values ('Testing exam') returning id"))).rows[0].id
  for (const p of ['A1', 'A2', 'B1', 'B2']) q[p] = await question(p[0], Number(p[1]))
})

describe('who sees what', () => {
  it('gives each student only their own set, in question order, also before it opens', async () => {
    const later: [number, number] = [30, 90]
    const a2 = await addAssignment(db, q.A2, 'asha@example.com', later)
    const a1 = await addAssignment(db, q.A1, 'Asha@Example.com', later)
    await addAssignment(db, q.B1, 'bela@example.com', later)
    const rows = await mine(asha)
    expect(rows.map(r => r.assignment_id)).toEqual([a1, a2])
    expect(rows[0].exam_title).toBe('Testing exam')
    expect(places(await mine(bela))).toEqual(['B1'])
    // Nothing about the questions themselves.
    expect(JSON.stringify(rows)).not.toContain('Question A')
    expect((await as(db, asha, tx => tx.query('select id from public.projects'))).rows).toEqual([])
    // Someone else's assignment tells nothing.
    expect(await mine(bela, a1)).toEqual([])
    await db.query('delete from public.assignments')
  })

  it('keeps questions with other times apart, and says nothing for a single test', async () => {
    const a1 = await addAssignment(db, q.A1, 'asha@example.com', [-10, 60])
    const other = await addAssignment(db, q.A2, 'asha@example.com', [-10, 90])
    const single = await addAssignment(db, await addProject(db), 'asha@example.com', [-10, 60])
    expect((await mine(asha, a1)).map(r => r.assignment_id)).toEqual([a1])
    expect((await mine(asha, other)).map(r => r.assignment_id)).toEqual([other])
    expect(await mine(asha, single)).toEqual([])
    await db.query('delete from public.assignments')
  })

  it('is closed to students and visitors', async () => {
    expect((await as(db, asha, tx => tx.query('select * from public.exams'))).rows).toEqual([])
    await expect(as(db, asha, tx => tx.query("insert into public.exams (title) values ('x')"))).rejects.toThrow(DENIED)
    await expect(as(db, null, tx => tx.query('select * from public.my_exam_questions()'))).rejects.toThrow(DENIED)
  })

  it('refuses a question without a set or number, and keeps the questions when an exam is deleted', async () => {
    const p = await addProject(db)
    await expect(db.query('update public.projects set exam_id = $1 where id = $2', [exam, p])).rejects.toThrow('exam_question_place')
    await expect(db.query("update public.projects set exam_id = $1, exam_set = 'AB', question_no = 1 where id = $2", [exam, p])).rejects.toThrow('exam_question_place')
    const { rows: [e] } = await db.query<{ id: string }>("insert into public.exams (title) values ('Old') returning id")
    const kept = await question('A', 1, e.id)
    await db.query('delete from public.exams where id = $1', [e.id])
    expect((await db.query('select exam_id from public.projects where id = $1', [kept])).rows).toEqual([{ exam_id: null }])
  })
})

describe('Safe Exam Browser: one start for the whole exam', () => {
  const TOKEN = 't'.repeat(64), header = { 'x-exam-session': TOKEN }
  let a1: string, a2: string, b1: string, seb: string
  const visible = (uid: string, headers = {}) => as(db, uid, tx => tx.query<{ title: string }>('select title from public.projects order by title'), headers).then(r => r.rows.map(x => x.title))
  const session = (assignment: string, uid: string, status = 'active', reason: string | null = null) => db.query(
    'insert into public.exam_sessions (assignment_id, student_id, token_hash, status, end_reason) values ($1, $2, $3, $4, $5)',
    [assignment, uid, createHash('sha256').update(TOKEN).digest('hex'), status, reason])
  const handIn = (uid: string, ids: string[], headers = {}) => as(db, uid, tx => tx.query(
    `insert into public.submissions (assignment_id, student_id, files) select x::uuid, $2, '{"index.html":"x"}' from unnest($1::text[]) x`, [ids, uid]), headers)

  beforeAll(async () => {
    seb = (await db.query<{ id: string }>("insert into public.seb_configs (name, config_keys) values ('c', array[repeat('a', 64)]) returning id")).rows[0].id
    a1 = await addAssignment(db, q.A1, 'asha@example.com')
    a2 = await addAssignment(db, q.A2, 'asha@example.com')
    b1 = await addAssignment(db, q.B1, 'bela@example.com')
    // One moment for all, as when a teacher assigns them together.
    await db.query('update public.assignments set seb_config_id = $1, starts_at = (select min(starts_at) from public.assignments), ends_at = (select max(ends_at) from public.assignments)', [seb])
  })

  it('opens every question of the set once the first one was started, and nothing before', async () => {
    expect(await visible(asha, header)).toEqual([])
    await session(a1, asha)
    expect(await visible(asha, header)).toEqual(['Question A1', 'Question A2'])
    expect(await visible(asha)).toEqual([])                       // no token
    expect(await visible(asha, { 'x-exam-session': 'x' })).toEqual([])
    expect(await visible(bela, header)).toEqual([])               // someone else's token
  })

  it('takes drafts, activity and one hand-in for all questions', async () => {
    const save = (id: string) => as(db, asha, tx => tx.query("insert into public.submission_drafts (assignment_id, student_id, files) values ($1, $2, '{\"index.html\":\"x\"}')", [id, asha]), header)
    await save(a1); await save(a2)
    const n = (await as(db, asha, tx => tx.query<{ n: number }>("select public.log_client_events($1, '[{\"kind\":\"activity\",\"detail\":{\"keys\":5}}]') as n", [a2]), header)).rows[0].n
    expect(n).toBe(1)
    await expect(handIn(asha, [a1, a2])).rejects.toThrow(DENIED)
    await handIn(asha, [a1, a2], header)
    expect((await db.query('select count(*)::int as n from public.submissions where student_id = $1', [asha])).rows).toEqual([{ n: 2 }])
  })

  it('lets the rest be handed in when only the first question arrived', async () => {
    await db.query('delete from public.submissions'); await db.query('delete from public.exam_sessions')
    await session(a1, asha)
    await handIn(asha, [a1], header) // ends the session of question 1
    await handIn(asha, [a2], header)
    expect((await db.query('select count(*)::int as n from public.submissions where student_id = $1', [asha])).rows).toEqual([{ n: 2 }])
  })

  it('closes them all when the session is taken away, or belongs to other times or another file', async () => {
    await db.query('delete from public.submissions'); await db.query('delete from public.exam_sessions')
    await session(a1, asha, 'revoked', 'released_by_admin')
    expect(await visible(asha, header)).toEqual([])
    await db.query("update public.exam_sessions set status = 'active', end_reason = null")
    await db.query("update public.assignments set ends_at = ends_at + interval '1 hour' where id = $1", [a2])
    expect(await visible(asha, header)).toEqual(['Question A1'])
    await db.query('update public.assignments set ends_at = (select ends_at from public.assignments where id = $1), seb_config_id = (select id from new_seb) where id = $2'
      .replace(/^/, "with new_seb as (insert into public.seb_configs (name, config_keys) values ('d', array[repeat('b', 64)]) returning id) "), [a1, a2])
    expect(await visible(asha, header)).toEqual(['Question A1'])
    expect(b1).toBeTruthy()
  })
})
