// Runs the real grade-submission edge function with a fake database and Gemini.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { state } from './fakes/supabase'

type Handler = (req: Request) => Promise<Response>
let handler: Handler
const gemini = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
const logs: string[] = []
const SECRET = 'server-secret-key'

beforeAll(async () => {
  const env: Record<string, string> = { SUPABASE_URL: 'http://db', SUPABASE_SERVICE_ROLE_KEY: 's', SUPABASE_ANON_KEY: 'a', GEMINI_API_KEY: SECRET }
  vi.stubGlobal('Deno', { env: { get: (k: string) => env[k] }, serve: (h: Handler) => { handler = h } })
  vi.stubGlobal('fetch', gemini)
  for (const l of ['info', 'warn', 'error'] as const) vi.spyOn(console, l).mockImplementation(m => { logs.push(String(m)) })
  // Don't really wait between tries.
  const wait = setTimeout
  vi.stubGlobal('setTimeout', (fn: () => void) => wait(fn, 0))
  await import('../supabase/functions/grade-submission/index.ts')
})

beforeEach(() => {
  gemini.mockReset()
  logs.length = 0
  const quiz = { id: 'p1', title: 'Quiz', description: '', project_type: 'quiz', quiz: { questions: [
    { id: 'q1', type: 'single', prompt: '?', points: 1 }, { id: 'q2', type: 'paragraph', prompt: 'Explain', points: 4 }] } }
  Object.assign(state, { paused: 0, allowed: true, aiOn: true, reports: [], jobs: [], tables: {
    profiles: [{ id: 'student', role: 'student' }, { id: 'admin', role: 'admin' }],
    submissions: [
      { id: 'code', student_id: 'student', files: { 'index.html': '<h1>secret answer</h1>' }, assignment: { project: { ...quiz, title: 'Page', project_type: 'html' } } },
      { id: 'quiz', student_id: 'student', files: { q1: 'a', q2: 'secret answer' }, assignment: { project: quiz } },
    ],
    evaluations: [{ submission_id: 'quiz', scores: { q1: 1 }, feedback_by_criterion: {}, graded_by: null, updated_at: 't0' }],
  } })
})

const call = async (who: string | null, body: Record<string, unknown>) => {
  const res = await handler(new Request('http://fn', { method: 'POST', body: JSON.stringify(body), headers: who ? { Authorization: `Bearer ${who}` } : {} }))
  return { res, status: res.status, body: await res.json() }
}
const answer = (o: unknown) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] }))
const evaluation = (id: string) => state.tables.evaluations.find(e => e.submission_id === id)

it('needs a sign-in, and lets a student grade only their own quiz', async () => {
  expect((await call(null, { submission_id: 'quiz' })).status).toBe(401)
  expect((await call('expired', { submission_id: 'quiz' })).status).toBe(401)
  expect((await call('student', { submission_id: 'code' })).status).toBe(403)
  expect((await call('someone-else', { submission_id: 'quiz' })).status).toBe(403)
  expect(gemini).not.toHaveBeenCalled()
})

it('grades code for an admin and records who asked', async () => {
  gemini.mockResolvedValueOnce(answer({ correctness: 8, design: 99, code_quality: 'x', feedback: 'ok' }))
  const r = await call('admin', { submission_id: 'code', graded_by: 'someone-else' })
  expect(r.body).toMatchObject({ ok: true, total: 18, max_total: 30, scores: { correctness: 8, design: 10, code_quality: 0 } })
  expect(evaluation('code')).toMatchObject({ total: 18, graded_by: 'admin' })
  expect(state.reports).toEqual([true])
})

it('scores a student\'s quiz without telling them the marks', async () => {
  gemini.mockResolvedValueOnce(answer({ q2: { score: 3, feedback: 'good' } }))
  const r = await call('student', { submission_id: 'quiz' })
  expect(r.body).toEqual({ ok: true, submission_id: 'quiz', pending_manual: 0 })
  expect(evaluation('quiz')).toMatchObject({ total: 4, max_total: 5 })
})

