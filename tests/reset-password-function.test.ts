// Runs the real reset-student-password edge function with a fake database.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { state } from './fakes/supabase'

type Handler = (req: Request) => Promise<Response>
let handler: Handler
const logs: string[] = []

beforeAll(async () => {
  const env: Record<string, string> = { SUPABASE_URL: 'http://db', SUPABASE_SERVICE_ROLE_KEY: 's', SUPABASE_ANON_KEY: 'a' }
  vi.stubGlobal('Deno', { env: { get: (k: string) => env[k] }, serve: (h: Handler) => { handler = h } })
  for (const l of ['info', 'warn', 'error'] as const) vi.spyOn(console, l).mockImplementation(m => { logs.push(String(m)) })
  await import('../supabase/functions/reset-student-password/index.ts')
})

beforeEach(() => {
  logs.length = 0
  Object.assign(state, { allowed: true, updated: [], updateFails: false, broken: {}, tables: {
    profiles: [
      { id: 'student', email: 'student@x.test', role: 'student' }, { id: 'staff', email: 'staff@x.test', role: 'student' },
      { id: 'admin', email: 'admin@x.test', role: 'admin' }, { id: 'admin2', email: 'admin2@x.test', role: 'admin' },
      { id: 'nocode', email: 'nocode@x.test', role: 'admin', codeMissing: true },
    ],
    ip_campus_admins: [{ email: ' Staff@X.test' }],
  } })
})

const call = async (who: string | null, body: unknown) => {
  const res = await handler(new Request('http://fn', { method: 'POST', body: JSON.stringify(body), headers: who ? { Authorization: `Bearer ${who}` } : {} }))
  return { res, status: res.status, body: await res.json() as { ok?: boolean; password?: string; error?: string } }
}

it('gives a student a temporary password they must change', async () => {
  const r = await call('admin', { student_id: 'student' })
  expect(r.status).toBe(200)
  expect(r.body.password).toMatch(/^([a-hjkmnp-z2-9]{4}-){2}[a-hjkmnp-z2-9]{4}$/)
  expect(r.res.headers.get('cache-control')).toBe('no-store')
  expect(state.updated).toHaveLength(1)
  expect(state.updated[0]).toMatchObject({ id: 'student', change: {
    password: r.body.password, user_metadata: { must_change_password: true }, app_metadata: { password_reset_by: 'admin' },
  } })
})

it('never gives the same password twice, or writes it to the log', async () => {
  const seen = new Set<string>()
  for (let i = 0; i < 200; i++) seen.add((await call('admin', { student_id: 'student' })).body.password!)
  expect(seen.size).toBe(200)
  for (const p of seen) expect(logs.join('\n')).not.toContain(p)
  expect(logs.join('\n')).not.toContain('@x.test')
})

it('refuses everyone but an admin who has entered their code', async () => {
  expect((await call(null, { student_id: 'student' })).status).toBe(401)
  expect((await call('expired', { student_id: 'student' })).status).toBe(401)
  expect((await call('student', { student_id: 'student' })).status).toBe(403)
  expect((await call('staff', { student_id: 'student' })).status).toBe(403)
  expect((await call('nocode', { student_id: 'student' })).status).toBe(403)
  expect(state.updated).toHaveLength(0)
})

it('refuses admins and placement staff as the target', async () => {
  for (const id of ['admin', 'admin2', 'staff']) {
    const r = await call('admin', { student_id: id })
    expect(r.status, id).toBe(403)
    expect(r.body.password).toBeUndefined()
  }
  expect((await call('admin', { student_id: 'nobody' })).status).toBe(404)
  expect((await call('admin', {})).status).toBe(400)
  expect((await call('admin', null)).status).toBe(400)
  expect(state.updated).toHaveLength(0)
})

it('changes nothing when the staff list can\'t be read, but works without a placement portal', async () => {
  state.broken = { ip_campus_admins: { code: '57014' } }
  expect((await call('admin', { student_id: 'student' })).status).toBe(502)
  expect(state.updated).toHaveLength(0)
  state.broken = { ip_campus_admins: { code: 'PGRST205' } }
  expect((await call('admin', { student_id: 'student' })).status).toBe(200)
})

it('reports a failure and the rate limit without a password', async () => {
  state.updateFails = true
  const r = await call('admin', { student_id: 'student' })
  expect(r.status).toBe(502)
  expect(r.body.password).toBeUndefined()
  state.allowed = false
  const limited = await call('admin', { student_id: 'student' })
  expect(limited.status).toBe(429)
  expect(limited.res.headers.get('retry-after')).toBe('60')
})
