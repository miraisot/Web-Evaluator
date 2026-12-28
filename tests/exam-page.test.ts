// The coding exam page: tabs, Run, and time spent outside full screen.
import { readdirSync, readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isExamTest } from '../src/lib/types'
import { nextRun, showsNothing, tabLabel, tabOrder, withAllThree } from '../src/lib/codeQuestion'

const sent = vi.hoisted(() => [] as { kind: string; detail: Record<string, unknown> }[])
vi.mock('../src/lib/supabase', () => ({ supabase: { rpc: async (_: string, a: { p_events: typeof sent }) => { sent.push(...a.p_events); return { error: null } } } }))

it('always has an HTML, a CSS and a JS tab, in that order', () => {
  expect(tabOrder(Object.keys(withAllThree({ 'script.js': 'x' })))).toEqual(['index.html', 'styles.css', 'script.js'])
  const own = { 'main.css': 'a', 'index.html': 'b', 'about.html': 'c', 'app.js': 'd' }
  expect(withAllThree(own)).toEqual(own)
  expect(tabOrder(Object.keys(own))).toEqual(['index.html', 'about.html', 'main.css', 'app.js'])
  expect(Object.keys(own).map(f => tabLabel(f, Object.keys(own)))).toEqual(['CSS', 'index.html', 'about.html', 'JS'])
})

it('a test with a time limit is an exam, also in the default category', () => {
  const open = (hours: number, more = {}) => ({ starts_at: '2026-12-28T10:00:00Z', ends_at: new Date(Date.parse('2026-12-28T10:00:00Z') + hours * 3_600_000).toISOString(), ...more })
  const homework = { title: 'JU End Sem Set A Q1', category: 'Assignments' as const }
  expect([0.5, 2, 4, 12].map(h => isExamTest(open(h), homework))).toEqual([true, true, true, true])
  expect([13, 24, 48, 336].map(h => isExamTest(open(h), homework))).toEqual([false, false, false, false])
  expect(isExamTest(open(336, { require_admission: true }), homework)).toBe(true)
  expect(isExamTest(open(336, { seb_config_id: 's' }), homework)).toBe(true)
  expect(isExamTest(open(336), { title: 'x', category: 'Mid-Term' })).toBe(true)
})

it('Run uses the files of that moment, and starts over when nothing changed', () => {
  const files = { 'index.html': 'a' }
  const one = nextRun(null, files), two = nextRun(one, files), three = nextRun(two, { 'index.html': 'b' })
  expect([one, two, three].map(r => [r.n, r.restart])).toEqual([[1, 0], [2, 1], [3, 1]])
  expect(three.files['index.html']).toBe('b')
})

it('knows a page with nothing to look at', () => {
  for (const empty of ['', '<!doctype html>\n<html><head><title>x</title><style>a{}</style></head><body><!-- here --><script>let a = "<p>"</script></body></html>']) expect(showsNothing(empty), empty).toBe(true)
  for (const page of ['<h1>Hi</h1>', '<body><div id="app"></div></body>', 'text']) expect(showsNothing(page), page).toBe(false)
})

