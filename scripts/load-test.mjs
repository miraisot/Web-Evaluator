// How many students can take an exam at the same moment? Runs four rounds, each
// with twice as many practice students as the one before, in about a minute.
//   npm run load:staging               (up to 800 students)
//   npm run load:staging -- --students 1600
//
// STAGING ONLY. It needs .env.staging and stops if that is the live project
// (stagingEnv in lib/db-env.mjs). It makes 20 practice accounts and a set of
// practice assignments, and deletes the assignments with all their work after.
import { connectToAppDatabase, fail } from './lib/db-env.mjs'
import { runLevel } from './lib/load.mjs'

if (!process.argv.includes('--staging')) fail('A load test only runs on staging: npm run load:staging')
const most = Number(process.argv[process.argv.indexOf('--students') + 1]) || 800
if (process.argv.includes('--students') && !(most >= 80 && most <= 5000)) fail('--students takes a number from 80 to 5000.')
const ACCOUNTS = 20, ROUND_MS = 13_000
const MARK = 'Load test (deletes itself)'

// Connects first: that is what refuses the live project.
const { client } = await connectToAppDatabase()
const url = process.env.VITE_SUPABASE_URL, key = process.env.VITE_SUPABASE_ANON_KEY
if (process.env.VITE_APP_ENV !== 'staging') fail('This is not staging.')
if (!key) fail('.env.staging needs VITE_SUPABASE_ANON_KEY.')

const auth = (path, body) => fetch(`${url}/auth/v1/${path}`, {
  method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
}).then(r => r.json())

async function signIn(n) {
  // Practice accounts on a practice project; nobody's real password.
  const who = { email: `load${n}@example.com`, password: `practice-load-${n}` }
  let s = await auth('token?grant_type=password', who)
  if (!s.access_token) s = await auth('signup', who)
  if (!s.access_token) throw new Error(`could not sign in ${who.email}: ${s.msg ?? s.message ?? s.error_description ?? 'turn "Confirm email" off in the staging project'}`)
  return { id: s.user.id, token: s.access_token }
}

const cleanUp = () => client.query(`delete from public.projects where title = $1`, [MARK])
let code = 1
try {
  await cleanUp()
  const accounts = []
  for (let n = 1; n <= ACCOUNTS; n++) accounts.push(await signIn(n))
  const rounds = [8, 4, 2, 1].map(d => Math.round(most / d))
  const needed = Math.ceil(rounds.reduce((a, b) => a + b, 0) / ACCOUNTS)
  const project = (await client.query('insert into public.projects (title, description) values ($1, $1) returning id', [MARK])).rows[0].id
  const { rows } = await client.query(
    `insert into public.assignments (project_id, is_public, starts_at, ends_at)
     select $1, true, now() - interval '1 hour', now() + interval '1 hour' from generate_series(1, $2) returning id`, [project, needed])
  const everyone = rows.flatMap(r => accounts.map(a => ({ ...a, assignment: r.id, project })))

  const send = (s, method, path, body, prefer = 'return=minimal') => fetch(`${url}/rest/v1/${path}`, {
    method, signal: AbortSignal.timeout(15_000), body: body && JSON.stringify(body),
    headers: { apikey: key, Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json', ...(method === 'POST' && { Prefer: `return=minimal,${prefer}` }) },
  })
  const results = []
  for (const n of rounds) {
    const r = await runLevel({ students: everyone.splice(0, n), ms: ROUND_MS, send })
    results.push(r)
    console.log(`${String(r.students).padStart(5)} students  ${String(r.perSecond).padStart(4)} requests/s   half within ${r.p50} ms, 95% within ${r.p95} ms, 99% within ${r.p99} ms   ${r.failed} failed${r.failed ? ' ' + JSON.stringify(r.errors) : ''}`)
    if (!r.good) break // more would only be worse
  }
  const held = results.filter(r => r.good).at(-1)
  console.log(held
    ? `\nHeld ${held.students} students opening, saving and submitting together${held === results.at(-1) ? ' (the largest round tried)' : ''}: fewer than 1% failed and 95% of answers came within 2 s.`
    : '\nEven the smallest round was too slow or failed.')
  console.log('This is the staging project: the live one may be on another plan. Camera photos and AI grading are not part of the test.')
  code = 0
} catch (e) {
  console.error(`\n✖ The load test stopped: ${e.message}\n`)
} finally {
  await cleanUp().catch(e => console.error(`Could not remove the practice assignments: ${e.message}`))
  await client.end()
}
process.exit(code)
