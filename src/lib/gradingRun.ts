import { useSyncExternalStore } from 'react'
import { supabase } from './supabase'
import { gradeSubmission } from './aiGrade'
import { withRetry } from './retry'
import { toast } from './toast'
import type { Evaluation } from './types'

// Grading many submissions, one after the other. It lives outside the pages,
// so it carries on while the admin looks at something else. Only one run at a
// time. A regrade first copies the old grades, so they can be put back.

const GRADE_INTERVAL_MS = 5000 // 12 RPM — under Gemini free tier 15 RPM
export const gradingMinutes = (n: number) => Math.max(1, Math.ceil(n * GRADE_INTERVAL_MS / 60_000))

export interface GradeTarget { id: string; label: string }
export type GradeShown = Pick<Evaluation, 'total' | 'max_total' | 'graded_at' | 'pending_manual'>

interface Run {
  running: boolean
  stopping: boolean
  regrade: boolean
  total: number
  done: number
  failed: number
  /** Graded by hand while it ran: that grade was kept. */
  kept: number
  current: string | null
  note: string | null
  /** Old grades that can still be put back. */
  undoable: number
  undoing: boolean
}
const IDLE: Run = { running: false, stopping: false, regrade: false, total: 0, done: 0, failed: 0, kept: 0, current: null, note: null, undoable: 0, undoing: false }

let run = IDLE
let runId = 0
/** submission → its grade before the regrade, and when the new one was saved. */
let old = new Map<string, { grade: Evaluation; replacedAt: string }>()
const watchers = new Set<() => void>()
const gradeWatchers = new Set<(submissionId: string, grade: GradeShown) => void>()
const set = (next: Partial<Run>) => { run = { ...run, ...next }; watchers.forEach(w => w()) }
const tell = (id: string, g: GradeShown) => gradeWatchers.forEach(w => w(id, g))

export const gradingNow = () => run
export function useGradingRun(): Run {
  return useSyncExternalStore(w => { watchers.add(w); return () => watchers.delete(w) }, () => run)
}
/** Called with every grade as it is saved, so a list on screen stays right. */
export function onGraded(w: (submissionId: string, grade: GradeShown) => void): () => void {
  gradeWatchers.add(w)
  return () => { gradeWatchers.delete(w) }
}

const ask = (e: BeforeUnloadEvent) => e.preventDefault()

export function stopGrading(): void { if (run.running) set({ stopping: true }) }
export function closeGrading(): void { if (!run.running && !run.undoing) { old = new Map(); set(IDLE) } }
/** Someone else signed in, or signed out: nothing of the run may stay. */
export function resetGrading(): void { runId++; old = new Map(); window.removeEventListener('beforeunload', ask); set(IDLE) }

/** Waits, but not longer than until Stop is pressed. */
async function pause(ms: number, me: number): Promise<void> {
  const until = Date.now() + ms
  while (Date.now() < until && me === runId && !run.stopping) await new Promise(r => setTimeout(r, Math.min(200, until - Date.now())))
}

async function gradesOf(ids: string[]): Promise<Map<string, Evaluation>> {
  const out = new Map<string, Evaluation>()
  for (let i = 0; i < ids.length; i += 100) {
    for (const e of await withRetry(() => supabase.from('evaluations').select('*').in('submission_id', ids.slice(i, i + 100))) as Evaluation[]) out.set(e.submission_id, e)
  }
  return out
}

