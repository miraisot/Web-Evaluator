import { useEffect, useRef, useState } from 'react'
import { Link, useParams, useNavigate } from 'react-router-dom'
import { toast } from '../lib/toast'
import Dialog from '../components/Dialog'
import { forgetPages } from '../lib/pageState'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import type CodeEditor from '../components/CodeEditor'
import { askConfirm } from '../components/ask'
import CodeWorkspace, { RunButton } from '../components/exam/CodeWorkspace'
import FullScreenLock from '../components/exam/FullScreenLock'
import { defaultCodeFiles, nextRun, withAllThree, type CodeRun } from '../lib/codeQuestion'
import { leaveFullScreen, useFullScreen } from '../lib/fullScreen'
import QuizTaker from '../components/QuizTaker'
import { isAnswered, normalizeQuiz } from '../lib/quiz'
import { gradeSubmission } from '../lib/aiGrade'
import { exitExam, inSafeExamBrowser, showExamDone } from '../lib/seb'
import { attendanceCheckin, examHeartbeat, myAttendance, openExamSession, reentryStatus, requestAdmission } from '../lib/examGate'
import { GATE_MESSAGES, selectExamTokenFor, type GateFailure } from '../lib/examSession'
import { randomBetween, repeatEvery } from '../lib/timers'
import { sleep, withRetry } from '../lib/retry'
import { isAuthError, refreshLogin, signOutLocal } from '../lib/authRecovery'
import { startExamTracker, type ExamTracker } from '../lib/examTracker'
import ExamStartCheck, { type ProctoringSettings } from '../components/ExamStartCheck'
import ProctoringPanel, { type ProctoringPanelHandle } from '../components/ProctoringPanel'
import type { Assignment, FileMap, MyAttendance, Project, ProjectAsset, ProjectType } from '../lib/types'
import { allowsCodeSuggestions, attendanceModeOf, categoryFor } from '../lib/types'
import AttendanceBadge, { attendanceSentence } from '../components/AttendanceBadge'

type AssignmentRow = Assignment & { project: Project }

// How often unsent changes go to the server. Each change is saved on this
// computer at once; this only paces the server copy (fewer requests at scale).
const SERVER_AUTOSAVE_MS = 30_000

// Work kept on this computer. The key includes the student: lab computers are
// shared, and the next student on a public assignment must not get this one's.
function draftKey(id: string, studentId: string) { return `web-eval:draft:${id}:${studentId}` }
// Key used before it included the student.
function oldDraftKey(id: string) { return `web-eval:draft:${id}` }

