// The load test's own arithmetic, against a small local server; and that it
// can't be started on the live project.
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { runLevel } from '../scripts/lib/load.mjs'

let broken = false
const seen: string[] = []
const server = http.createServer((q, s) => {
  q.resume().on('end', () => {
    seen.push(`${q.method} ${q.url!.slice(1).split('?')[0]}`)
    const fail = broken && q.method === 'POST'
    setTimeout(() => s.writeHead(fail ? 503 : 200).end(fail ? '{"message": "too busy"}' : '[]'), 5)
  })
})
beforeAll(() => new Promise<void>(r => server.listen(0, '127.0.0.1', r)))
afterAll(() => { server.close() })

const level = () => runLevel({
  ms: 400, students: Array.from({ length: 40 }, (_, i) => ({ id: `u${i}`, assignment: 'a', project: 'p' })),
  send: (_s: unknown, method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${path}`, { method, body: body ? JSON.stringify(body) : undefined }),
})

it('sends what an exam sends, and counts it', async () => {
  const r = await level()
  expect(r).toMatchObject({ students: 40, requests: 40 * 6, failed: 0, good: true })
  expect(r.p50).toBeGreaterThan(3)
  expect(r.p50 <= r.p95 && r.p95 <= r.p99).toBe(true)
  expect(seen.filter(x => x === 'POST submissions')).toHaveLength(40)
  expect(seen.filter(x => x === 'POST submission_drafts')).toHaveLength(40)
})

it('says so when the server gives up', async () => {
  broken = true
  expect(await level()).toMatchObject({ failed: 80, good: false, errors: { '503 too busy': 80 } })
})

it('refuses to start without --staging, before it connects to anything', () => {
  const r = spawnSync(process.execPath, ['scripts/load-test.mjs'], { encoding: 'utf8' })
  expect(r.status).toBe(1)
  expect(r.stderr).toContain('only runs on staging')
})
