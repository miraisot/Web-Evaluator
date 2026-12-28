// Records how an exam answer is produced, for the admin's integrity review:
// pastes (with a sample of the text), large inserts that weren't typed,
// copying the problem text, time spent away from the exam window, typing
// activity per minute, extra screens and the Print Screen key.
//
// Events are batched and sent every 10 s to `log_client_events`, which only
// accepts them for the student's own open assignment (see
// supabase/migration_exam_tracking.sql). These are signals for a human to
// review, not proof: e.g. pasting text the student copied inside the exam
// itself is marked `internal` and doesn't count.

import type { OnMount } from '@monaco-editor/react'
import { supabase } from './supabase'
import { repeatEvery } from './timers'

type MonacoEditor = Parameters<OnMount>[0]
type Detail = Record<string, string | number | boolean>
/** `a` = the assignment it belongs to; missing in events kept by an older version of this page. */
interface TrackedEvent { kind: string; at: string; detail: Detail; a?: string }

export interface ExamTracker {
  /** Hook the Monaco editor (large inserts, copies made inside the editor). */
  attachEditor(editor: MonacoEditor): void
  /** Exams with several questions: what follows belongs to this one. */
  setQuestion(assignmentId: string): void
  /** Log an event from elsewhere (camera proctoring) through the same queue.
   *  It belongs to the exam as a whole: `opts.assignmentId`. */
  record(kind: string, detail?: Detail): void
  /** Full screen was left (true) or is back (false). `own`: their page's pop-up closed it. */
  setOutOfFullScreen(out: boolean, own?: boolean): void
  /** Text the page itself put on the clipboard: pasting it is allowed. */
  allowPaste(text: string): void
  /** Send everything recorded so far (call before submitting: the server
   *  stops accepting events once the exam session has ended). */
  flushNow(): Promise<void>
  stop(): void
}

const FLUSH_MS = 30_000
const ACTIVITY_MS = 60_000
const AWAY_MIN_MS = 2_000          // shorter blurs are noise
const LARGE_INSERT_CHARS = 150     // typed-looking insert this big = suspicious
const SAMPLE_CHARS = 1_500
const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