export default function Solve() {
  const { assignmentId } = useParams()
  const nav = useNavigate()
  const { profile } = useAuth()

  const [assignment, setAssignment] = useState<AssignmentRow | null>(null)
  const [assets, setAssets] = useState<ProjectAsset[]>([])
  const [files, setFiles] = useState<FileMap>(() => defaultCodeFiles('html'))
  const [folders, setFolders] = useState<string[]>([])  // empty folders the student made
  const [run, setRun] = useState<CodeRun | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [remaining, setRemaining] = useState<string>('')
  const [alreadySubmittedAt, setAlreadySubmittedAt] = useState<string | null>(null)
  // "During" attendance: this student's mark, from the database (null = not loaded / not a during exam).
  const [myAtt, setMyAtt] = useState<MyAttendance | null>(null)
  const [autoSubmitted, setAutoSubmitted] = useState<null | 'ok' | 'fail'>(null)
  // Safe Exam Browser gate: why the exam session couldn't be opened, whether
  // one is open, and why it ended if the server ended it mid-exam.
  const [gateError, setGateError] = useState<GateFailure | null>(null)
  const [examSessionOpen, setExamSessionOpen] = useState(false)
  const [sessionLost, setSessionLost] = useState<string | null>(null)
  // Integrity notice / camera check before the exam, and camera proctoring.
  const [proctoring, setProctoring] = useState<ProctoringSettings | null>(null)
  const [startDone, setStartDone] = useState(false)
  const [camStream, setCamStream] = useState<MediaStream | null>(null)
  const proctorRef = useRef<ProctoringPanelHandle>(null)
  // Student-facing notices from the tracker: back after leaving the window,
  // and a blocked outside paste / drop.
  const [awayNotice, setAwayNotice] = useState<number | null>(null)
  const [blockedNotice, setBlockedNotice] = useState<string | null>(null)
  // After a successful auto-submit inside SEB, close SEB via the quit URL
  // (a short pause so the student can read the banner).
  useEffect(() => {
    if (autoSubmitted !== 'ok' || !inSafeExamBrowser()) return
    const t = setTimeout(() => { void exitExam() }, 5000)
    return () => clearTimeout(t)
  }, [autoSubmitted])
  // Keep the exam session alive; if the server ended it (another device took
  // over, admin released it), stop the student working on a dead session.
  useEffect(() => {
    if (!examSessionOpen || !assignmentId) return
    let stopped = false
    const beat = async () => {
      const reason = await examHeartbeat(assignmentId)
      if (!stopped && reason && reason !== 'submitted') setSessionLost(reason)
    }
    // 40–50 s: well inside the 90 s after which the server stops treating the
    // session as live (second-device check); jitter spreads 300 clients out.
    const stop = repeatEvery(beat, { baseMs: 40_000, jitterMs: 10_000 })
    return () => { stopped = true; stop() }
  }, [examSessionOpen, assignmentId])
  const [autoSubmitError, setAutoSubmitError] = useState<string | null>(null)
  // 'pending' = changed and kept on this computer, not yet sent to the server.
  const [saveStatus, setSaveStatus] = useState<'idle' | 'pending' | 'saving' | 'saved' | 'offline' | 'refused' | 'signedout'>('idle')
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null)

  // Keep latest files/profile for the auto-submit timer without re-arming it.
  const filesRef = useRef(files)
  useEffect(() => { filesRef.current = files }, [files])
  const foldersRef = useRef(folders)
  useEffect(() => { foldersRef.current = folders }, [folders])
  const didSubmitRef = useRef(false)
  const warnedRef = useRef(false)
  const [warnLast60, setWarnLast60] = useState(false)
  const [hurry, setHurry] = useState<null | 'soon' | 'last'>(null) // colour of the clock
  // Autosave bookkeeping — "dirty" means we have unsaved local edits.
  const dirtyRef = useRef(false)
  const inFlightRef = useRef(false)
  // Sends the current draft to the server now (set by the autosave effect).
  const saveNowRef = useRef<(() => void) | null>(null)
  // When the draft was last sent (kept across effect re-runs so they never delay it).
  const lastSentAtRef = useRef(Date.now())
  const skipNextChangeRef = useRef(false) // suppress the first save after initial load

  // Requests from this page carry this part's own exam token (or none until
  // its session opens) — never one left over from another part. Declared
  // before the loading effect so it is in place for its first request.
  useEffect(() => {
    if (!assignmentId) return
    return selectExamTokenFor(assignmentId)
  }, [assignmentId])

  // Fetch assignment + project + assets
  useEffect(() => {
    (async () => {
      if (!assignmentId || !profile) return
      const [data, existing] = await Promise.all([
        withRetry(() => supabase
          .from('assignments')
          .select('*, project:projects(*)')
          .eq('id', assignmentId)
          .maybeSingle()),
        withRetry(() => supabase
          .from('submissions')
          .select('submitted_at')
          .eq('assignment_id', assignmentId)
          .eq('student_id', profile!.id)
          .maybeSingle()),
      ])
      if (!data) { setErr('Assignment not found or not visible'); setLoading(false); return }
      // The database hides the project until starts_at, and — for exams that
      // require Safe Exam Browser — until an exam session is open.
      let row = data as unknown as AssignmentRow
      const startsMs = new Date(row.starts_at).getTime()
      if (!row.project && Date.now() < startsMs) {
        setErr(`This assignment opens at ${new Date(row.starts_at).toLocaleString()}.`)
        setLoading(false)
        return
      }

      // Block if the student has already submitted this assignment.
      if (existing) {
        setAssignment(row)
        if (attendanceModeOf(row) === 'during') {
          void myAttendance(row.id).then(m => setMyAtt(m.get(row.id) ?? null))
        }
        setAlreadySubmittedAt((existing as { submitted_at: string }).submitted_at)
        setLoading(false)
        return
      }

      const windowOpen = Date.now() >= startsMs && Date.now() <= new Date(row.ends_at).getTime()
      // Attendance during the exam: never blocks. Records that the student
      // opened it (shown on the invigilator's sheet) and reads their mark.
      if (attendanceModeOf(row) === 'during' && windowOpen) {
        void attendanceCheckin(row.id).then(s => { if (s) setMyAtt(s) })
      }
      // Invigilator admission: the exam stays hidden until the student is
      // marked Present on the attendance sheet (checked by the database too).
      if (attendanceModeOf(row) === 'before' && windowOpen) {
        const st = await requestAdmission(row.id)
        if (st === 'waiting' || st === 'absent') {
          setGateError(st === 'absent' ? 'marked_absent' : 'awaiting_admission'); setLoading(false); return
        }
        if (st === null) { setGateError('error'); setLoading(false); return }
        if (st === 'present' && !row.project && !row.seb_config_id) {
          // Re-read now that admission unlocks the problem.
          const { data: again, error: againErr } = await supabase
            .from('assignments')
            .select('*, project:projects(*)')
            .eq('id', assignmentId)
            .maybeSingle()
          if (againErr) { setErr(againErr.message); setLoading(false); return }
          if (again) row = again as unknown as AssignmentRow
        }
      }
      const sebExamOpen = Boolean(row.seb_config_id) && windowOpen
      if (sebExamOpen) {
        const gate = await openExamSession(row.id)
        if (!gate.ok) {
          if ('redirecting' in gate) return // page reloads with the nonce; keep "Loading…"
          setGateError(gate.reason); setLoading(false); return
        }
        setExamSessionOpen(gate.required)
        // Re-read now that the session header unlocks the problem.
        const { data: again, error: againErr } = await supabase
          .from('assignments')
          .select('*, project:projects(*)')
          .eq('id', assignmentId)
          .maybeSingle()
        if (againErr) { setErr(againErr.message); setLoading(false); return }
        if (again) row = again as unknown as AssignmentRow
      }
      if (!row.project) { setErr('Assignment not found or not visible'); setLoading(false); return }
      setAssignment(row)
      // Together, now that the exam is unlocked. If the saved work can't be
      // read this throws. Never go on without it: the page would open empty
      // and the next autosave would replace the saved work.
      const [ps, a, d] = await Promise.all([
        withRetry(() => supabase.rpc('exam_proctoring_settings', { p_assignment: row.id }))
          .catch(e => { if (e.code === 'PGRST202') return null; throw e }), // before migration_proctoring.sql
        withRetry(() => supabase
          .from('project_assets')
          .select('*')
          .eq('project_id', row.project_id)),
        withRetry(() => supabase
          .from('submission_drafts')
          .select('files, folders, updated_at')
          .eq('assignment_id', assignmentId)
          .eq('student_id', profile!.id)
          .maybeSingle()),
      ])
      {
        const v = ps as { enabled?: boolean; snapshot_interval_s?: number } | null
        setProctoring({ enabled: Boolean(v?.enabled), snapshotIntervalS: v?.snapshot_interval_s ?? 60 })
      }

      setAssets((a as ProjectAsset[]) || [])

      // Resolve starting content: prefer whichever draft is newer — the
      // server-side draft (survives browser/device changes) or the local
      // one (survives transient network loss between autosaves).
      const type: ProjectType = row.project.project_type || 'html'
      // If the project ships its own starter files, use them AS-IS. Only
      // fall back to the built-in default scaffold when there are none —
      // otherwise we'd end up with duplicate roots (e.g. /App.jsx AND
      // /src/App.jsx) which confuses Sandpack's entry resolution.
      const projectStarter = row.project.starter_files || {}
      // Quizzes have no files: `files` holds the answers, keyed by question id.
      const starter = type === 'quiz'
        ? {}
        : Object.keys(projectStarter).length === 0
        ? defaultCodeFiles(type)
        : type === 'html' ? withAllThree(projectStarter) : projectStarter
      let serverDraft: { files: FileMap; folders: string[]; updated_at: string } | null = null
      {
        if (d) {
          serverDraft = {
            files: (d as { files: FileMap }).files || {},
            folders: ((d as { folders?: string[] }).folders) || [],
            updated_at: (d as { updated_at: string }).updated_at,
          }
        }
      }

      let localDraft: { files: FileMap; folders: string[]; at?: string } | null = null
      try {
        // The old key doesn't say whose work it is; for an assignment sent to
        // one student it can only be theirs.
        const raw = localStorage.getItem(draftKey(assignmentId, profile!.id))
          ?? (row.is_public ? null : localStorage.getItem(oldDraftKey(assignmentId)))
        if (raw) {
          const parsed = JSON.parse(raw)
          if (parsed && parsed.files) localDraft = { files: parsed.files, folders: parsed.folders || [], at: parsed.at }
          else if (parsed) localDraft = { files: parsed as FileMap, folders: [] }
        }
      } catch {}

      let use: { files: FileMap; folders: string[] } | null = null
      if (serverDraft && localDraft?.at) {
        use = new Date(localDraft.at) > new Date(serverDraft.updated_at)
          ? { files: localDraft.files, folders: localDraft.folders }
          : { files: serverDraft.files, folders: serverDraft.folders }
      } else if (serverDraft) {
        use = { files: serverDraft.files, folders: serverDraft.folders }
      } else if (localDraft) {
        use = { files: localDraft.files, folders: localDraft.folders }
      }
      // Work restored from this computer that the server doesn't have yet
      // (e.g. saved while the server refused it): send it right away instead
      // of waiting for the student's next keystroke.
      const localOnly = Boolean(use && localDraft && use.files === localDraft.files && (
        !serverDraft ||
        JSON.stringify(serverDraft.files) !== JSON.stringify(localDraft.files) ||
        JSON.stringify(serverDraft.folders || []) !== JSON.stringify(localDraft.folders || [])
      ))

      const initialFiles = use ? use.files : starter
      setFiles(initialFiles)
      if (use) setFolders(use.folders)
      if (serverDraft) {
        setLastSavedAt(new Date(serverDraft.updated_at))
        setSaveStatus('saved')
      }
      if (localOnly) {
        // Let the initial setFiles mark it dirty, and send it at the next check.
        lastSentAtRef.current = 0
      } else {
        // The initial setFiles above would otherwise mark the draft dirty; skip.
        skipNextChangeRef.current = true
      }
      setLoading(false)
    })().catch(e => {
      setErr(`This exam could not be loaded (${(e as Error).message}). Your saved work is safe.`)
      setLoading(false)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignmentId, profile?.id])

  // Persist draft locally (fast, synchronous safety net) and mark dirty for
  // the server-side autosave below. The `at` timestamp lets the next load
  // compare freshness against the server copy.
  useEffect(() => {
    // Only once the exam really loaded: on an error / gate screen `files` is
    // the empty default, and saving it would make an empty local draft that
    // looks newer than the student's real work on the server.
    if (!assignmentId || !profile || loading || !assignment || gateError || err || alreadySubmittedAt) return
    try {
      localStorage.setItem(
        draftKey(assignmentId, profile.id),
        JSON.stringify({ files, folders, at: new Date().toISOString() }),
      )
      if (!assignment.is_public) localStorage.removeItem(oldDraftKey(assignmentId))
    } catch {}
    if (skipNextChangeRef.current) { skipNextChangeRef.current = false; return }
    dirtyRef.current = true
    setSaveStatus(s => (s === 'offline' || s === 'refused' || s === 'saving' ? s : 'pending'))
  }, [files, folders, assignmentId, profile, loading, assignment, gateError, err, alreadySubmittedAt])

  // Server-side autosave: every 30 s if dirty and not already in flight, upsert
  // the current snapshot (every 5 s in the last 2 minutes before ends_at).
  // Every change is also written to localStorage at once (effect above), and
  // we flush straight away on Ctrl+S, page hide / unload and window blur, so a
  // last-moment tab close still ships the latest state. Submit and auto-submit
  // send the files themselves, so they never depend on this timer.
  useEffect(() => {
    if (!assignmentId || !profile || loading || alreadySubmittedAt || !assignment || gateError || err) return
    let cancelled = false
    const endsAt = new Date(assignment.ends_at).getTime()
    // Each student's own pace (30–40 s), so 300 pages don't save together.
    const autosaveMs = SERVER_AUTOSAVE_MS + randomBetween(0, 10_000)
    // Network errors in a row: each one doubles the wait (max 4×), so a
    // struggling server isn't hammered with retries. The work stays local.
    let failures = 0
    // Set once the login can't be renewed: stop calling the server until the
    // student signs in again (the work stays on this computer).
    let loginDead = false

    async function flush() {
      if (loginDead || !dirtyRef.current || inFlightRef.current) return
      inFlightRef.current = true
      dirtyRef.current = false
      lastSentAtRef.current = Date.now()
      setSaveStatus('saving')
      const payload = {
        assignment_id: assignmentId,
        student_id: profile!.id,
        files: filesRef.current,
        folders: foldersRef.current,
        updated_at: new Date().toISOString(),
      }
      const { error } = await supabase
        .from('submission_drafts')
        .upsert(payload, { onConflict: 'assignment_id,student_id' })
      inFlightRef.current = false
      if (cancelled) return
      if (error) {
        // Keep dirty so we retry; show "offline" so the student knows the
        // local save is still happening even if the server didn't take it.
        dirtyRef.current = true
        // An expired login (401 / JWT expired): renew it and retry within a
        // few seconds. If it can't be renewed, say so instead of "Offline".
        if (isAuthError(error)) {
          const r = await refreshLogin()
          if (cancelled) return
          if (r === 'expired') {
            loginDead = true
            setSaveStatus('signedout')
            return
          }
          lastSentAtRef.current = failures === 0 ? 0 : Date.now() // first time: retry on the next tick
          setSaveStatus('offline')
          failures = Math.min(failures + 1, 2)
          return
        }
        // 42501 = the database refused the save (exam session not valid for
        // this page): retrying won't help, a Reload will. Anything else is
        // treated as a network blip and simply retried.
        setSaveStatus(error.code === '42501' ? 'refused' : 'offline')
        failures = Math.min(failures + 1, 2)
        // eslint-disable-next-line no-console
        console.warn('[autosave] failed, will retry:', error.message)
      } else {
        failures = 0
        setLastSavedAt(new Date())
        setSaveStatus(dirtyRef.current ? 'pending' : 'saved')
      }
    }

    const tick = () => {
      const now = Date.now()
      const nearEnd = endsAt - now < 2 * 60_000
      if (nearEnd || now - lastSentAtRef.current >= autosaveMs * 2 ** failures) void flush()
    }
    const interval = setInterval(tick, 5000)
    const onVisibility = () => { if (document.visibilityState === 'hidden') void flush() }
    const onLeave = () => { void flush() }
    const onSaveKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault() // never open the browser's "Save page" dialog
        void flush()
      }
    }
    saveNowRef.current = () => { void flush() }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onLeave)
    window.addEventListener('beforeunload', onLeave)
    window.addEventListener('blur', onLeave)
    window.addEventListener('keydown', onSaveKey, true)
    return () => {
      cancelled = true
      clearInterval(interval)
      saveNowRef.current = null
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onLeave)
      window.removeEventListener('beforeunload', onLeave)
      window.removeEventListener('blur', onLeave)
      window.removeEventListener('keydown', onSaveKey, true)
    }
  }, [assignmentId, profile, loading, alreadySubmittedAt, assignment, gateError, err])

  // Waiting for an invigilator to approve re-entry: poll, then continue by
  // itself (a reload runs the gate again, which uses the approval).
  useEffect(() => {
    if (gateError !== 'needs_approval' || !assignmentId) return
    let stopped = false
    const check = async () => {
      const st = await reentryStatus(assignmentId)
      if (stopped) return
      if (st === 'approved') {
        try { sessionStorage.removeItem(`web-eval:exam-nonce-redirect:${assignmentId}`) } catch { /* ok */ }
        window.location.reload()
      } else if (st === 'denied') {
        setGateError('reentry_denied')
      }
      return st !== null // null = request failed: back off
    }
    const stop = repeatEvery(check, { baseMs: 5000, jitterMs: 3000, maxMs: 30_000 })
    return () => { stopped = true; stop() }
  }, [gateError, assignmentId])

  // Waiting to be let in (or marked absent): poll; once marked Present, reload
  // so the problem loads.
  useEffect(() => {
    if ((gateError !== 'awaiting_admission' && gateError !== 'marked_absent') || !assignmentId) return
    let stopped = false
    const check = async () => {
      const st = await requestAdmission(assignmentId)
      if (st === null) return false // request failed: back off
      if (stopped) return
      if (st === 'present') {
        try { sessionStorage.removeItem(`web-eval:exam-nonce-redirect:${assignmentId}`) } catch { /* ok */ }
        window.location.reload()
      } else if (st === 'absent') setGateError('marked_absent')
      else if (st === 'waiting') setGateError('awaiting_admission')
    }
    const stop = repeatEvery(check, { baseMs: 5000, jitterMs: 3000, maxMs: 30_000 })
    return () => { stopped = true; stop() }
  }, [gateError, assignmentId])

  // Attendance during the exam: refresh the student's mark every 90–120 s so
  // the badge changes soon after the invigilator marks them (it only shows the
  // mark; counting is decided by the database). This used to be 30–40 s and was
  // the busiest call of the whole exam, for a badge that rarely changes.
  const duringExam = Boolean(assignment) && attendanceModeOf(assignment!) === 'during'
  useEffect(() => {
    if (!duringExam || !assignmentId || gateError || err) return
    let stopped = false
    const check = async () => {
      if (document.hidden) return
      const m = await myAttendance(assignmentId)
      if (!stopped && m.has(assignmentId)) setMyAtt(m.get(assignmentId)!)
    }
    void check()
    const stop = repeatEvery(check, { baseMs: 90_000, jitterMs: 30_000, maxMs: 300_000 })
    return () => { stopped = true; stop() }
  }, [duringExam, assignmentId, gateError, err])

  // Activity tracking (pastes, focus loss, typing…) while the exam is open and
  // not yet submitted. See src/lib/examTracker.ts.
  const trackerRef = useRef<ExamTracker | null>(null)
  const editorRef = useRef<Parameters<NonNullable<Parameters<typeof CodeEditor>[0]['onMount']>>[0] | null>(null)
  const activeRef = useRef('')
  const examOpenNow = Boolean(assignment) && Date.now() <= new Date(assignment!.ends_at).getTime()
  // Exam rules (integrity notice, blocked outside pastes, away warning, no
  // right-click menu) apply to exams: SEB-locked assignments or anything not
  // in the "Assignments" (homework / practice) category. Activity is still
  // logged for every assignment.
  const isExam = Boolean(assignment) && (Boolean(assignment!.seb_config_id) || categoryFor(assignment!.project) !== 'Assignments')
  const requiresStartCheck = isExam || Boolean(proctoring?.enabled)
  // The integrity notice (and camera check) must be passed before the exam shows.
  const needsStartCheck = Boolean(assignment) && !loading && !gateError && !err && !alreadySubmittedAt
    && examOpenNow && requiresStartCheck && !startDone && proctoring !== null
  const trackingOn = Boolean(assignment) && !loading && !gateError && !err && !alreadySubmittedAt
    && !autoSubmitted && remaining !== 'Time up' && (startDone || !requiresStartCheck)
  useEffect(() => {
    if (!trackingOn || !assignment) return
    const problem = [
      assignment.project.description || '',
      ...normalizeQuiz(assignment.project.quiz).questions.flatMap(q => [q.prompt, ...q.options.map(o => o.text)]),
    ].join('\n')
    const tracker = startExamTracker({
      assignmentId: assignment.id,
      activeFile: () => activeRef.current,
      problemText: () => problem,
      blockOutside: isExam,
      onAway: ms => { if (isExam) setAwayNotice(Math.round(ms / 1000)) },
      onBlocked: what => {
        setBlockedNotice(what === 'file' ? 'Pasting images or files is not allowed in the exam.'
          : what === 'drop' ? 'Dragging content into the exam is blocked.'
          : 'Pasting from outside the exam is blocked. You can paste text you copied inside this exam.')
        setTimeout(() => setBlockedNotice(null), 5000)
      },
    })
    trackerRef.current = tracker
    if (editorRef.current) tracker.attachEditor(editorRef.current)
    return () => { tracker.stop(); trackerRef.current = null }
  }, [trackingOn, assignment, isExam])

  // Exams run in full screen. Outside it the exam is covered and nothing can be
  // typed, while the clock goes on. Safe Exam Browser fills the screen by itself.
  const mustFullScreen = trackingOn && requiresStartCheck && !inSafeExamBrowser()
  const fullScreen = useFullScreen()
  const locked = mustFullScreen && !fullScreen
  const wasFullScreen = useRef(false)
  // When the student's own page opened a browser pop-up, which closes full screen.
  const popupAt = useRef(0)
  const [closedByPopup, setClosedByPopup] = useState(false)
  useEffect(() => {
    if (!mustFullScreen) return
    if (fullScreen) {
      wasFullScreen.current = true
      setClosedByPopup(false)
      trackerRef.current?.setOutOfFullScreen(false)
      return
    }
    if (!wasFullScreen.current) return
    // The page's own message about the pop-up may arrive a moment later.
    const t = setTimeout(() => {
      const own = Date.now() - popupAt.current < 1500
      setClosedByPopup(own)
      trackerRef.current?.setOutOfFullScreen(true, own)
    }, 150)
    saveNowRef.current?.()
    return () => clearTimeout(t)
  }, [mustFullScreen, fullScreen])
  // Handed in, or gone to another page: give the screen back.
  useEffect(() => { if (autoSubmitted) leaveFullScreen() }, [autoSubmitted])
  useEffect(() => () => leaveFullScreen(), [])

  const runCode = () => { if (!locked) setRun(last => nextRun(last, filesRef.current)) }

  // Live countdown to ends_at — also fires auto-submit when it hits 0.
  useEffect(() => {
    if (!assignment || !profile) return
    const end = new Date(assignment.ends_at).getTime()
    // Only auto-submit if the page was opened BEFORE the deadline.
    // Reopening a closed assignment shouldn't trigger a (doomed) insert.
    const openedBeforeDeadline = Date.now() < end
    const tick = () => {
      const ms = end - Date.now()
      if (ms <= 0) {
        setRemaining('Time up')
        if (openedBeforeDeadline && !didSubmitRef.current) {
          didSubmitRef.current = true
          void autoSubmit()
        }
        return
      }
      const h = Math.floor(ms / 3_600_000)
      const m = Math.floor((ms % 3_600_000) / 60_000)
      const s = Math.floor((ms % 60_000) / 1_000)
      const two = (n: number) => String(n).padStart(2, '0')
      setRemaining(`${h ? `${h}:${two(m)}` : m}:${two(s)}`)
      setHurry(ms <= 60_000 ? 'last' : ms <= 300_000 ? 'soon' : null)
      // One-time nudge at ~60 seconds left so students know auto-submit is coming.
      if (ms <= 60_000 && !warnedRef.current) {
        warnedRef.current = true
        // Non-blocking toast via title + a flash in the header is enough;
        // we also show a dedicated banner below.
        setWarnLast60(true)
      }
    }
    tick()
    const t = setInterval(tick, 1000)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignment, profile])

  // Quizzes: choice questions are scored by the database on insert. Paragraph
  // answers are scored by Gemini; start that in the background so the student
  // isn't kept waiting. If it fails (rate limit, offline), the answers stay
  // "to review" and faculty can run AI grading or grade by hand.
  function aiGradeQuizInBackground(submissionId: string | undefined, answers: FileMap) {
    if (!submissionId || assignment?.project.project_type !== 'quiz') return
    const hasParagraph = normalizeQuiz(assignment.project.quiz).questions
      .some(q => q.type === 'paragraph' && isAnswered(q, answers))
    if (!hasParagraph) return
    gradeSubmission({ submissionId }).catch(e => {
      // eslint-disable-next-line no-console
      console.warn('[quiz ai-grade] skipped:', (e as Error).message)
    })
  }

  // Sends the submission once, however often it is called: the database keeps
  // one per student and assignment. "Already there" (23505) means an earlier
  // try did arrive and only its answer got lost, so that is a success.
  async function sendSubmission(answers: FileMap) {
    const { data, error } = await supabase
      .from('submissions')
      .insert({ assignment_id: assignment!.id, student_id: profile!.id, files: answers })
      .select('id')
      .single()
    if (error?.code !== '23505') return { id: (data as { id?: string } | null)?.id, error }
    const { data: first } = await supabase.from('submissions').select('id')
      .eq('assignment_id', assignment!.id).eq('student_id', profile!.id).maybeSingle()
    return { id: (first as { id?: string } | null)?.id, error: null }
  }

  async function autoSubmit() {
    if (!assignment || !profile) return
    const answers = filesRef.current
    // Send pending events first (the server refuses them after submitting);
    // the camera is only turned off once the submission is in.
    try { proctorRef.current?.endAlerts(); await trackerRef.current?.flushNow() } catch { /* never block the auto-submit */ }
    // The whole class submits in the same second, so try again on a busy server
    // for as long as the database still accepts it (30 s after the deadline).
    const lastTry = new Date(assignment.ends_at).getTime() + 26_000
    let sent = await sendSubmission(answers)
    while (sent.error && sent.error.code !== '42501' && Date.now() < lastTry) {
      if (isAuthError(sent.error) && (await refreshLogin()) === 'expired') break
      await sleep(randomBetween(1500, 4000))
      sent = await sendSubmission(answers)
    }
    const { id: submissionId, error } = sent
    if (error) {
      // eslint-disable-next-line no-console
      console.error('[auto-submit] failed:', error.code, error.message)
      setAutoSubmitted('fail')
      setAutoSubmitError(`${error.code ? `[${error.code}] ` : ''}${error.message}${error.hint ? ` — ${error.hint}` : ''}`)
      try {
        localStorage.setItem(
          `web-eval:expired:${assignment.id}`,
          JSON.stringify({ files: filesRef.current, at: new Date().toISOString() })
        )
      } catch {}
    } else {
      setAutoSubmitted('ok')
      forgetPages()
      proctorRef.current?.stop()
      aiGradeQuizInBackground(submissionId, answers)
      try { localStorage.removeItem(draftKey(assignment.id, profile.id)) } catch {}
      await supabase.from('submission_drafts').delete()
        .eq('assignment_id', assignment.id).eq('student_id', profile.id)
    }
  }

  function updateFile(name: string, v: string) {
    setFiles(f => ({ ...f, [name]: v }))
  }
  async function submit() {
    if (!assignment || !profile || submitting) return
    const end = new Date(assignment.ends_at).getTime()
    const start = new Date(assignment.starts_at).getTime()
    const now = Date.now()
    if (now < start) return toast.error('Not open yet')
    if (now > end) return toast.error('Submission window closed')
    const isQuiz = assignment.project.project_type === 'quiz'
    const qs = isQuiz ? normalizeQuiz(assignment.project.quiz).questions : []
    const left = qs.filter(q => !isAnswered(q, filesRef.current)).length
    const sure = await askConfirm({
      title: isQuiz ? 'Submit your answers?' : 'Submit your code?',
      text: <>
        {left > 0 && <p className="mb-2 text-warn">{left} of {qs.length} question(s) are unanswered.</p>}
        <p>You can submit only once, and you can't change anything afterwards.</p>
      </>,
      ok: 'Submit',
    })
    // The time may have run out while the question was open.
    if (!sure || didSubmitRef.current) return
    const answers = filesRef.current
    setSubmitting(true)
    try { proctorRef.current?.endAlerts(); await trackerRef.current?.flushNow() } catch { /* never block submitting */ }
    const { id: submissionId, error } = await sendSubmission(answers)
    setSubmitting(false)
    // Proctoring keeps running; the student can retry. Their work stays on
    // this computer (the local draft is only removed after a successful submit).
    if (error && isAuthError(error)) {
      // Expired login: renew it, and if that works ask for one more press of Submit.
      if ((await refreshLogin()) === 'expired') {
        setSaveStatus('signedout')
        return toast.error('Your login expired. Your work is safe on this computer.\n\nPress "Sign in again" at the top, sign in, open this exam again and press Submit.')
      }
      return toast.info('Your connection was renewed. Your work is safe. Press Submit once more.')
    }
    if (error) {
      if (error.code === '42501') setSaveStatus('refused') // shows the Reload banner
      return toast.error(error.code === '42501'
        ? 'The server did not accept the submission. Your work is safe on this computer.\n\nPress Reload at the top, then press Submit again. If it asks for the invigilator, raise your hand.'
        : `${error.message}\n\nYour work is safe on this computer. Try Submit again.`)
    }
    didSubmitRef.current = true
    forgetPages() // the list must not offer this exam again
    proctorRef.current?.stop()
    aiGradeQuizInBackground(submissionId, answers)
    try { localStorage.removeItem(draftKey(assignment.id, profile.id)) } catch { /* storage off */ }
    await supabase.from('submission_drafts').delete()
      .eq('assignment_id', assignment.id).eq('student_id', profile.id)
    const attNote = duringExam ? `\n\n${attendanceSentence(myAtt ?? 'unmarked')}` : ''
    if (inSafeExamBrowser()) {
      // Stay signed in: the "Exam finished" screen has a back button to the
      // list, so a second test can be started without signing in again.
      // A popup, not a toast: the next line loads a new page, which would remove it.
      alert(`Submitted!${attNote}`)
      showExamDone()
      return
    }
    toast.success(`Submitted!${attNote}`, { ms: attNote ? 60_000 : 8000 })
    nav('/')
  }

  if (loading) return <div className="p-6 text-vs-mute">Loading…</div>
  if (gateError) {
    return (
      <div className="min-h-screen grid place-items-center p-6">
        <div className="card max-w-lg text-center space-y-4">
          <div className="text-4xl">{gateError === 'needs_approval' || gateError === 'awaiting_admission' ? '✋' : '🔒'}</div>
          <h1 className="text-lg font-semibold">
            {gateError === 'needs_approval' || gateError === 'awaiting_admission' ? 'Waiting for the invigilator'
              : gateError === 'reentry_denied' ? 'Re-entry not approved'
              : gateError === 'marked_absent' ? 'Marked absent'
              : gateError === 'error' ? 'Could not open the exam'
              : 'Safe Exam Browser required'}
          </h1>
          <p className="text-sm text-vs-mute">{GATE_MESSAGES[gateError]}</p>
          {(gateError === 'needs_approval' || gateError === 'awaiting_admission' || gateError === 'marked_absent') && (
            <p className="text-xs text-vs-mute animate-pulse">Checking with the invigilator…</p>
          )}
          <div className="flex justify-center gap-2">
            <button className="btn" onClick={() => {
              try { sessionStorage.removeItem(`web-eval:exam-nonce-redirect:${assignmentId}`) } catch { /* ok */ }
              window.location.reload()
            }}>Reload</button>
            <Link to="/" className="btn-ghost inline-block">Back to home</Link>
          </div>
        </div>
      </div>
    )
  }
  if (err) {
    return (
      <div className="min-h-screen grid place-items-center p-6">
        <div className="card max-w-lg text-center space-y-4" role="alert">
          <p className="text-sm">{err}</p>
          <div className="flex justify-center gap-2">
            <button className="btn" onClick={() => window.location.reload()}>Try again</button>
            <Link to="/" className="btn-ghost inline-block">Back to home</Link>
          </div>
        </div>
      </div>
    )
  }
  if (!assignment) return null

  if (alreadySubmittedAt) {
    return (
      <div className="min-h-screen grid place-items-center p-6">
        <div className="card max-w-md text-center space-y-4">
          <div className="text-4xl">✓</div>
          <h1 className="text-lg font-semibold">Already submitted</h1>
          <p className="text-sm text-vs-mute">
            You submitted <span className="text-vs-text">{assignment.project?.title ?? 'this exam'}</span> on{' '}
            <span className="text-vs-text">{new Date(alreadySubmittedAt).toLocaleString()}</span>.
            Only one submission per assignment is allowed.
          </p>
          {duringExam && (
            <div className="flex flex-col items-center gap-1">
              <AttendanceBadge status={myAtt ?? 'unmarked'} />
              <p className="text-xs text-vs-mute">{attendanceSentence(myAtt ?? 'unmarked')}</p>
            </div>
          )}
          {inSafeExamBrowser()
            ? (
              <div className="flex justify-center gap-2">
                <Link to="/" className="btn-ghost inline-block">← Back to my assignments</Link>
                <button className="btn" onClick={() => void exitExam()}>Exit exam</button>
              </div>
            )
            : <Link to="/" className="btn inline-block">Back to home</Link>}
        </div>
      </div>
    )
  }

  if (needsStartCheck && profile) {
    return (
      <ExamStartCheck
        assignmentId={assignment.id}
        studentId={profile.id}
        title={assignment.project.title}
        proctoring={proctoring!}
        onReady={stream => { setCamStream(stream); setStartDone(true) }}
      />
    )
  }

  return (
    // overflow-hidden: the page itself must never scroll, or scrolling past
    // the end inside the preview iframe chains up and shifts the whole UI.
    <div className="h-screen flex flex-col overflow-hidden">
      {proctoring?.enabled && camStream && trackingOn && profile && (
        <ProctoringPanel
          ref={proctorRef}
          assignmentId={assignment.id}
          studentId={profile.id}
          stream={camStream}
          snapshotIntervalS={proctoring.snapshotIntervalS}
          record={(k, d) => trackerRef.current?.record(k, d)}
        />
      )}
      {awayNotice !== null && trackingOn && (
        <Dialog label="You left the exam window" className="z-[65] bg-black/70 grid place-items-center p-6">
          <div className="card max-w-md text-center space-y-3">
            <h1 className="text-lg font-semibold">You left the exam window</h1>
            <p className="text-sm text-vs-mute">
              You were away for {awayNotice} s. This is recorded and visible to your invigilator. Stay in the exam window until you submit.
            </p>
            <button className="btn" onClick={() => setAwayNotice(null)}>Back to the exam</button>
          </div>
        </Dialog>
      )}
      {blockedNotice && (
        <div className="fixed top-12 left-1/2 -translate-x-1/2 z-[60] rounded border border-warn/50 bg-vs-panel px-3 py-2 text-sm text-warn shadow-lg" role="alert">
          {blockedNotice}
        </div>
      )}
      {locked && <FullScreenLock started={wasFullScreen.current} popup={closedByPopup} remaining={remaining} />}
      {/* Top bar: which exam, Run and Submit in the middle, the clock. */}
      <header className="brand-header shrink-0 px-3 py-2 grid grid-cols-[1fr_auto] lg:grid-cols-[1fr_auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
        <div className="flex items-center gap-3 min-w-0">
          <Link to="/" className="shrink-0 flex items-center gap-2 text-vs-mute hover:text-vs-text" aria-label="Back to my assignments" title="Back to my assignments">
            <span aria-hidden="true">←</span><img src="/mirai-icon.svg" alt="" className="h-7 w-7 rounded" />
          </Link>
          <div className="min-w-0">
            <div className="font-medium truncate">{assignment.project.title}</div>
            {duringExam && (
              <div className="text-xs text-vs-mute truncate" title="Show this to the invigilator for attendance">
                {profile?.full_name || profile?.email}{profile?.uid ? <> · <span className="font-mono text-vs-text">{profile.uid}</span></> : null}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center justify-center gap-2 max-lg:order-3 max-lg:col-span-2">
          {assignment.project.project_type !== 'quiz' && <RunButton onRun={runCode} disabled={locked} />}
          <button className="btn h-9 !px-5 !rounded-lg" onClick={() => void submit()} disabled={submitting || remaining === 'Time up'}>
            {submitting ? 'Submitting…' : 'Submit'}
          </button>
        </div>
        <div className="flex items-center justify-end gap-3 min-w-0">
          {duringExam && <AttendanceBadge status={myAtt ?? 'unmarked'} />}
          {trackingOn && (
            <span className="max-xl:hidden text-vs-mute text-xs whitespace-nowrap" title="Pastes, time away from this window and typing activity are recorded for exam integrity review.">
              ● Activity recorded
            </span>
          )}
          <button
            type="button"
            onClick={() => saveNowRef.current?.()}
            className={`text-xs truncate max-sm:hidden bg-transparent border-0 p-0 cursor-pointer ${
              saveStatus === 'offline' || saveStatus === 'refused' || saveStatus === 'signedout'
                ? 'text-warn'
                : saveStatus === 'saved'
                ? 'text-ok'
                : 'text-vs-mute'
            }`}
            title={
              (saveStatus === 'signedout'
                ? 'Your login expired. Sign in again; your work is kept on this computer.'
                : saveStatus === 'refused'
                ? 'The server did not accept the save. Press Reload; your work is kept on this computer.'
                : saveStatus === 'offline'
                ? 'Server save failed — retrying. Your work is still kept on this computer.'
                : saveStatus === 'pending'
                ? 'Your changes are kept on this computer and sent to the server every 30 seconds.'
                : lastSavedAt
                ? `Last saved to server: ${lastSavedAt.toLocaleTimeString()}`
                : 'Changes are saved automatically to your account') +
              ' Click or press Ctrl+S to save to the server now.'
            }
          >
            {saveStatus === 'saving' ? '⏳ Saving…'
              : saveStatus === 'pending' ? '● Saved on this computer'
              : saveStatus === 'saved'
                ? `✓ Saved${lastSavedAt ? ` ${lastSavedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}`
              : saveStatus === 'offline' ? '⚠ Offline (kept on this computer)'
              : saveStatus === 'refused' ? '⚠ Not saved to server: press Reload'
              : saveStatus === 'signedout' ? '⚠ Login expired: sign in again'
              : '· Autosave on'}
          </button>
          <div className={`shrink-0 rounded-lg border px-3 py-1 text-right leading-tight ${remaining === 'Time up' || hurry === 'last' ? 'border-bad/60 bg-bad/10 text-bad' : hurry === 'soon' ? 'border-warn/60 bg-warn/10 text-warn' : 'border-vs-border bg-vs-panel text-vs-text'}`}>
            <div className="text-[10px] text-vs-mute">Time left</div>
            <div className="font-mono tabular-nums font-medium">{remaining}</div>
          </div>
        </div>
      </header>

      {duringExam && myAtt === 'absent' && (
        <div className="shrink-0 px-4 py-2 text-sm bg-bad/10 border-b border-bad/50 text-bad">
          🔴 {attendanceSentence('absent')} Your work is still being saved.
        </div>
      )}

      {/* Already-closed banner (opened a stale link after deadline) */}
      {remaining === 'Time up' && !autoSubmitted && new Date(assignment.ends_at).getTime() < Date.now() - 31_000 && (
        <div className="shrink-0 px-4 py-2 text-sm bg-vs-panel border-b border-vs-border text-vs-mute flex items-center justify-between">
          <span>⏱ This assignment closed on {new Date(assignment.ends_at).toLocaleString()}. You can view your draft but can no longer submit.</span>
          <button className="btn-ghost" onClick={() => nav('/')}>Back to home</button>
        </div>
      )}

      {/* Last-minute warning */}
      {warnLast60 && !autoSubmitted && remaining !== 'Time up' && (
        <div className="shrink-0 px-4 py-2 text-sm bg-warn/10 border-b border-warn/50 text-warn flex items-center justify-between">
          <span>⏰ Less than a minute left — your work will auto-submit at the deadline.</span>
          <button className="btn-ghost" onClick={() => setWarnLast60(false)}>Dismiss</button>
        </div>
      )}

      {/* Exam session ended by the server: block further work on it. */}
      {sessionLost && (
        <Dialog label="Your exam session has ended" className="z-[60] bg-black/80 grid place-items-center p-6">
          <div className="card max-w-md text-center space-y-4">
            <h1 className="text-lg font-semibold">Your exam session has ended</h1>
            <p className="text-sm text-vs-mute">
              {sessionLost === 'replaced'
                ? 'This exam was opened on another device.'
                : sessionLost === 'reentry_approved'
                ? 'An invigilator let this exam continue on another device.'
                : 'The session was ended by an invigilator or has expired.'}{' '}
              Your work up to the last save is kept. Ask your invigilator before continuing.
            </p>
            <button className="btn" onClick={() => window.location.reload()}>Reload</button>
          </div>
        </Dialog>
      )}

      {/* The server refused the autosave: say so plainly and offer the fix. The
          work is kept on this computer and restored by the reload. */}
      {saveStatus === 'refused' && !sessionLost && !autoSubmitted && (
        <div className="shrink-0 px-4 py-2 text-sm flex items-center justify-between gap-4 bg-warn/15 border-b border-warn/50 text-warn">
          <span>
            ⚠ Your latest work could not be saved to the server. It is safe on this computer.
            Press <b>Reload</b> to reconnect; your work comes back after the reload.
            If it asks for the invigilator, raise your hand.
          </span>
          <button className="btn shrink-0" onClick={() => window.location.reload()}>Reload</button>
        </div>
      )}

      {/* The login expired and could not be renewed: say so plainly instead of
          leaving the student on "Offline". Work is kept on this computer. */}
      {saveStatus === 'signedout' && !sessionLost && !autoSubmitted && (
        <div className="shrink-0 px-4 py-2 text-sm flex items-center justify-between gap-4 bg-warn/15 border-b border-warn/50 text-warn">
          <span>
            ⚠ Your login expired, so your latest work is not on the server yet. It is safe on this computer.
            Press <b>Sign in again</b>, then open this exam again; your work comes back.
            (This happens if you signed out on another device or browser.)
          </span>
          <button className="btn shrink-0" onClick={() => { void signOutLocal() }}>Sign in again</button>
        </div>
      )}

      {/* Auto-submit banner */}
      {autoSubmitted && (
        <div className={`shrink-0 px-4 py-2 text-sm flex items-start justify-between gap-4
          ${autoSubmitted === 'ok'
            ? 'bg-ok/10 border-b border-ok/50 text-ok'
            : 'bg-bad/10 border-b border-bad/50 text-bad'}`}>
          <div className="flex-1 min-w-0">
            {autoSubmitted === 'ok' ? (
              <span>⏱ Time's up — your work was auto-submitted.{inSafeExamBrowser() && ' Safe Exam Browser will close in a few seconds.'}</span>
            ) : (
              <>
                <div>
                  ⏱ Time's up — auto-submit failed. Your work is safe on this computer, and the version last saved to
                  the server is submitted for you a minute after the deadline. Tell your invigilator.
                </div>
                {autoSubmitError && (
                  <div className="mt-1 text-xs font-mono text-bad break-all">
                    Server said: {autoSubmitError}
                  </div>
                )}
              </>
            )}
          </div>
          <button className="btn-ghost shrink-0" onClick={() => nav('/')}>Back to home</button>
        </div>
      )}

      {assignment.project.project_type === 'quiz' ? (
        <QuizTaker
          title={assignment.project.title}
          instructions={assignment.project.description || ''}
          quiz={normalizeQuiz(assignment.project.quiz)}
          answers={files}
          onChange={updateFile}
          disabled={locked || remaining === 'Time up' || submitting}
        />
      ) : (
        <CodeWorkspace
          project={assignment.project} assets={assets} files={files} setFiles={setFiles} folders={folders} setFolders={setFolders}
          run={run} onRun={runCode} locked={locked || remaining === 'Time up' || submitting} isExam={isExam}
          suggestions={allowsCodeSuggestions(assignment.project.title)}
          popupsInside={mustFullScreen} onPopup={() => { popupAt.current = Date.now() }}
          activeRef={activeRef} onCopyPath={path => trackerRef.current?.allowPaste(path)}
          onEditor={ed => { editorRef.current = ed; trackerRef.current?.attachEditor(ed) }}
          roomForCamera={Boolean(proctoring?.enabled && camStream && trackingOn)}
        />
      )}
    </div>
  )
}