it('keeps the key out of the address and ignores a student\'s own key and model', async () => {
  gemini.mockResolvedValueOnce(answer({ q2: { score: 1 } }))
  await call('student', { submission_id: 'quiz', gemini_key: 'mine', model: 'expensive' })
  const [url, init] = gemini.mock.calls[0]
  expect(url).not.toContain(SECRET)
  expect(url).not.toContain('expensive')
  expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(SECRET)
})

it('retries once, then gives up, reports it, and leaks nothing', async () => {
  gemini.mockRejectedValueOnce(new TypeError(`error sending request (key=${SECRET})`)).mockResolvedValueOnce(new Response(SECRET, { status: 503 }))
  const r = await call('admin', { submission_id: 'code' })
  expect(gemini).toHaveBeenCalledTimes(2)
  expect(r.status).toBe(502)
  expect(state.reports).toEqual([false])
  expect(JSON.stringify(r.body) + logs.join()).not.toContain(SECRET)
  expect(evaluation('code')).toBeUndefined()
})

it('recovers when the second try works', async () => {
  gemini.mockResolvedValueOnce(new Response('', { status: 500 })).mockResolvedValueOnce(answer({ correctness: 5 }))
  expect((await call('admin', { submission_id: 'code' })).status).toBe(200)
  expect(state.reports).toEqual([true])
})

it('does not call Gemini while paused or over the limit', async () => {
  state.paused = 42
  const paused = await call('admin', { submission_id: 'code' })
  expect([paused.status, paused.res.headers.get('retry-after')]).toEqual([503, '42'])
  state.paused = 0; state.allowed = false
  expect((await call('student', { submission_id: 'quiz' })).status).toBe(429)
  expect(gemini).not.toHaveBeenCalled()
})

it('writes each grading down first, and leaves the reason when it fails', async () => {
  gemini.mockResolvedValueOnce(answer({ correctness: 8 }))
  await call('admin', { submission_id: 'code' })
  expect(state.jobs).toEqual(['start', 'done'])

  state.jobs = []
  gemini.mockImplementation(async () => new Response('', { status: 500 }))
  await call('admin', { submission_id: 'code' })
  expect(state.jobs[0]).toBe('start')
  expect(state.jobs[1]).toContain('Gemini did not answer')

  state.jobs = []
  await call('student', { submission_id: 'code' }) // not allowed: never a job
  expect(state.jobs).toEqual([])
})

it('refuses an admin who still owes the two-factor code, and stops when switched off', async () => {
  state.tables.profiles[1].codeMissing = true
  expect((await call('admin', { submission_id: 'code' })).status).toBe(403)
  delete state.tables.profiles[1].codeMissing
  state.aiOn = false
  expect((await call('admin', { submission_id: 'code' })).status).toBe(503)
  expect(gemini).not.toHaveBeenCalled()
})

it('passes a Gemini rate limit through without counting it as an outage', async () => {
  gemini.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '7' } }))
  const r = await call('admin', { submission_id: 'code' })
  expect([r.status, r.res.headers.get('retry-after')]).toEqual([429, '7'])
  expect(state.reports).toEqual([])
})

it('never overwrites a grade saved by hand while the AI was working', async () => {
  gemini.mockImplementationOnce(async () => {
    Object.assign(evaluation('quiz')!, { graded_by: 'admin', updated_at: 't1', scores: { q1: 1, q2: 4 }, total: 5 })
    return answer({ q2: { score: 0 } })
  })
  expect((await call('student', { submission_id: 'quiz' })).status).toBe(409)
  expect(evaluation('quiz')).toMatchObject({ total: 5 })
})

it('logs one structured line per request with its id and no personal data', async () => {
  gemini.mockResolvedValueOnce(answer({ q2: { score: 3, feedback: 'good' } }))
  const r = await call('student', { submission_id: 'quiz' })
  const line = logs.map(l => JSON.parse(l)).find(l => l.event === 'request')
  expect(line).toMatchObject({ status: 200, request_id: r.res.headers.get('x-request-id') })
  expect(logs.join()).not.toContain('secret answer')
})