export function startExamTracker(opts: {
  /** With several questions: the first one, for what belongs to the whole exam. */
  assignmentId: string
  /** Whose events these are: what a reload cut off is kept for them only. */
  studentId?: string
  activeFile: () => string
  problemText: () => string
  /** The student came back after leaving the exam window (for a warning). */
  onAway?: (ms: number) => void
  /** A paste or drop from outside the exam was blocked (for a notice). */
  onBlocked?: (what: 'paste' | 'file' | 'drop') => void
  /** Exams: block outside pastes / drops. Otherwise they're only logged. */
  blockOutside?: boolean
}): ExamTracker {
  const queue: TrackedEvent[] = []
  // A reload or a closed tab cancels the last request, so what is still
  // waiting is kept on this computer and sent when the exam opens again.
  const unsentKey = opts.studentId ? `web-eval:unsent:${opts.assignmentId}:${opts.studentId}` : null
  const takeUnsent = () => {
    if (!unsentKey) return []
    try {
      const v = JSON.parse(localStorage.getItem(unsentKey) || '[]')
      localStorage.removeItem(unsentKey)
      return Array.isArray(v) ? (v as TrackedEvent[]) : []
    } catch { return [] }
  }
  queue.push(...takeUnsent())
  // Text copied inside the exam page: pasting it is normal editing. Kept for
  // the browser tab (sessionStorage) so a reload doesn't block it.
  const copiesKey = `web-eval:copies:${opts.assignmentId}`
  const recentCopies: string[] = (() => {
    try { const v = JSON.parse(sessionStorage.getItem(copiesKey) || '[]'); return Array.isArray(v) ? v.filter(x => typeof x === 'string') : [] } catch { return [] }
  })()
  let keys = 0
  let awaySince: number | null = null
  let outOfFullScreen = false // also counts as away, until they are back in it
  let leftFullScreen = false  // this time away began or went on outside full screen
  let lastPasteAt = 0
  let stopped = false
  const disposers: (() => void)[] = []

  let question = opts.assignmentId
  const started = new Set<string>()
  const push = (kind: string, detail: Detail = {}, a = question) => {
    if (stopped) return
    if (queue.length >= 500) queue.shift()
    queue.push({ kind, at: new Date().toISOString(), detail, a })
  }

  let flushing = false
  let sending: TrackedEvent[] = []
  /** Sends up to 100 queued events of one question. False = the server didn't take them
   *  (they go back to the front of the queue and are retried later). */
  async function flush(): Promise<boolean> {
    if (flushing || !queue.length) return true
    flushing = true
    const a = queue[0].a ?? opts.assignmentId
    let n = 1
    while (n < 100 && n < queue.length && (queue[n].a ?? opts.assignmentId) === a) n++
    const batch = sending = queue.splice(0, n)
    const { error } = await supabase.rpc('log_client_events', { p_assignment: a, p_events: batch.map(({ kind, at, detail }) => ({ kind, at, detail })) })
    if (error) queue.unshift(...batch.slice(0, Math.max(0, 500 - queue.length))) // retry later
    sending = []
    flushing = false
    return !error
  }

  const rememberCopy = (text: string) => {
    const t = norm(text)
    if (!t) return
    recentCopies.push(t)
    if (recentCopies.length > 30) recentCopies.shift()
    try { sessionStorage.setItem(copiesKey, JSON.stringify(recentCopies.map(c => c.slice(0, 20000)))) } catch { /* memory only */ }
  }
  const isInternal = (text: string) => {
    const t = norm(text)
    if (!t) return true
    if (recentCopies.some(c => c === t || (t.length > 20 && c.includes(t)))) return true
    // Copying sample data / text from the problem statement is allowed.
    return t.length > 10 && norm(opts.problemText()).includes(t)
  }

  // --- away from the exam window --------------------------------------------
  const markAway = () => { if (awaySince === null) awaySince = Date.now() }
  const markBack = () => {
    if (awaySince === null) return
    const away = Date.now() - awaySince
    awaySince = null
    if (leftFullScreen) {
      // No notice: the exam was locked meanwhile, and said why.
      leftFullScreen = false
      push('focus_lost', { away_ms: Math.round(away), fullscreen: true })
    } else if (away >= AWAY_MIN_MS) {
      push('focus_lost', { away_ms: Math.round(away) })
      opts.onAway?.(away)
    }
  }
  // Clicking into the preview iframe blurs the window too; hasFocus() stays
  // true then, because focus is still inside this page.
  const onBlur = () => setTimeout(() => { if (!document.hasFocus()) markAway() }, 0)
  const onFocus = () => { if (!outOfFullScreen) markBack() }
  const onVisibility = () => (document.visibilityState === 'hidden' ? markAway() : onFocus())

  // --- clipboard ------------------------------------------------------------
  const selectedText = (target: EventTarget | null): string => {
    const el = target as HTMLInputElement | HTMLTextAreaElement | null
    if (el && typeof el.selectionStart === 'number' && typeof el.value === 'string' && el.selectionEnd !== null) {
      return el.value.slice(el.selectionStart, el.selectionEnd)
    }
    return window.getSelection()?.toString() || ''
  }
  const onCopy = (e: ClipboardEvent) => {
    let text = ''
    try { text = e.clipboardData?.getData('text/plain') || '' } catch { /* not readable */ }
    if (!text) text = selectedText(e.target)
    if (!text) return
    rememberCopy(text)
    const inEditor = (e.target as Element | null)?.closest?.('.monaco-editor')
    if (!inEditor) push('copy', { chars: text.length, source: (e.target as Element | null)?.closest?.('[data-exam-problem]') ? 'problem' : 'page', [e.type === 'cut' ? 'cut' : 'copy']: true })
  }
  // Outside pastes are blocked: only text copied inside this exam (or the
  // problem's own text) can be pasted. Images and files never. The listener
  // runs in the capture phase on the document, so the editor never sees a
  // blocked paste. Blocked attempts are logged with a sample of the text.
  const blocking = opts.blockOutside === true
  const block = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation() }
  const hasFiles = (dt: DataTransfer | null) =>
    !!dt && (dt.files?.length > 0 || Array.from(dt.types || []).some(t => t === 'Files' || t.startsWith('image/')))
  const onPaste = (e: ClipboardEvent) => {
    if (blocking && hasFiles(e.clipboardData)) {
      block(e)
      push('paste', { blocked: true, internal: false, chars: 0, file: opts.activeFile(), kind: 'file_or_image' })
      opts.onBlocked?.('file')
      return
    }
    let text = ''
    try { text = e.clipboardData?.getData('text/plain') || '' } catch { /* not readable */ }
    if (!text) return
    const internal = isInternal(text)
    if (!internal && !blocking) {
      // Not an exam: allowed, but logged with a sample as before.
      lastPasteAt = Date.now()
      if (text.length >= 15) push('paste', { chars: text.length, lines: text.split('\n').length, file: opts.activeFile(), internal: false, sample: text.slice(0, SAMPLE_CHARS) })
      return
    }
    if (!internal) {
      block(e)
      push('paste', {
        blocked: true, internal: false,
        chars: text.length, lines: text.split('\n').length, file: opts.activeFile(),
        sample: text.slice(0, SAMPLE_CHARS),
      })
      opts.onBlocked?.('paste')
      return
    }
    lastPasteAt = Date.now()
    if (text.length < 20) return
    push('paste', { chars: text.length, lines: text.split('\n').length, file: opts.activeFile(), internal: true })
  }
  // Drag-and-drop from outside (files, or text from another app) is blocked too.
  const onDragOver = (e: DragEvent) => { if (blocking && hasFiles(e.dataTransfer)) block(e) }
  const onDrop = (e: DragEvent) => {
    if (!blocking) return
    const dt = e.dataTransfer
    let text = ''
    try { text = dt?.getData('text/plain') || '' } catch { /* not readable */ }
    if (hasFiles(dt) || (text && !isInternal(text))) {
      block(e)
      push('paste', { blocked: true, internal: false, chars: text.length, file: opts.activeFile(), kind: 'drop', sample: text.slice(0, SAMPLE_CHARS) })
      opts.onBlocked?.('drop')
    }
  }

  // --- typing activity --------------------------------------------------------
  const onKeyDown = (e: KeyboardEvent) => { if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Enter') keys++ }
  const onKeyUp = (e: KeyboardEvent) => { if (e.key === 'PrintScreen') push('print_screen', {}) }

  window.addEventListener('blur', onBlur)
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onVisibility)
  document.addEventListener('copy', onCopy)
  document.addEventListener('cut', onCopy)
  document.addEventListener('paste', onPaste, true)
  document.addEventListener('dragover', onDragOver, true)
  document.addEventListener('drop', onDrop, true)
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('keyup', onKeyUp, true)
  disposers.push(() => {
    window.removeEventListener('blur', onBlur)
    window.removeEventListener('focus', onFocus)
    document.removeEventListener('visibilitychange', onVisibility)
    document.removeEventListener('copy', onCopy)
    document.removeEventListener('cut', onCopy)
    document.removeEventListener('paste', onPaste, true)
    document.removeEventListener('dragover', onDragOver, true)
    document.removeEventListener('drop', onDrop, true)
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('keyup', onKeyUp, true)
  })

  const activityTimer = setInterval(() => {
    if (keys > 0) push('activity', { keys })
    keys = 0
  }, ACTIVITY_MS)
  // Every 30–40 s (jitter spreads many students out); after failures it waits
  // longer (60 s, 120 s) instead of retrying into a struggling server. Events
  // wait in the queue meanwhile, and submit / page close still send them.
  const flushAll = async () => {
    // One request per question worked on since the last time, usually one.
    for (let i = 0; i < 10 && queue.length; i++) if (!(await flush())) return false
    return true
  }
  const stopFlushing = repeatEvery(flushAll, { baseMs: FLUSH_MS, jitterMs: 10_000, maxMs: 120_000 })
  const closeOff = () => { markBack(); if (keys > 0) push('activity', { keys }); keys = 0 }
  const onPageHide = () => {
    closeOff()
    const waiting = [...sending, ...queue]
    if (unsentKey && waiting.length) {
      try { localStorage.setItem(unsentKey, JSON.stringify(waiting)); return } catch { /* full: try to send */ }
    }
    void flush()
  }
  // The browser kept the page and shows it again: the queue is still here.
  const onPageShow = (e: PageTransitionEvent) => {
    if (!e.persisted) return
    takeUnsent()
    if (outOfFullScreen) { leftFullScreen = true; markAway() }
  }
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', onPageShow)
  disposers.push(() => { clearInterval(activityTimer); stopFlushing(); window.removeEventListener('pagehide', onPageHide); window.removeEventListener('pageshow', onPageShow) })

  // Start marker (lets the admin tell "no events" from "not tracked") + screens.
  const isExtended = () => (window.screen as Screen & { isExtended?: boolean }).isExtended === true
  let extended = isExtended()
  const start = () => {
    if (started.has(question)) return
    started.add(question)
    push('tracker_started', { screens: extended ? 2 : 1, width: window.screen.width, height: window.screen.height })
  }
  start()
  if (extended) push('multi_screen', { screens: 2 })
  // A screen plugged in mid-exam: re-check every 5 s, log each time one appears.
  const screenTimer = setInterval(() => {
    const now = isExtended()
    if (now && !extended) push('multi_screen', { screens: 2 })
    extended = now
  }, 5000)
  disposers.push(() => clearInterval(screenTimer))
  void flush()

  return {
    setQuestion(assignmentId) {
      if (assignmentId === question) return
      if (keys > 0) push('activity', { keys })
      keys = 0
      question = assignmentId
      start()
    },
    record(kind, detail = {}) { push(kind, detail, opts.assignmentId) },
    setOutOfFullScreen(out, own = false) {
      if (out && own) return
      if (out && !outOfFullScreen) { outOfFullScreen = leftFullScreen = true; markAway() }
      if (!out && outOfFullScreen) { outOfFullScreen = false; markBack(); void flush() }
    },
    allowPaste: rememberCopy,
    attachEditor(editor) {
      const d1 = editor.onDidChangeModelContent(ev => {
        if (ev.isFlush || ev.isUndoing || ev.isRedoing) return
        if (Date.now() - lastPasteAt < 1000) return // the paste listener already logged it
        for (const c of ev.changes) {
          if (c.text.length >= LARGE_INSERT_CHARS) {
            push('large_insert', { chars: c.text.length, file: opts.activeFile(), sample: c.text.slice(0, SAMPLE_CHARS) })
          }
        }
      })
      // Copies inside the editor (Monaco may not expose the text to the
      // document-level copy event): remember the selection on Ctrl/Cmd+C/X.
      const d2 = editor.onKeyDown(ev => {
        const k = ev.browserEvent.key.toLowerCase()
        if ((ev.ctrlKey || ev.metaKey) && (k === 'c' || k === 'x')) {
          const model = editor.getModel()
          for (const sel of editor.getSelections() || []) {
            const t = model?.getValueInRange(sel)
            if (t) rememberCopy(t)
          }
        }
      })
      disposers.push(() => { d1.dispose(); d2.dispose() })
    },
    async flushNow() {
      markBack()
      if (keys > 0) push('activity', { keys })
      keys = 0
      for (let i = 0; i < 15 && queue.length; i++) {
        while (flushing) await new Promise(r => setTimeout(r, 50))
        const before = queue.length
        await flush()
        if (queue.length >= before) break // failed; don't block submitting
      }
    },
    stop() {
      closeOff()
      void flushAll()
      stopped = true
      disposers.splice(0).forEach(d => d())
    },
  }
}
