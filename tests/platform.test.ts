// Row security on every table, indexes, two-factor login, feature switches and
// error reports, checked against the real schema.sql.
import { beforeAll, describe, expect, it } from 'vitest'
import { addAssignment, addProject, addUser, as, freshDb, type Db } from './db'

let db: Db
let asha: string, admin: string
const DENIED = /row-level security|permission denied/

beforeAll(async () => {
  db = await freshDb()
  asha = await addUser(db, 'asha@example.com')
  admin = await addUser(db, 'admin@example.com', {}, true)
})

describe('every table, now and later', () => {
  it('has row-level security, and no view gets around it', async () => {
    const { rows } = await db.query(`select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace
      and ((c.relkind = 'r' and not c.relrowsecurity)
        or (c.relkind in ('v', 'm') and not coalesce('security_invoker=true' = any(c.reloptions), false)))`)
    expect(rows).toEqual([])
  })

  it('has a fixed search path on every function that runs with extra rights', async () => {
    const { rows } = await db.query(`select proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef
      and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) x where x like 'search_path=%')`)
    expect(rows).toEqual([])
  })

  it('shows a signed-out visitor nothing', async () => {
    const { rows } = await db.query<{ t: string }>("select relname as t from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace")
    await addAssignment(db, await addProject(db), null)
    await db.query("insert into public.client_errors (fingerprint, message) values ('seed', 'x')")
    for (const { t } of rows) {
      const seen = await as(db, null, tx => tx.query(`select 1 from public.${t}`)).then(r => r.rows.length, () => 0)
      expect([t, seen]).toEqual([t, 0])
    }
  })

  it('has an index behind every link whose rows are removed or looked up together', async () => {
    const { rows } = await db.query(`select c.conrelid::regclass::text as t, pg_get_constraintdef(c.oid) as link from pg_constraint c
      where c.contype = 'f' and c.confdeltype = 'c' and c.connamespace = 'public'::regnamespace and not exists (
        select 1 from pg_index i where i.indrelid = c.conrelid and i.indpred is null
          and (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey)`)
    expect(rows).toEqual([])
  })

  it('finds one student\'s submissions through the index', async () => {
    const plan = await db.transaction(async tx => {
      await tx.exec('set local enable_seqscan = off')
      return tx.query(`explain select id from public.submissions where student_id = '${asha}'`)
    })
    expect(JSON.stringify(plan.rows)).toContain('submissions_student_idx')
  })
})

describe('two-factor login', () => {
  const profiles = (aal: 'aal1' | 'aal2') => as(db, admin, tx => tx.query('select id from public.profiles'), {}, aal).then(r => r.rows.length)

  it('changes nothing for an admin who has not finished setting it up', async () => {
    expect(await profiles('aal1')).toBe(2)
    await db.query("insert into auth.mfa_factors (user_id, status) values ($1, 'unverified')", [admin])
    expect(await profiles('aal1')).toBe(2)
  })

  it('gives a password without the code no admin rights at all', async () => {
    await db.query("update auth.mfa_factors set status = 'verified' where user_id = $1", [admin])
    expect(await profiles('aal1')).toBe(1) // only their own
    await expect(as(db, admin, tx => tx.query("insert into public.projects (title) values ('x')"))).rejects.toThrow(DENIED)
    expect(await profiles('aal2')).toBe(2)
    await as(db, admin, tx => tx.query("insert into public.projects (title) values ('x')"), {}, 'aal2')
    await db.query('delete from auth.mfa_factors')
  })

  it('does not make a student an admin by claiming the code was entered', async () => {
    expect((await as(db, asha, tx => tx.query('select public.is_admin() as a'), {}, 'aal2')).rows).toEqual([{ a: false }])
  })
})

describe('feature switches', () => {
  const set = (uid: string, key: string, on: boolean) => as(db, uid, tx => tx.query('update public.feature_flags set enabled = $1 where key = $2 returning updated_by', [on, key]))

  it('only an admin can flip one, and only the switch itself', async () => {
    expect((await set(asha, 'ai_grading', false)).rows).toEqual([])
    expect((await set(admin, 'ai_grading', false)).rows).toEqual([{ updated_by: admin }])
    await set(admin, 'ai_grading', true)
    await expect(as(db, admin, tx => tx.query("update public.feature_flags set label = 'x'"))).rejects.toThrow(DENIED)
  })

  it('turns the camera off for exams that require it', async () => {
    const { rows: [c] } = await db.query<{ id: string }>(
      "insert into public.seb_configs (name, config_keys, proctoring_enabled) values ('c', array[repeat('a', 64)], true) returning id")
    const a = await addAssignment(db, await addProject(db), 'asha@example.com')
    await db.query('update public.assignments set seb_config_id = $1 where id = $2', [c.id, a])
    const camera = () => as(db, asha, tx => tx.query<{ s: { enabled: boolean } }>('select public.exam_proctoring_settings($1) as s', [a])).then(r => r.rows[0].s.enabled)
    expect(await camera()).toBe(true)
    await set(admin, 'camera_proctoring', false)
    expect(await camera()).toBe(false)
    await set(admin, 'camera_proctoring', true)
  })

  it('closes and reopens sign-ups', async () => {
    await set(admin, 'sign_ups', false)
    await expect(addUser(db, 'new@example.com')).rejects.toThrow('New accounts are switched off')
    await set(admin, 'sign_ups', true)
    await addUser(db, 'new@example.com')
  })
})

describe('error reports', () => {
  const report = (uid: string | null, message: string, page = '/solve/:id') => as(db, uid, tx => tx.query('select public.report_client_error($1, null, $2)', [message, page]))
  const list = () => db.query<Record<string, unknown>>("select * from public.client_errors where message like 'boom%' order by id").then(r => r.rows)

  it('counts the same error once, and reopens a fixed one that comes back', async () => {
    await report(asha, 'boom')
    await as(db, admin, tx => tx.query("update public.client_errors set resolved_at = now() where message = 'boom'"))
    await report(null, 'boom')
    expect(await list()).toMatchObject([{ hits: 2, resolved_at: null }])
    expect(Object.keys((await list())[0])).not.toContain('user_id')
  })

  it('cannot be read by students, or flooded by one of them', async () => {
    expect((await as(db, asha, tx => tx.query('select 1 from public.client_errors'))).rows).toEqual([])
    for (let i = 0; i < 30; i++) await report(asha, `boom ${i}`)
    expect((await list()).length).toBeLessThanOrEqual(20)
  })

  it('shows up in the health check a signed-out script can call', async () => {
    const { rows } = await as(db, null, tx => tx.query<{ h: { ok: boolean; errors_last_hour: number } }>('select public.app_health() as h'))
    expect(rows[0].h.ok).toBe(true)
    expect(rows[0].h.errors_last_hour).toBeGreaterThan(10)
  })
})
