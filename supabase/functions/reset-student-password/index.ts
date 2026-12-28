import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2"

// An admin gives a student a temporary password (Admin → Students). No email
// is involved. The password is made here, shown to the admin once and kept
// nowhere; the student has to choose their own at the next sign-in.
//
// Only student accounts: resetting an admin's password would hand over their
// account. The placement portal uses the same logins, so its staff are refused
// too, even if they are students here.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!

const RESETS_PER_MIN = 20

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS, ...headers } })
}

/** One JSON line per event. Ids only: never an email address or the password. */
function log(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown> = {}) {
  console[level](JSON.stringify({ level, event, fn: 'reset-student-password', at: new Date().toISOString(), ...fields }))
}

// Without i, l, o, 0 and 1: it is read out loud or copied by hand.
const LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789'

/** e.g. "k7pm-x4qd-9hwt" */
function temporaryPassword(): string {
  let out = ''
  while (out.length < 12) {
    for (const b of crypto.getRandomValues(new Uint8Array(24))) {
      // 248 = 8 × 31: larger bytes would make the first letters more likely.
      if (b < 248 && out.length < 12) out += LETTERS[b % LETTERS.length]
    }
  }
  return out.replace(/(.{4})(?=.)/g, '$1-')
}

/** The signed-in admin's id. The database decides, including the two-factor code. */
async function caller(req: Request): Promise<{ id: string; isAdmin: boolean } | null> {
  const auth = req.headers.get('Authorization')
  if (!auth) return null
  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { global: { headers: { Authorization: auth } } })
  const { data } = await userClient.auth.getUser()
  if (!data?.user) return null
  const { data: isAdmin } = await userClient.rpc('is_admin')
  return { id: data.user.id, isAdmin: isAdmin === true }
}

/** null = could not be checked. A project without the placement portal has no staff. */
async function isPlacementStaff(supabase: SupabaseClient, email: string): Promise<boolean | null> {
  const { data, error } = await supabase.from('ip_campus_admins').select('email')
  if (error) return error.code === '42P01' || error.code === 'PGRST205' ? false : null
  return ((data ?? []) as { email: string | null }[]).some(r => (r.email ?? '').trim().toLowerCase() === email)
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  try {
    return await handle(req)
  } catch (e) {
    log('error', 'crashed', { reason: (e as Error).name })
    return json(500, { error: 'The password could not be reset. Try again.' })
  }
})

async function handle(req: Request): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'POST only' })
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return json(400, { error: 'Invalid JSON body' }) }

  const who = await caller(req)
  if (!who) return json(401, { error: 'Sign in required' })
  if (!who.isAdmin) return json(403, { error: 'Admins only' })

  const student_id = typeof body?.student_id === 'string' ? body.student_id : ''
  if (!student_id) return json(400, { error: 'student_id required' })

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)

  const { data: allowed, error: limitErr } = await supabase.rpc('take_rate_limit', { p_key: `password:${who.id}`, p_max: RESETS_PER_MIN, p_window_s: 60 })
  if (limitErr) log('warn', 'rate_limit_unavailable', { code: limitErr.code })
  if (allowed === false) return json(429, { error: 'Too many password resets. Wait a minute and try again.' }, { 'Retry-After': '60' })

  const { data: target, error } = await supabase.from('profiles').select('id, email, role').eq('id', student_id).maybeSingle()
  if (error) return json(502, { error: 'The student could not be looked up. Try again.' })
  const student = target as { id: string; email: string | null; role: string } | null
  if (!student) return json(404, { error: 'This student has no account.' })
  if (student.role !== 'student') return json(403, { error: 'Only student passwords can be reset here, not an admin\'s.' })

  const staff = await isPlacementStaff(supabase, (student.email ?? '').trim().toLowerCase())
  if (staff === null) return json(502, { error: 'This account could not be checked. Nothing was changed; try again.' })
  if (staff) return json(403, { error: 'This person is staff in the placement portal, which uses the same login. Their password can\'t be reset here.' })

  const password = temporaryPassword()
  // user_metadata: the student's own browser clears it with the new password.
  // app_metadata: a record of the reset that only the server can write.
  const { error: failed } = await supabase.auth.admin.updateUserById(student.id, {
    password,
    user_metadata: { must_change_password: true },
    app_metadata: { password_reset_at: new Date().toISOString(), password_reset_by: who.id },
  })
  if (failed) {
    log('error', 'reset_failed', { code: (failed as { code?: string }).code, student: student.id })
    return json(502, { error: 'The password could not be reset. The old one still works; try again.' })
  }
  log('info', 'reset', { by: who.id, student: student.id })
  return json(200, { ok: true, password })
}
