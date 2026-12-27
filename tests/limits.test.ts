// Migration 3: what the database refuses, the failed-grading queue, and the
// migration history, checked against the real schema.sql.
import { readdirSync, readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { DB_VERSION } from '../src/lib/dbVersion'
import { MAX_UPLOAD_BYTES, UPLOAD_TYPES } from '../src/lib/uploads'
import { addAssignment, addProject, addUser, as, freshDb, readSchema, type Db } from './db'

let db: Db
let asha: string, admin: string, assignment: string, project: string

beforeAll(async () => {
  db = await freshDb()
  asha = await addUser(db, 'asha@example.com')
  admin = await addUser(db, 'admin@example.com', {}, true)
  project = await addProject(db)
  assignment = await addAssignment(db, project, 'asha@example.com')
})

describe('the database refuses', () => {
  const draft = (files: unknown) => as(db, asha, tx => tx.query(
    'insert into public.submission_drafts (assignment_id, student_id, files) values ($1, $2, $3) on conflict (assignment_id, student_id) do update set files = excluded.files', [assignment, asha, JSON.stringify(files)]))

  it('work that is huge or not a set of files, but takes a big real project', async () => {
    await draft({ 'index.html': 'x'.repeat(4_000_000) })
    await expect(draft({ 'index.html': 'x'.repeat(6_000_000) })).rejects.toThrow('work_must_be_files_up_to_5_mb')
    await expect(draft(['a'])).rejects.toThrow('work_must_be_files_up_to_5_mb')
    await draft({})
  })

  it('but an oversized draft from before the limit never blocks the collection at the deadline', async () => {
    const late = await addAssignment(db, await addProject(db), 'asha@example.com')
    await db.exec(`begin; alter table public.submission_drafts drop constraint work_must_be_files_up_to_5_mb;
      alter table public.submission_drafts disable trigger user;`)
    await db.query('insert into public.submission_drafts (assignment_id, student_id, files) values ($1, $2, $3)', [late, asha, JSON.stringify({ 'index.html': 'x'.repeat(6_000_000) })])
    await db.query("update public.assignments set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id = $1", [late])
    await db.query('select public.collect_expired_drafts()')
    const { rows } = await db.query('select auto_collected from public.submissions where assignment_id = $1', [late])
    await db.exec('rollback')
    expect(rows).toEqual([{ auto_collected: true }])
  })

  it('a student handing in huge work as if the server had collected it', async () => {
    await expect(as(db, asha, tx => tx.query('insert into public.submissions (assignment_id, student_id, files, auto_collected) values ($1, $2, $3, true)',
      [assignment, asha, JSON.stringify({ a: 'x'.repeat(6_000_000) })]))).rejects.toThrow('work_must_be_files_up_to_5_mb')
  })

  it('an exam that closes before it opens, and a project without a title', async () => {
    await expect(as(db, admin, tx => tx.query("update public.assignments set ends_at = starts_at - interval '1 hour' where id = $1", [assignment]))).rejects.toThrow('must_close_after_it_opens')
    await expect(as(db, admin, tx => tx.query("insert into public.projects (title) values ('  ')"))).rejects.toThrow('project_title_or_size')
  })

  it('nothing at sign-up: a very long name is cut instead', async () => {
    const id = await addUser(db, 'long@example.com', { full_name: 'x'.repeat(9999), uid: 'U7' })
    const { rows } = await db.query<{ n: number; uid: string }>('select length(full_name) as n, uid from public.profiles where id = $1', [id])
    expect(rows[0]).toEqual({ n: 200, uid: 'U7' })
  })

  it('project files of another type or size, with the same rules as the page', async () => {
    const { rows } = await db.query<{ file_size_limit: number; allowed_mime_types: string[] }>("select * from storage.buckets where id = 'project-assets'")
    expect(Number(rows[0].file_size_limit)).toBe(MAX_UPLOAD_BYTES)
    expect(rows[0].allowed_mime_types.sort()).toEqual([...new Set(Object.values(UPLOAD_TYPES))].sort())
  })
})

describe('failed-grading queue', () => {
  const jobs = () => db.query<{ attempts: number; error: string }>('select attempts, error from public.grading_jobs').then(r => r.rows)
  const track = (id: string, r: string) => db.query('select public.track_grading($1, $2)', [id, r])

  it('keeps a failure with its reason, counts tries, and clears when graded either way', async () => {
    const { rows: [{ id }] } = await db.query<{ id: string }>("insert into public.submissions (assignment_id, student_id, files) values ($1, $2, '{}') returning id", [assignment, asha])
    await track(id, 'start')
    expect(await jobs()).toEqual([{ attempts: 1, error: 'The server stopped before grading finished.' }])
    await track(id, 'Gemini did not answer.')
    await track(id, 'start')
    await track(id, 'Gemini did not answer.')
    expect(await jobs()).toEqual([{ attempts: 2, error: 'Gemini did not answer.' }])
    await db.query("insert into public.evaluations (submission_id, scores, total, max_total, pending_manual) values ($1, '{}', 1, 2, 1)", [id])
    expect(await jobs()).toHaveLength(1) // an answer still waits
    await db.query('update public.evaluations set pending_manual = 0 where submission_id = $1', [id])
    expect(await jobs()).toEqual([])
    await track(id, 'start')
    await track(id, 'done')
    expect(await jobs()).toEqual([])
  })

  it('is closed to students', async () => {
    await expect(as(db, asha, tx => tx.query("select public.track_grading($1, 'done')", [assignment]))).rejects.toThrow('permission denied')
    expect((await as(db, asha, tx => tx.query('select 1 from public.grading_jobs'))).rows).toEqual([])
  })
})

describe('migration history', () => {
  it('matches the version the site expects, and every numbered file is in schema.sql', async () => {
    const { rows } = await db.query<{ v: number }>('select max(version) as v from public.schema_migrations')
    expect(rows[0].v).toBe(DB_VERSION)
    const schema = readSchema().replace(/\r\n/g, '\n')
    const files = readdirSync('supabase').filter(f => /^migration_\d+_/.test(f))
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) {
      const sql = readFileSync(`supabase/${f}`, 'utf8').replace(/\r\n/g, '\n').trim()
      expect(schema.includes(sql), `${f} is not in schema.sql as it stands`).toBe(true)
      expect(sql, f).toContain(`values (${f.match(/\d+/)![0]}, `)
    }
  })
})
