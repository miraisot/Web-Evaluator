import vm from 'node:vm'
import { expect, it } from 'vitest'
import { guardJs, guardLoops } from '../src/lib/loopGuard'

// Runs the page's scripts the way the preview does. A loop the guard misses fails after 10 s.
function run(js: string, extra: Record<string, unknown> = {}) {
  const page = guardLoops(`<html><head></head><body><script>${js}</script></body></html>`)
  const window: Record<string, unknown> = { addEventListener() {}, setTimeout, performance, out: [], ...extra }
  window.window = window
  const context = vm.createContext(window)
  for (const [, code] of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(code, context, { timeout: 10_000 })
  return window.out
}

it.each([
  'for (let i = 0; i < 5; i--) { out.length }',
  'for (let i = 0; i < 5; i--) out.length;',
  'for (;;) {}',
  'for (; /* forever */ ;) {}',
  'while (true);',
  'while (Math.max(Math.min(f(g(1)), 2), 1) > 0) { out.length }',
  'do { out.length } while (true)',
  'do out.length; while (true)',
  'const a = [1]; for (const x of a) { a.push(x) }',
  'while (true) { try { out.length } catch (e) {} }',
])('ends an endless loop: %s', js => {
  expect(() => run(js, { f: Number, g: Number })).toThrow('Infinite loop detected')
})

it('ends a loop whose turns are few but slow', () => {
  const slow = () => { const t = performance.now(); while (performance.now() - t < 50); }
  expect(() => run('while (true) slow()', { slow })).toThrow('Infinite loop detected')
})

it('leaves working loops and other text alone', () => {
  expect(run(`
    for (let i = 0; i < 3; i++) out.push(i)
    for (const i in [5, 6]) { out.push(i) }
    for (const s of 'a;b'.split(';')) out.push(s)
    let n = 0; while (n < 2) n++; do { n++ } while (n < 5)
    out.push(n, 'x while (y) z'.length)`)).toEqual([0, 1, 2, '0', '1', 'a', 'b', 5, 13])
  for (const js of ['// while (true)', `"for (a; b; c)"`, 'list.for (a)', 'for (let i = 0; i < arr']) expect(guardJs(js)).toBe(js)
})

it('does not count the time a popup is open', () => {
  let left = 3
  const prompt = () => { const t = performance.now(); while (performance.now() - t < 900); return --left }
  expect(() => run('while (prompt() > 0);', { prompt, alert() {}, confirm() {} })).not.toThrow()
})

it('covers script.js as the preview inserts it, but not a script from another site', () => {
  expect(guardLoops('<script data-src="script.js">while (true);</script>')).toContain('while (window.__lg(),true)')
  expect(guardLoops('<script defer src="https://x.test/a.js">while (true);</script>')).not.toContain('window.__lg(),')
})
