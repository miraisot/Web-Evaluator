// The load test itself (scripts/load-test.mjs sets it up). Kept apart so it can
// be tried against a small local server.

const sleep = ms => new Promise(r => setTimeout(r, ms))
const PAGE = '<!doctype html>\n' + '<section class="card"><h2>Title</h2><p>Some text a student typed.</p></section>\n'.repeat(120) // about 10 KB

export const at = (sorted, share) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)] : 0)

/**
 * One level: `students` practice students open their exam within the first
 * third of `ms`, save once, and all submit in the last fifth, as at a deadline.
 * @param o.send (student, method, path, body, prefer) => Promise<Response>
 */
export async function runLevel({ students, ms, send }) {
  const times = [], errors = new Map()
  const start = Date.now()
  const call = async (...a) => {
    const t = performance.now()
    let bad = null
    try {
      const res = await send(...a)
      const text = await res.text()
      if (!res.ok) bad = `${res.status} ${text.match(/"message":\s*"([^"]{0,80})/)?.[1] ?? ''}`.trim()
    } catch (e) { bad = e.name === 'TimeoutError' ? 'no answer within 15 s' : e.cause?.code ?? e.name }
    times.push(performance.now() - t)
    if (bad) errors.set(bad, (errors.get(bad) ?? 0) + 1)
  }
  const until = share => sleep(Math.max(0, start + ms * share - Date.now()))
  await Promise.all(students.map(async s => {
    const mine = `assignment_id=eq.${s.assignment}&student_id=eq.${s.id}`
    await until(Math.random() * 0.33)
    await call(s, 'GET', `assignments?select=*,project:projects(*)&id=eq.${s.assignment}`)
    await Promise.all([
      call(s, 'GET', `submissions?select=submitted_at&${mine}`),
      call(s, 'GET', `project_assets?select=*&project_id=eq.${s.project}`),
      call(s, 'GET', `submission_drafts?select=files,folders,updated_at&${mine}`),
    ])
    await until(0.4 + Math.random() * 0.35)
    await call(s, 'POST', 'submission_drafts?on_conflict=assignment_id,student_id', { assignment_id: s.assignment, student_id: s.id, files: { 'index.html': PAGE } }, 'resolution=merge-duplicates')
    await until(0.8 + Math.random() * 0.2)
    await call(s, 'POST', 'submissions', { assignment_id: s.assignment, student_id: s.id, files: { 'index.html': PAGE } })
  }))
  times.sort((a, b) => a - b)
  const failed = [...errors.values()].reduce((a, b) => a + b, 0)
  const p95 = Math.round(at(times, 0.95))
  return {
    students: students.length, requests: times.length, perSecond: Math.round(times.length / ((Date.now() - start) / 1000)),
    p50: Math.round(at(times, 0.5)), p95, p99: Math.round(at(times, 0.99)), failed, errors: Object.fromEntries(errors),
    good: failed / times.length < 0.01 && p95 < 2000,
  }
}
