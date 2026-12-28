// Fewer and safer requests: shared reads, growing waits, checked uploads.
import { afterEach, expect, it, vi } from 'vitest'
import { createClient } from '@supabase/supabase-js'
import { examFetch } from '../src/lib/examSession'
import { withRetry } from '../src/lib/retry'
import { checkUpload } from '../src/lib/uploads'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks() })

const client = () => createClient('http://db.test', 'key', { global: { fetch: examFetch }, auth: { persistSession: false } })

it('two identical reads at once are one request, and both get the answer', async () => {
  let n = 0
  vi.stubGlobal('fetch', vi.fn(async () => { const me = ++n; await new Promise(r => setTimeout(r, 5)); return new Response(JSON.stringify([{ n: me }])) }))
  const db = client()
  const read = (id: string) => db.from('projects').select('*').eq('id', id)
  const [a, b, other] = await Promise.all([read('1'), read('1'), read('2')])
  expect(a.data).toEqual([{ n: 1 }])
  expect(b.data).toEqual([{ n: 1 }])
  expect(other.data).toEqual([{ n: 2 }])
  expect((await read('1')).data).toEqual([{ n: 3 }]) // finished: asked again
})

it('a read after a change never gets the answer from before it', async () => {
  let n = 0
  vi.stubGlobal('fetch', vi.fn(async (_u: string, i: RequestInit) => {
    if (i.method === 'POST') return new Response('[]')
    const me = ++n
    await new Promise(r => setTimeout(r, me === 1 ? 40 : 1))
    return new Response(JSON.stringify([{ n: me }]))
  }))
  const db = client()
  const slow = db.from('projects').select('*').then(r => r.data)
  await db.from('projects').insert({ title: 'x' })
  expect((await db.from('projects').select('*')).data).toEqual([{ n: 2 }])
  expect(await slow).toEqual([{ n: 1 }])
})

it('changes are never merged: two identical saves are two requests', async () => {
  const f = vi.fn(async () => new Response('[]'))
  vi.stubGlobal('fetch', f)
  const db = client()
  await Promise.all([db.from('projects').insert({ a: 1 }), db.from('projects').insert({ a: 1 })])
  expect(f).toHaveBeenCalledTimes(2)
})

it('waits at least twice as long before each new try', async () => {
  vi.useFakeTimers()
  const at: number[] = []
  const result = withRetry(async () => { at.push(Date.now()); return { data: null, error: { message: 'busy', status: 503 } } }).catch(() => 'gave up')
  await vi.runAllTimersAsync()
  expect(await result).toBe('gave up')
  expect(at).toHaveLength(3)
  expect(at[1] - at[0]).toBeGreaterThanOrEqual(1000)
  expect(at[2] - at[1]).toBeGreaterThanOrEqual(2000)
})

it('uploads: takes real files, refuses the wrong type, size or content', async () => {
  const file = (name: string, content: BlobPart = 'x') => new File([content], name)
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0])
  expect(await checkUpload(file('Logo.PNG', png), true)).toEqual({ type: 'image/png' })
  expect(await checkUpload(file('fonts/a.woff2'))).toEqual({ type: 'font/woff2' })
  for (const [f, why] of [
    [file('setup.exe'), 'not allowed'], [file('page.html'), 'not allowed'], [file('noending'), 'not allowed'],
    [file('photo.png', 'MZ program'), 'does not match'], [file('empty.css', ''), 'empty'],
    [file('big.mp4', new Uint8Array(26 * 1024 * 1024)), '26.0 MB'],
  ] as const) expect(await checkUpload(f)).toEqual({ error: expect.stringContaining(why) })
  expect(await checkUpload(file('a.css'), true)).toEqual({ error: expect.stringContaining('choose an image') })
})