it('the exam page never opens a browser pop-up: it would close full screen', () => {
  const files = ['src/pages/Solve.tsx', ...readdirSync('src/components/exam').map(f => `src/components/exam/${f}`), 'src/components/QuizTaker.tsx']
  for (const f of files) {
    const code = readFileSync(f, 'utf8').replace(/\/\/.*|\{\/\*[\s\S]*?\*\/\}|\/\*[\s\S]*?\*\//g, '').replace(/like prompt\(\)/g, '')
    // The one alert is for Safe Exam Browser, after the exam is handed in.
    expect([...code.matchAll(/(?<![\w.])(alert|confirm|prompt)\(/g)].map(m => m[1]), f).toEqual(f.endsWith('Solve.tsx') ? ['alert'] : [])
  }
})

const listeners: Record<string, (() => void)[]> = {}
const page = { addEventListener: (k: string, f: () => void) => { (listeners[k] ??= []).push(f) }, removeEventListener: () => {} }
let focused = true
const fire = (k: string, e = {}) => { listeners[k]?.forEach(f => (f as (e: object) => void)(e)); vi.advanceTimersByTime(1) }
beforeEach(() => {
  vi.useFakeTimers(); sent.length = 0; focused = true
  for (const k of Object.keys(listeners)) delete listeners[k]
  vi.stubGlobal('window', { ...page, screen: { width: 1, height: 1 } })
  vi.stubGlobal('document', { ...page, hasFocus: () => focused, visibilityState: 'visible' })
  const kept = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v) }, removeItem: (k: string) => { kept.delete(k) } })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => {} })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('records time outside full screen once, also when the window was left too', async () => {
  const { startExamTracker } = await import('../src/lib/examTracker')
  const onAway = vi.fn()
  const t = startExamTracker({ assignmentId: 'a', activeFile: () => '', problemText: () => '', onAway })
  const flush = async () => { const done = t.flushNow(); await vi.advanceTimersByTimeAsync(300); await done }
  const lost = () => sent.filter(e => e.kind === 'focus_lost').map(e => e.detail)

  t.setOutOfFullScreen(true)
  focused = false; fire('blur'); vi.advanceTimersByTime(5000)
  focused = true; fire('focus'); vi.advanceTimersByTime(3000) // back in the window, still not in full screen
  t.setOutOfFullScreen(false)
  await flush()
  expect(lost()).toHaveLength(1)
  expect(lost()[0]).toMatchObject({ fullscreen: true })
  expect(lost()[0].away_ms).toBeGreaterThanOrEqual(8000)
  expect(onAway).not.toHaveBeenCalled()

  // Their own page's pop-up does not count; leaving the window still does.
  t.setOutOfFullScreen(true, true); vi.advanceTimersByTime(4000); t.setOutOfFullScreen(false)
  focused = false; fire('blur'); vi.advanceTimersByTime(3000); focused = true; fire('focus')
  await flush()
  expect(lost()).toHaveLength(2)
  expect(lost()[1].fullscreen).toBeUndefined()
  expect(onAway).toHaveBeenCalledTimes(1)
})

it('a reload does not lose what was not sent yet, and only its owner sends it', async () => {
  const { startExamTracker } = await import('../src/lib/examTracker')
  const open = (studentId: string) => startExamTracker({ assignmentId: 'a', studentId, activeFile: () => '', problemText: () => '' })
  const lost = () => sent.filter(e => e.kind === 'focus_lost')
  const settle = () => vi.advanceTimersByTimeAsync(300)

  open('s1').setOutOfFullScreen(true); await settle()
  vi.advanceTimersByTime(4000)
  fire('pagehide') // reloaded while the exam was locked
  await settle()
  expect(lost()).toHaveLength(0)
  for (const k of Object.keys(listeners)) delete listeners[k]

  open('s2'); await settle()
  expect(lost()).toHaveLength(0)
  open('s1'); await settle()
  expect(lost()).toHaveLength(1)
  expect(lost()[0].detail).toMatchObject({ fullscreen: true })
  open('s1'); await settle()
  expect(lost()).toHaveLength(1)
})

it('coming back to full screen is sent at once', async () => {
  const { startExamTracker } = await import('../src/lib/examTracker')
  const t = startExamTracker({ assignmentId: 'a', studentId: 's1', activeFile: () => '', problemText: () => '' })
  await vi.advanceTimersByTimeAsync(300)
  t.setOutOfFullScreen(true); vi.advanceTimersByTime(2500); t.setOutOfFullScreen(false)
  await vi.advanceTimersByTimeAsync(300)
  expect(sent.filter(e => e.kind === 'focus_lost')).toHaveLength(1)
})
