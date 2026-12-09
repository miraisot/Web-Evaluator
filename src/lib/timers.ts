// Repeating timers that are kind to the server when hundreds of students (or
// several admin tabs) run the same page at once.
//
// - Jitter: each run waits `baseMs` plus a random 0..`jitterMs`, so 300
//   clients opened in the same minute don't all call the server in the same
//   second.
// - Backoff: when a run reports failure (returns false), the next waits
//   longer (base × 2, × 4 …, at most `maxMs`), so a struggling server isn't
//   hit harder by retries. The first success goes back to `baseMs`.
// - pauseWhenHidden: skip runs while the tab is hidden (admin pages).

export interface RepeatOptions {
  baseMs: number
  jitterMs?: number
  /** Upper bound for the backoff delay (default: 4 × baseMs). */
  maxMs?: number
  pauseWhenHidden?: boolean
}

export function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

/**
 * Calls `fn` again and again (never two at once) until the returned stop
 * function is called. `fn` may return false to say "failed: back off".
 */
export function repeatEvery(fn: () => unknown, opts: RepeatOptions): () => void {
  const jitter = opts.jitterMs ?? 0
  const maxMs = opts.maxMs ?? opts.baseMs * 4
  let failures = 0
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const schedule = () => {
    if (stopped) return
    const base = Math.min(maxMs, opts.baseMs * 2 ** failures)
    timer = setTimeout(run, base + randomBetween(0, jitter))
  }
  let running = false
  const run = async () => {
    if (stopped || running) return
    if (opts.pauseWhenHidden && typeof document !== 'undefined' && document.hidden) { schedule(); return }
    running = true
    let ok = true
    try { ok = (await fn()) !== false } catch { ok = false }
    running = false
    failures = ok ? 0 : failures + 1
    schedule()
  }
  schedule()
  // Paused while hidden: refresh as soon as the tab is shown again.
  const onVisible = () => {
    if (stopped || document.hidden) return
    if (timer) clearTimeout(timer)
    void run()
  }
  if (opts.pauseWhenHidden && typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    if (opts.pauseWhenHidden && typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
  }
}
