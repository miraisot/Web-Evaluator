import { afterEach, expect, it, vi } from 'vitest'
import { csvCell } from '../src/lib/csv'
import { examFetch } from '../src/lib/examSession'
import { withRetry } from '../src/lib/retry'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('CSV: stops formulas, keeps numbers, quotes separators', () => {
  expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`)
  expect(csvCell('@cmd')).toBe(`'@cmd`)
  expect(csvCell('-1.5')).toBe('-1.5')
  expect(csvCell(-2)).toBe('-2')
  expect(csvCell('a, b')).toBe('"a, b"')
  expect(csvCell(null)).toBe('')
})

it('retry: recovers from a dropped request, throws when it keeps failing', async () => {
  vi.useFakeTimers()
  const drop = { data: null, error: { message: 'Failed to fetch' } }
  const flaky = vi.fn().mockResolvedValueOnce(drop).mockResolvedValueOnce({ data: 'draft', error: null })
  const ok = withRetry(flaky)
  await vi.runAllTimersAsync()
  expect(await ok).toBe('draft')

  const down = vi.fn().mockResolvedValue(drop)
  const failed = expect(withRetry(down)).rejects.toThrow('Failed to fetch')
  await vi.runAllTimersAsync()
  await failed
  expect(down).toHaveBeenCalledTimes(3)
})

it('retry: stops when the first try already took long', async () => {
  vi.useFakeTimers()
  const slow = vi.fn(async () => {
    await new Promise(r => setTimeout(r, 7000)) // supabase-js did its own retries
    return { data: null, error: { message: 'server busy' } }
  })
  const failed = expect(withRetry(slow)).rejects.toThrow('server busy')
  await vi.runAllTimersAsync()
  await failed
  expect(slow).toHaveBeenCalledTimes(1)
})

it('retry: does not repeat a request the database refused', async () => {
  const refused = vi.fn().mockResolvedValue({ data: null, error: { message: 'no', code: '42501' } })
  await expect(withRetry(refused)).rejects.toMatchObject({ code: '42501' })
  expect(refused).toHaveBeenCalledTimes(1)
})

it('a request that never answers is given up, and a caller can still cancel', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', (_: unknown, init: RequestInit) => new Promise((_ok, fail) => {
    init.signal!.addEventListener('abort', () => fail(init.signal!.reason))
  }))
  const hung = expect(examFetch('https://db.test/rest/v1/submission_drafts')).rejects.toThrow('timed out')
  await vi.advanceTimersByTimeAsync(30_000)
  await hung
  const caller = new AbortController()
  const cancelled = expect(examFetch('https://db.test/rest/v1/x', { signal: caller.signal })).rejects.toThrow('stop')
  caller.abort(new Error('stop'))
  await cancelled
})
