// Undo, error reports and form checks, without a browser.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isEmail } from '../src/components/Field'
import { scrub } from '../src/lib/errorReports'
import { deleteWithUndo, notDeleted } from '../src/lib/undo'

const on = vi.fn(), off = vi.fn()
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('window', { addEventListener: on, removeEventListener: off }) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks() })

function setup(id: string, run = vi.fn(async (): Promise<string | null> => null)) {
  const o = { id, text: 'gone', hide: vi.fn(), restore: vi.fn(), run }
  deleteWithUndo(o)
  return o
}

it('delete: waits, keeps the row out of reloads, and warns before leaving', async () => {
  const o = setup('a')
  expect(o.hide).toHaveBeenCalled()
  expect(o.run).not.toHaveBeenCalled()
  expect(on).toHaveBeenCalledWith('beforeunload', expect.any(Function))
  expect(notDeleted([{ id: 'a' }, { id: 'b' }])).toEqual([{ id: 'b' }])
  await vi.runAllTimersAsync()
  expect(o.run).toHaveBeenCalledTimes(1)
  expect(o.restore).not.toHaveBeenCalled()
  expect(off).toHaveBeenCalled()
  expect(notDeleted([{ id: 'a' }])).toHaveLength(1)
})

it('delete: Undo means nothing is deleted', async () => {
  let undo = () => {}
  const { toast } = await import('../src/lib/toast')
  const spy = vi.spyOn(toast, 'success').mockImplementation((_t, o) => { undo = o!.action!.run })
  const o = setup('c')
  undo()
  await vi.runAllTimersAsync()
  expect(o.run).not.toHaveBeenCalled()
  expect(o.restore).toHaveBeenCalledTimes(1)
  spy.mockRestore()
})

it('delete: puts the row back when the database refuses', async () => {
  const o = setup('d', vi.fn(async () => 'not allowed'))
  await vi.runAllTimersAsync()
  expect(o.restore).toHaveBeenCalledTimes(1)
})

it('error reports: no email, id, login token, address query or quoted work', () => {
  const out = scrub(`TypeError for asha.k@example.com at /solve/3f2b8c1e-1111-4222-8333-444455556666?code=secret `
    + `eyJhbGciOi.eyJzdWIiOi.c2ln in "<p>my whole exam answer is written right here</p>"`)
  for (const s of ['asha', '3f2b8c1e', 'secret', 'eyJ', 'exam answer']) expect(out).not.toContain(s)
  expect(scrub(`Cannot read properties of undefined (reading 'title')`)).toContain(`'title'`)
})

it('email check', () => {
  for (const ok of ['a@b.co', 'first.last+x@college.edu.in']) expect(isEmail(ok)).toBe(true)
  for (const bad of ['a@b', 'a b@c.com', '@c.com', 'a@b.com,c@d.com']) expect(isEmail(bad)).toBe(false)
})