export async function startGrading(o: { targets: GradeTarget[]; instructions: string; gradedBy: string | null; regrade?: boolean }): Promise<void> {
  if (run.running || run.undoing) return
  const { targets } = o, regrade = !!o.regrade
  const me = ++runId
  old = new Map()
  set({ ...IDLE, running: true, regrade, total: targets.length, current: regrade ? 'Keeping a copy of the old grades…' : null })
  window.addEventListener('beforeunload', ask)

  let note: string | null = null
  try {
    // No copy, no regrade: an old grade must never be lost to a failed read.
    const before = regrade ? await gradesOf(targets.map(t => t.id)) : new Map<string, Evaluation>()
    for (const [i, t] of targets.entries()) {
      if (me !== runId || run.stopping) break
      set({ current: t.label })
      const fatal = await gradeOne(t, before.get(t.id), o, me)
      if (me !== runId) return
      if (fatal) { note = fatal; break }
      set({ current: null })
      if (i < targets.length - 1) await pause(GRADE_INTERVAL_MS, me)
    }
  } catch (e) {
    note = `The old grades could not be copied, so nothing was regraded: ${(e as Error).message}`
  }
  if (me !== runId) return
  window.removeEventListener('beforeunload', ask)
  set({ running: false, stopping: false, current: null, undoable: old.size, note: note
    ?? (run.failed ? 'The reasons are in System → Failed grading, where you can try them again.' : null) })
  if (note) toast.error(note)
  else toast.success(`${regrade ? 'Regrading' : 'Grading'} finished: ${run.done} of ${run.total} done.`)
}

/** Grades one, waiting out rate limits. Returns a reason when the rest would fail too. */
async function gradeOne(t: GradeTarget, before: Evaluation | undefined, o: { instructions: string; gradedBy: string | null; regrade?: boolean }, me: number): Promise<string | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await gradeSubmission({ submissionId: t.id, gradedBy: o.gradedBy, instructions: o.instructions, force: !!o.regrade })
      if (me !== runId) return null
      set({ done: run.done + 1 })
      tell(t.id, { total: r.total, max_total: r.max_total, graded_at: new Date().toISOString(), pending_manual: r.pending_manual ?? 0 })
      if (before) {
        const now = await withRetry(() => supabase.from('evaluations').select('updated_at').eq('submission_id', t.id).maybeSingle()).catch(() => null) as { updated_at: string } | null
        if (me === runId && now) old.set(t.id, { grade: before, replacedAt: now.updated_at })
      }
      return null
    } catch (e) {
      if (me !== runId) return null
      const err = e as Error & { status?: number; retryAfterMs?: number }
      if (err.status === 429 && attempt < 4 && !run.stopping) {
        set({ current: `${t.label} (waiting: Gemini asked to slow down)` })
        await pause(err.retryAfterMs ?? 2000 * 2 ** attempt, me)
        if (me === runId && !run.stopping) continue
        return null // stopped while waiting: not tried again, not a failure
      }
      if (err.status === 409) { set({ kept: run.kept + 1 }); return null }
      set({ failed: run.failed + 1 })
      console.error('[grading]', t.id, err)
      // Switched off, paused because Gemini is down, or signed out.
      return err.status === 503 || err.status === 401 || err.status === 403 ? err.message : null
    }
  }
}

/** Puts the grades from before the last regrade back, except where someone changed the new one since. */
export async function undoRegrade(): Promise<void> {
  if (run.running || run.undoing || !old.size) return
  const me = runId
  set({ undoing: true })
  const list = [...old]
  let back = 0, changed = 0, failed = 0
  for (let i = 0; i < list.length; i += 5) {
    await Promise.all(list.slice(i, i + 5).map(async ([id, { grade, replacedAt }]) => {
      try {
        const rows = await withRetry(() => supabase.from('evaluations').update(grade).eq('id', grade.id).eq('updated_at', replacedAt).select('id')) as unknown[]
        if (me !== runId) return
        old.delete(id)
        if (!rows.length) { changed++; return }
        back++
        tell(id, grade)
      } catch { failed++ }
    }))
    if (me !== runId) return
  }
  const text = `${back} old grade(s) are back.`
    + (changed ? ` ${changed} were changed since the regrade and were left alone.` : '')
    + (failed ? ` ${failed} could not be put back; try again.` : '')
  if (failed) { set({ undoing: false, undoable: old.size, note: text }); toast.error(text) }
  else { set(IDLE); toast.success(text) }
}
