import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams, useNavigate } from 'react-router-dom'
import { toast } from '../lib/toast'
import Dialog from '../components/Dialog'
import ErrorBoundary from '../components/ErrorBoundary'
import { forgetPages } from '../lib/pageState'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import CodeEditor from '../components/CodeEditor'
import ProblemsPanel from '../components/ProblemsPanel'
import { setProjectFiles } from '../lib/monacoSetup'
import type { Monaco } from '@monaco-editor/react'
import Preview from '../components/Preview'
// Sandpack is large; only React projects need it, so load it on demand.
const ReactPreview = lazy(() => import('../components/ReactPreview'))
import Markdown from '../components/Markdown'
import FileTree from '../components/FileTree'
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
// Bundled reference docs served from inside the app so they work under
// Safe Exam Browser without widening the URL allow-list.
import reactReferenceMd from '../docs/react-reference.md?raw'

type AssignmentRow = Assignment & { project: Project }

const DEFAULT_FILES_HTML: FileMap = {
  'index.html': '',
  'styles.css': '',
  'script.js': '',
}

const DEFAULT_FILES_REACT: FileMap = {
  'App.jsx':
    `export default function App() {\n  return <h1>Hello React</h1>\n}\n`,
  'styles.css': '',
}

// How often unsent changes go to the server. Each change is saved on this
// computer at once; this only paces the server copy (fewer requests at scale).
const SERVER_AUTOSAVE_MS = 30_000

const PROTECTED_FILES_HTML = ['index.html', 'styles.css', 'script.js']
const PROTECTED_FILES_REACT = ['App.jsx']

function defaultFilesFor(type: ProjectType): FileMap {
  return type === 'react' ? { ...DEFAULT_FILES_REACT } : { ...DEFAULT_FILES_HTML }
}
function protectedFilesFor(type: ProjectType): string[] {
  return type === 'react' ? PROTECTED_FILES_REACT : PROTECTED_FILES_HTML
}
// First of these that exists in the project. Template projects keep App
// under src/, and opening a missing root App.jsx would create a duplicate
// the moment the student starts typing.
const ACTIVE_CANDIDATES_REACT = ['src/App.jsx', 'src/App.tsx', 'App.jsx', 'App.tsx', 'src/main.jsx']
function defaultActiveFor(type: ProjectType, files: FileMap): string {
  const candidates = type === 'react' ? ACTIVE_CANDIDATES_REACT : ['index.html']
  return candidates.find(n => n in files) ?? Object.keys(files).sort()[0] ?? candidates[0]
}

// Below this width the side panels open over the editor instead of beside it
// (same as the max-md classes below), so they start closed.
const narrowScreen = () => window.innerWidth < 768

// Work kept on this computer. The key includes the student: lab computers are
// shared, and the next student on a public assignment must not get this one's.
function draftKey(id: string, studentId: string) { return `web-eval:draft:${id}:${studentId}` }
// Key used before it included the student.
function oldDraftKey(id: string) { return `web-eval:draft:${id}` }

// Slim strip at the window edge that brings a hidden panel back.
function PanelRail({ label, icon, title, side, onOpen }: {
  label: string
  icon: string
  title: string
  side: 'left' | 'right'
  onOpen: () => void
}) {
  return (
    <button
      onClick={onOpen}
      title={title}
      className={`shrink-0 w-7 flex flex-col items-center gap-2 pt-2 bg-vs-sidebar border-vs-border text-vs-mute hover:text-vs-text hover:bg-vs-panel transition-colors ${side === 'left' ? 'border-r' : 'border-l'}`}
    >
      <span>{icon}</span>
      <span className="text-[11px] uppercase tracking-wide" style={{ writingMode: 'vertical-rl' }}>{label}</span>
    </button>
  )
}

export default function Solve() {
  const { assignmentId } = useParams()
  const nav = useNavigate()
  const { profile } = useAuth()

  const [assignment, setAssignment] = useState<AssignmentRow | null>(null)
  const [assets, setAssets] = useState<ProjectAsset[]>([])
  const [files, setFiles] = useState<FileMap>(DEFAULT_FILES_HTML)
  const [folders, setFolders] = useState<string[]>([])  // empty folders the student made
  const [active, setActive] = useState<string>('index.html')
  const [openTabs, setOpenTabs] = useState<string[]>([])  // editor tabs, in order
  const tabBarRef = useRef<HTMLDivElement>(null)
  // Bumped by "Reload editor": remounts only the code editor, never the page.
  const [editorKey, setEditorKey] = useState(0)
  const monacoRef = useRef<Monaco | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [remaining, setRemaining] = useState<string>('')
  const [alreadySubmittedAt, setAlreadySubmittedAt] = useState<string | null>(null)
  // "During" attendance: this student's mark, from the database (null = not loaded / not a during exam).
  const [myAtt, setMyAtt] = useState<MyAttendance | null>(null)
  const [problemOpen, setProblemOpen] = useState(false)   // fullscreen reader
  const [problemCollapsed, setProblemCollapsed] = useState(false)
  const [assetsCollapsed, setAssetsCollapsed] = useState(false)
  const [referenceOpen, setReferenceOpen] = useState(false)   // fullscreen reader
  const [expectedOpen, setExpectedOpen] = useState(false)
  const [expectedZoom, setExpectedZoom] = useState(1)   // 1 = natural size, capped to modal width
  const [expectedNatW, setExpectedNatW] = useState(0)
  const zoomExpected = (dir: 1 | -1 | 0) =>
    setExpectedZoom(z => dir === 0 ? 1 : Math.min(4, Math.max(0.25, Math.round((z + dir * 0.25) * 100) / 100)))
  useEffect(() => { if (expectedOpen) setExpectedZoom(1) }, [expectedOpen])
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

  // Panel layout (persisted in localStorage so it survives reloads)
  const LAYOUT_KEY = 'web-eval:layout'
  const initialLayout = (() => {
    try { return JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') } catch { return {} }
  })()
  const [sidebarW, setSidebarW] = useState<number>(initialLayout.sidebarW ?? 320)
  const [previewW, setPreviewW] = useState<number>(initialLayout.previewW ?? 560)
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(!narrowScreen() && (initialLayout.sidebarOpen ?? true))
  const [previewOpen, setPreviewOpen] = useState<boolean>(!narrowScreen() && (initialLayout.previewOpen ?? true))
  const [previewFull, setPreviewFull] = useState<boolean>(false)
  useEffect(() => {
    if (narrowScreen()) return // keep the layout chosen on a wide screen
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ sidebarW, previewW, sidebarOpen, previewOpen })) } catch {}
  }, [sidebarW, previewW, sidebarOpen, previewOpen])

  // Keep latest files/profile for the auto-submit timer without re-arming it.
  const filesRef = useRef(files)
  useEffect(() => { filesRef.current = files }, [files])
  const foldersRef = useRef(folders)
  useEffect(() => { foldersRef.current = folders }, [folders])
  const didSubmitRef = useRef(false)
  const warnedRef = useRef(false)
  const [warnLast60, setWarnLast60] = useState(false)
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
        : Object.keys(projectStarter).length > 0
        ? projectStarter
        : defaultFilesFor(type)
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
      const first = defaultActiveFor(type, initialFiles)
      setActive(first)
      setOpenTabs(first in initialFiles ? [first] : [])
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
  const activeRef = useRef(active)
  useEffect(() => { activeRef.current = active }, [active])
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

  // Zoom keys for the expected output, and Esc for the full-screen preview.
  // (Dialog closes the windows on Esc.)
  useEffect(() => {
    if (!previewFull && !expectedOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (expectedOpen && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomExpected(1); return }
        if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomExpected(-1); return }
        if (e.key === '0') { e.preventDefault(); zoomExpected(0); return }
      }
      if (e.key !== 'Escape') return
      if (!expectedOpen) setPreviewFull(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [previewFull, expectedOpen])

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
      setRemaining(`${h}h ${m}m ${s}s`)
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

  const fileNames = useMemo(() => Object.keys(files), [files])
  // Import-path completion suggests these files.
  useEffect(() => { setProjectFiles(fileNames) }, [fileNames])
  // Approved packages = the starter package.json faculty wrote. Projects
  // without one keep today's behaviour (no filtering).
  const approvedPackagesFrom = useMemo(() => {
    const s = assignment?.project.starter_files
    return s && s['package.json'] != null ? s : undefined
  }, [assignment])

  // Drops Monaco's cached copy of a path (renamed or deleted file) so a later
  // file at the same path can never open with the old text. The copy the
  // editor is showing right now is left alone; CodeEditor re-syncs it.
  function dropCachedModel(name: string) {
    const monaco = monacoRef.current
    if (!monaco) return
    const model = monaco.editor.getModel(monaco.Uri.parse(name))
    if (model && model !== editorRef.current?.getModel()) model.dispose()
  }

  // "Reload editor": throw away the editor and every cached Monaco copy and
  // mount a fresh one from `files` — the same state autosave sends to the
  // server — so nothing typed is lost and the page is not reloaded.
  function reloadEditor() {
    const monaco = monacoRef.current
    // The model on screen is disposed by the editor itself when it unmounts.
    const shown = editorRef.current?.getModel()
    editorRef.current = null
    if (monaco) for (const m of monaco.editor.getModels()) if (m !== shown) m.dispose()
    setEditorKey(k => k + 1)
  }

  function formatCode() {
    const ed = editorRef.current
    if (!ed) return
    const action = ed.getAction('editor.action.formatDocument')
    if (!action) return toast.error('This file type has no formatter.')
    void action.run()
  }

  function goToProblem(file: string, line: number, column: number) {
    openFile(file)
    // Let the editor switch to the file first.
    window.setTimeout(() => {
      const ed = editorRef.current
      if (!ed) return
      ed.setPosition({ lineNumber: line, column })
      ed.revealLineInCenter(line)
      ed.focus()
    }, 60)
  }

  // Keep the active tab in view when it's opened from the sidebar. Sets
  // scrollLeft directly: scrollIntoView could also scroll the page itself.
  useEffect(() => {
    const bar = tabBarRef.current
    const el = bar?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(active)}"]`)
    if (!bar || !el) return
    if (el.offsetLeft < bar.scrollLeft) bar.scrollLeft = el.offsetLeft
    else if (el.offsetLeft + el.offsetWidth > bar.scrollLeft + bar.clientWidth) {
      bar.scrollLeft = el.offsetLeft + el.offsetWidth - bar.clientWidth
    }
  }, [active, openTabs])

  // Group files into a flat folder tree.
  // Normalises a typed path: trims segments, drops empty and "." ones, and
  // resolves ".." like a shell, never above the project root.
  function cleanPath(p: string) {
    const out: string[] = []
    for (const seg of p.split('/').map(s => s.trim())) {
      if (!seg || seg === '.') continue
      if (seg === '..') out.pop()
      else out.push(seg)
    }
    return out.join('/')
  }
  const isFolderPath = (p: string) => folders.includes(p) || fileNames.some(n => n.startsWith(p + '/'))
  // True when some parent segment of `p` is an existing file (e.g. "App.jsx/x").
  const isInsideFile = (p: string) => {
    const segs = p.split('/')
    return segs.slice(0, -1).some((_, i) => files[segs.slice(0, i + 1).join('/')] != null)
  }

  // Drag a vertical splitter: pass the setter + which side the value lives on.
  // "left"  = width of the left panel (handle at its right edge)
  // "right" = width of the right panel (handle at its left edge)
  /** The same handle for the keyboard: Tab to it, then the arrow keys. */
  function resizeKeys(side: 'left' | 'right', label: string, now: number, set: (v: number) => void, min: number, max: number) {
    return {
      role: 'separator', tabIndex: 0, 'aria-label': label, 'aria-orientation': 'vertical' as const,
      'aria-valuenow': Math.round(now), 'aria-valuemin': min, 'aria-valuemax': max,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        const wider = (e.key === 'ArrowRight') === (side === 'left')
        set(Math.min(max, Math.max(min, now + (wider ? 30 : -30))))
      },
    }
  }

  function startDrag(
    e: React.PointerEvent,
    side: 'left' | 'right',
    get: () => number,
    set: (v: number) => void,
    min = 180,
    max = 900,
  ) {
    e.preventDefault()
    const startX = e.clientX
    const startW = get()
    const id = e.pointerId
    const target = e.currentTarget as HTMLElement
    try { target.setPointerCapture(id) } catch {}
    document.body.style.cursor = 'col-resize'
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX
      const delta = side === 'left' ? dx : -dx
      const next = Math.min(max, Math.max(min, startW + delta))
      set(next)
    }
    const onUp = () => {
      document.body.style.cursor = ''
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      try { target.releasePointerCapture(id) } catch {}
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  function updateFile(name: string, v: string) {
    setFiles(f => ({ ...f, [name]: v }))
  }
  function openFile(name: string) {
    setOpenTabs(t => (t.includes(name) ? t : [...t, name]))
    setActive(name)
  }
  // Closes editor tabs; the files themselves stay. If the active tab goes,
  // its right-hand neighbour takes over, else the left one, else none.
  function closeTabs(names: string[]) {
    const next = openTabs.filter(t => !names.includes(t))
    if (names.includes(active)) {
      const i = openTabs.indexOf(active)
      const after = openTabs.slice(i + 1).find(t => next.includes(t))
      const before = openTabs.slice(0, Math.max(i, 0)).reverse().find(t => next.includes(t))
      setActive(after ?? before ?? '')
    }
    setOpenTabs(next)
  }
  function addFile(preselectedDir = '') {
    const base = preselectedDir ? `${preselectedDir}/` : ''
    const name = prompt(`New file name (e.g. ${base}about.html, ${base}extra.css):`, base)?.trim()
    if (!name) return
    const clean = cleanPath(name)
    if (!clean) return
    if (files[clean] != null) return toast.error('That file already exists')
    if (isFolderPath(clean)) return toast.error('A folder with that name already exists')
    if (isInsideFile(clean)) return toast.error("That path goes inside a file. Files can only go in folders.")
    setFiles(f => ({ ...f, [clean]: '' }))
    openFile(clean)
  }
  // `parentDir` is where the folder goes; the typed name may nest further
  // (e.g. "ui/buttons"), and any missing folders on the way are created.
  function addFolder(parentDir = '') {
    const where = parentDir ? `inside ${parentDir}/` : 'at the top level'
    const raw = prompt(`New folder ${where} (you can nest, e.g. components/ui):`)?.trim()
    if (!raw) return
    const clean = cleanPath(parentDir ? `${parentDir}/${raw}` : raw)
    if (!clean) return
    if (files[clean] != null) return toast.error('A file with that name already exists')
    if (isFolderPath(clean)) return toast.error('That folder already exists')
    if (isInsideFile(clean)) return toast.error("That path goes inside a file. Folders can only go in folders.")
    setFolders(fs => [...fs, clean])
  }
  function removeFile(name: string) {
    const type: ProjectType = assignment?.project.project_type || 'html'
    if (protectedFilesFor(type).includes(name)) return toast.error('Cannot delete default files')
    if (!confirm(`Delete ${name}?`)) return
    const content = files[name]
    const rest = { ...files }
    delete rest[name]
    setFiles(rest)
    // Keep the folder even when its last file goes, as editors do.
    const dir = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : ''
    if (dir) setFolders(fs => (fs.includes(dir) ? fs : [...fs, dir]))
    closeTabs([name])
    dropCachedModel(name)
    toast.info(`Deleted ${name}`, { action: { label: 'Undo', run: () => {
      // A new file made under this name meanwhile is kept.
      setFiles(f => (name in f ? f : { ...f, [name]: content }))
      setOpenTabs(t => (t.includes(name) ? t : [...t, name]))
      setActive(name)
    } } })
  }
  // Rename or move a file (the new name may include folders). The content
  // moves inside one state update read from the latest state, so an edit made
  // just before renaming can't be lost.
  function renameFile(name: string) {
    const type: ProjectType = assignment?.project.project_type || 'html'
    if (protectedFilesFor(type).includes(name)) return toast.error('This file is required and cannot be renamed.')
    const typed = prompt(`Rename ${name} to (you can include folders, e.g. components/Button.jsx):`, name)?.trim()
    if (!typed) return
    const clean = cleanPath(typed)
    if (!clean || clean === name) return
    if (files[clean] != null) return toast.error('A file with that name already exists')
    if (isFolderPath(clean)) return toast.error('A folder with that name already exists')
    if (isInsideFile(clean)) return toast.error('That path goes inside a file. Files can only go in folders.')
    setFiles(f => {
      if (!(name in f) || clean in f) return f
      const next: FileMap = {}
      // Keep the original order so the tree and tabs don't jump around.
      for (const [k, v] of Object.entries(f)) next[k === name ? clean : k] = v
      return next
    })
    // Keep the old folder even if it is now empty, as editors do.
    const dir = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : ''
    if (dir) setFolders(fs => (fs.includes(dir) ? fs : [...fs, dir]))
    setOpenTabs(t => t.map(x => (x === name ? clean : x)))
    setActive(a => (a === name ? clean : a))
    dropCachedModel(name)
  }
  function removeFolder(dir: string) {
    const inside = fileNames.filter(n => n.startsWith(dir + '/'))
    if (inside.length && !confirm(`Delete folder "${dir}" and its ${inside.length} file(s)?`)) return
    if (!inside.length && !confirm(`Delete empty folder "${dir}"?`)) return
    const gone = Object.fromEntries(inside.map(name => [name, files[name]]))
    const goneFolders = folders.filter(x => x === dir || x.startsWith(dir + '/'))
    const rest = { ...files }
    for (const name of inside) delete rest[name]
    setFiles(rest)
    // Drop the folder and everything under it, but keep its parent folder.
    const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ''
    setFolders(fs => {
      const kept = fs.filter(x => x !== dir && !x.startsWith(dir + '/'))
      return parent && !kept.includes(parent) ? [...kept, parent] : kept
    })
    closeTabs(inside)
    inside.forEach(dropCachedModel)
    toast.info(`Deleted folder ${dir}`, { action: { label: 'Undo', run: () => {
      setFiles(f => ({ ...gone, ...f }))
      setFolders(fs => [...new Set([...fs, ...goneFolders])])
    } } })
  }

  async function submit() {
    if (!assignment || !profile) return
    const end = new Date(assignment.ends_at).getTime()
    const start = new Date(assignment.starts_at).getTime()
    const now = Date.now()
    if (now < start) return toast.error('Not open yet')
    if (now > end) return toast.error('Submission window closed')
    if (assignment.project.project_type === 'quiz') {
      const qs = normalizeQuiz(assignment.project.quiz).questions
      const left = qs.filter(q => !isAnswered(q, files)).length
      const msg = left > 0
        ? `${left} of ${qs.length} question(s) are unanswered. Submit anyway? You can't change answers after submitting.`
        : `Submit your answers? You can't change them after submitting.`
      if (!confirm(msg)) return
    } else if (!confirm('Submit this version for evaluation?')) return
    setSubmitting(true)
    try { proctorRef.current?.endAlerts(); await trackerRef.current?.flushNow() } catch { /* never block submitting */ }
    const { id: submissionId, error } = await sendSubmission(files)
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
    aiGradeQuizInBackground(submissionId, files)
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
      {/* Top bar */}
      <header className="brand-header min-h-10 shrink-0 px-3 py-1 lg:py-0 flex flex-wrap lg:flex-nowrap items-center justify-between gap-x-4 gap-y-1 text-sm">
        <div className="flex items-center gap-3 min-w-0 max-w-full">
          <img src="/mirai-icon.svg" alt="Mirai" className="h-6 w-6 rounded" />
          <Link to="/" className="shrink-0 whitespace-nowrap text-vs-mute hover:text-vs-text">← Back</Link>
          <span className="font-medium truncate max-w-md">{assignment.project.title}</span>
          {duringExam && (
            <span className="text-xs text-vs-mute truncate" title="Show this to the invigilator for attendance">
              {profile?.full_name || profile?.email}{profile?.uid ? <> · <span className="font-mono text-vs-text">{profile.uid}</span></> : null}
            </span>
          )}
        </div>
        <div className="flex flex-wrap lg:flex-nowrap items-center gap-x-4 gap-y-1">
          {duringExam && <AttendanceBadge status={myAtt ?? 'unmarked'} />}
          {assignment.project.expected_output_url && (
            <button
              className="btn-ghost"
              onClick={() => setExpectedOpen(true)}
              title="View a reference screenshot of what you need to build"
            >
              🖼 Show expected output
            </button>
          )}
          <button
            type="button"
            onClick={() => saveNowRef.current?.()}
            className={`text-xs bg-transparent border-0 p-0 cursor-pointer ${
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
          {trackingOn && (
            <span className="text-vs-mute text-xs" title="Pastes, time away from this window and typing activity are recorded for exam integrity review.">
              ● Activity recorded
            </span>
          )}
          <span className={`text-vs-mute ${remaining === 'Time up' ? 'text-bad' : ''}`}>
            Time left: <span className="text-vs-text">{remaining}</span>
          </span>
          <button className="btn" onClick={submit} disabled={submitting || remaining === 'Time up'}>
            {submitting ? 'Submitting…' : 'Submit'}
          </button>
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
          disabled={remaining === 'Time up' || submitting}
        />
      ) : (
      <div className="flex-1 flex min-h-0 relative">
        {/* Sidebar: problem + assets + files */}
        {sidebarOpen && !previewFull && (
        <aside
          className="shrink-0 border-r border-vs-border bg-vs-sidebar flex flex-col min-h-0 max-lg:max-w-[28vw] max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-30 max-md:max-w-[85vw]"
          style={{ width: sidebarW }}
        >
          <div className="shrink-0 border-b border-vs-border">
            <div className="flex items-center hover:bg-vs-panel transition-colors">
              <button
                onClick={() => setProblemCollapsed(c => !c)}
                className="flex-1 flex items-center gap-2 pl-3 py-2 text-left"
              >
                <span className="text-vs-mute text-xs">{problemCollapsed ? '▸' : '▾'}</span>
                <span className="text-xs uppercase tracking-wide text-vs-mute">Problem</span>
              </button>
              <button
                onClick={() => setProblemOpen(true)}
                className="px-2 py-2 text-[11px] text-vs-accent hover:underline"
              >⤢ Expand</button>
              <button
                onClick={() => setSidebarOpen(false)}
                className="px-2 py-2 mr-1 text-vs-mute hover:text-vs-text"
                title="Hide sidebar"
              >«</button>
            </div>
            {!problemCollapsed && (
              <div className="px-3 pb-3 max-h-72 overflow-auto" data-exam-problem>
                {assignment.project.description
                  ? <Markdown source={assignment.project.description} />
                  : <div className="text-xs text-vs-mute">—</div>}
                {assignment.project.description && assignment.project.description.length > 400 && (
                  <button
                    className="mt-2 text-xs text-vs-accent hover:underline"
                    onClick={() => setProblemOpen(true)}
                  >Read full problem →</button>
                )}
              </div>
            )}
          </div>

          {/* Files take the remaining height and scroll, so a deep folder
              tree can't push the Assets section out of the sidebar. */}
          <div className="flex-1 min-h-0 flex flex-col border-b border-vs-border">
            <div className="shrink-0 flex items-center justify-between px-3 pt-3 pb-1">
              <div className="text-xs uppercase tracking-wide text-vs-mute">Files</div>
              <div className="flex gap-2">
                <button className="text-xs text-vs-accent hover:underline" onClick={() => addFile()}>+ file</button>
                <button className="text-xs text-vs-accent hover:underline" onClick={() => addFolder()}>+ folder</button>
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-auto px-2 pb-3">
              <FileTree
                files={fileNames}
                folders={folders}
                active={active}
                onOpen={openFile}
                onAddFile={addFile}
                onAddFolder={addFolder}
                onDeleteFile={removeFile}
                onRenameFile={renameFile}
                onDeleteFolder={removeFolder}
              />
            </div>
          </div>

          {(() => {
            const isReact = assignment.project.project_type === 'react'
            const adminRef = assignment.project.reference_md?.trim()
            // React projects always have the bundled React quick reference.
            // Admins can prepend project-specific notes with reference_md.
            const combinedRef = isReact
              ? (adminRef
                  ? `${adminRef}\n\n---\n\n${reactReferenceMd}`
                  : reactReferenceMd)
              : (adminRef || '')
            const hasRef = combinedRef.length > 0
            const badge = isReact
              ? (adminRef ? '· project notes + React docs' : '· React docs')
              : (adminRef ? '· available' : '')
            return (
              <div className="shrink-0 border-b border-vs-border">
                <div className="flex items-center">
                  <div className="flex-1 flex items-center gap-2 pl-3 py-2">
                    <span className="text-xs uppercase tracking-wide text-vs-mute">📖 Reference</span>
                    {badge && <span className="text-[11px] text-vs-mute">{badge}</span>}
                    {!hasRef && (
                      <span className="text-[11px] text-vs-mute italic">none</span>
                    )}
                  </div>
                  {hasRef && (
                    <button
                      onClick={() => setReferenceOpen(true)}
                      className="px-2 py-2 text-[11px] text-vs-accent hover:underline"
                      title="Open reference in full view"
                    >⤢ Expand</button>
                  )}
                </div>
              </div>
            )
          })()}

          <div className="shrink-0">
            <button
              onClick={() => setAssetsCollapsed(c => !c)}
              className="w-full flex items-center gap-2 px-3 py-2 hover:bg-vs-panel transition-colors"
            >
              <span className="text-vs-mute text-xs">{assetsCollapsed ? '▸' : '▾'}</span>
              <span className="text-xs uppercase tracking-wide text-vs-mute">Assets</span>
              {assets.length > 0 && <span className="text-[11px] text-vs-mute">({assets.length})</span>}
            </button>
            {!assetsCollapsed && (
              <div className="px-3 pb-3 max-h-48 overflow-auto">
                {assets.length === 0 ? (
                  <div className="text-xs text-vs-mute">No assets provided.</div>
                ) : (
                  <ul className="space-y-0.5 font-mono text-xs">
                    {(() => {
                      const groups = new Map<string, ProjectAsset[]>()
                      for (const a of assets) {
                        const i = a.name.indexOf('/')
                        const k = i === -1 ? '/' : a.name.slice(0, i)
                        if (!groups.has(k)) groups.set(k, [])
                        groups.get(k)!.push(a)
                      }
                      return Array.from(groups.entries())
                        .sort((x, y) => (x[0] === '/' ? 1 : y[0] === '/' ? -1 : x[0].localeCompare(y[0])))
                        .map(([key, items]) => (
                          <li key={key}>
                            <div className="text-vs-mute mt-2 mb-0.5">{key === '/' ? '(root)' : `📁 ${key}`}</div>
                            <ul className="pl-3 space-y-0.5">
                              {items.map(a => {
                                const label = key === '/' ? a.name : a.name.slice(key.length + 1)
                                return (
                                  <li key={a.id} className="flex items-center gap-2 group">
                                    <button
                                      className="truncate text-left flex-1 hover:text-vs-text text-vs-text/80"
                                      title={`Click to copy: ${a.name}`}
                                      onClick={() => navigator.clipboard.writeText(a.name)}
                                    >{label}</button>
                                  </li>
                                )
                              })}
                            </ul>
                          </li>
                        ))
                    })()}
                  </ul>
                )}
                <div className="text-[11px] text-vs-mute mt-3 leading-relaxed">
                  Click a file to copy its path. Reference it like <code className="text-vs-text">&lt;img src="images/logo.png"&gt;</code>.
                </div>
              </div>
            )}
          </div>
        </aside>
        )}

        {!sidebarOpen && !previewFull && (
          <PanelRail label="Sidebar" icon="»" title="Show sidebar" side="left" onOpen={() => setSidebarOpen(true)} />
        )}

        {/* Sidebar drag handle */}
        {sidebarOpen && !previewFull && (
          <div
            onPointerDown={e => startDrag(e, 'left', () => sidebarW, setSidebarW, 220, 560)}
            {...resizeKeys('left', 'Sidebar width', sidebarW, setSidebarW, 220, 560)}
            className="w-1 cursor-col-resize bg-transparent hover:bg-vs-accent/60 transition-colors"
            title="Drag to resize"
          />
        )}

        {/* Editor */}
        {!previewFull && (
        <section className="flex-1 flex flex-col min-w-0">
          <div className="h-8 shrink-0 border-b border-vs-border bg-vs-sidebar flex items-stretch text-xs">
          <div ref={tabBarRef} className="relative flex-1 min-w-0 flex items-stretch overflow-x-auto">
            {openTabs.map(n => {
              const base = n.includes('/') ? n.slice(n.lastIndexOf('/') + 1) : n
              return (
                <div
                  key={n}
                  data-tab={n}
                  className={`group flex items-center border-r border-vs-border whitespace-nowrap ${active === n ? 'bg-vs-bg text-vs-text' : 'text-vs-mute hover:text-vs-text'}`}
                  onAuxClick={e => { if (e.button === 1) closeTabs([n]) }}
                >
                  <button className="pl-3 pr-1 h-full" onClick={() => setActive(n)} title={n}>
                    {base}
                  </button>
                  <button
                    onClick={() => closeTabs([n])}
                    className={`mr-1 w-5 h-5 grid place-items-center rounded hover:bg-vs-panel hover:text-vs-text ${active === n ? '' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'}`}
                    title={`Close ${base}`}
                    aria-label={`Close ${n}`}
                  >×</button>
                </div>
              )
            })}
          </div>
          <div className="shrink-0 flex items-center gap-1 px-1 border-l border-vs-border">
            <button
              onClick={formatCode}
              disabled={!active || files[active] == null}
              className="px-2 h-6 rounded text-vs-mute hover:text-vs-text hover:bg-vs-panel disabled:opacity-40"
              title="Format this file (fix indentation and spacing). Undo with Cmd/Ctrl + Z."
            >Format</button>
            <button
              onClick={reloadEditor}
              className="px-2 h-6 rounded text-vs-mute hover:text-vs-text hover:bg-vs-panel"
              title="Restart only the code editor if it stops responding. Your code is kept; the page is not reloaded."
            >⟳ Reload editor</button>
          </div>
          </div>
          <div className="flex-1 min-h-0">
            {active && files[active] != null
              ? <CodeEditor key={editorKey} file={active} value={files[active]} onChange={v => updateFile(active, v)} contextMenu={!isExam}
                  suggestions={allowsCodeSuggestions(assignment?.project.title)}
                  onMount={(ed, monaco) => { editorRef.current = ed; monacoRef.current = monaco; trackerRef.current?.attachEditor(ed) }} />
              : (
                <div className="h-full grid place-items-center text-sm text-vs-mute">
                  No file open. Pick a file from the sidebar.
                </div>
              )}
          </div>
          <ProblemsPanel files={fileNames} onGo={goToProblem} />
        </section>
        )}

        {!previewOpen && (
          <PanelRail label="Preview" icon="«" title="Show preview" side="right" onOpen={() => setPreviewOpen(true)} />
        )}

        {/* Preview drag handle */}
        {previewOpen && !previewFull && (
          <div
            onPointerDown={e => startDrag(e, 'right', () => previewW, setPreviewW, 240, 1200)}
            {...resizeKeys('right', 'Preview width', previewW, setPreviewW, 240, 1200)}
            className="w-1 cursor-col-resize bg-transparent hover:bg-vs-accent/60 transition-colors"
            title="Drag to resize"
          />
        )}

        {/* Preview panel (normal or fullscreen) */}
        {previewOpen && (
          <section
            className={previewFull
              ? "fixed inset-0 z-40 bg-white flex flex-col"
              : "border-l border-vs-border flex flex-col min-w-0 shrink-0 max-lg:max-w-[40vw] max-md:absolute max-md:inset-0 max-md:z-30 max-md:max-w-none max-md:!w-full max-md:bg-vs-bg"}
            style={previewFull ? undefined : { width: previewW }}
          >
            <div className="h-8 shrink-0 border-b border-vs-border bg-vs-sidebar flex items-center justify-between px-2 text-xs text-vs-mute">
              <div className="px-2">Preview</div>
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setPreviewFull(f => !f)}
                  className="px-2 h-7 rounded hover:bg-vs-panel text-vs-mute hover:text-vs-text"
                  title={previewFull ? 'Exit fullscreen (Esc)' : 'Fullscreen preview'}
                >{previewFull ? '⤡ Exit' : '⤢ Fullscreen'}</button>
                {!previewFull && (
                  <button
                    onClick={() => setPreviewOpen(false)}
                    className="px-2 h-7 rounded hover:bg-vs-panel text-vs-mute hover:text-vs-text"
                    title="Hide preview"
                  >»</button>
                )}
              </div>
            </div>
            <div className="flex-1 min-h-0">
              {assignment.project.project_type === 'react'
                ? <Suspense fallback={<div className="p-4 text-vs-mute text-sm">Loading preview…</div>}><ErrorBoundary part="The preview"><ReactPreview files={files} assets={assets} approvedFrom={approvedPackagesFrom} /></ErrorBoundary></Suspense>
                : <ErrorBoundary part="The preview"><Preview files={files} assets={assets} /></ErrorBoundary>}
            </div>
          </section>
        )}
      </div>
      )}

      {/* Expected output modal */}
      {expectedOpen && assignment.project.expected_output_url && (
        <Dialog
          label="Expected output" onClose={() => setExpectedOpen(false)}
          className="z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-6"
        >
          <div
            className="w-full max-w-5xl max-h-[90vh] bg-vs-sidebar border border-vs-border rounded-lg shadow-2xl flex flex-col"
          >
            <header className="flex items-center justify-between px-6 py-3 border-b border-vs-border">
              <div>
                <div className="text-[11px] uppercase tracking-wide text-vs-mute">Expected output</div>
                <h2 className="font-semibold text-vs-text">{assignment.project.title}</h2>
              </div>
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-1 border border-vs-border rounded">
                  <button
                    className="px-2 py-1 text-vs-text hover:bg-vs-panel disabled:opacity-40"
                    title="Zoom out (-)"
                    disabled={expectedZoom <= 0.25}
                    onClick={() => zoomExpected(-1)}
                  >−</button>
                  <button
                    className="px-2 py-1 text-xs text-vs-text hover:bg-vs-panel min-w-[3.5rem]"
                    title="Reset to fit (0)"
                    onClick={() => zoomExpected(0)}
                  >{Math.round(expectedZoom * 100)}%</button>
                  <button
                    className="px-2 py-1 text-vs-text hover:bg-vs-panel disabled:opacity-40"
                    title="Zoom in (+)"
                    disabled={expectedZoom >= 4}
                    onClick={() => zoomExpected(1)}
                  >+</button>
                </div>
                <span className="text-xs text-vs-mute">Esc to close</span>
                <button
                  className="btn-ghost"
                  onClick={() => setExpectedOpen(false)}
                >Close ✕</button>
              </div>
            </header>
            <div className="overflow-auto p-4 bg-vs-bg">
              <img
                src={assignment.project.expected_output_url}
                alt="Expected output"
                draggable={false}
                className="block mx-auto h-auto rounded"
                onLoad={e => setExpectedNatW(e.currentTarget.naturalWidth)}
                style={{
                  width: expectedNatW
                    ? `calc(min(${expectedNatW}px, 100%) * ${expectedZoom})`
                    : `${expectedZoom * 100}%`,
                  maxWidth: 'none',
                }}
              />
            </div>
          </div>
        </Dialog>
      )}

      {/* Reference reader modal */}
      {referenceOpen && (() => {
        const isReact = assignment.project.project_type === 'react'
        const adminRef = assignment.project.reference_md?.trim()
        const combinedRef = isReact
          ? (adminRef ? `${adminRef}\n\n---\n\n${reactReferenceMd}` : reactReferenceMd)
          : (adminRef || '')
        if (!combinedRef) return null
        return (
          <Dialog
            label="Reference" onClose={() => setReferenceOpen(false)}
            className="z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-6"
          >
            <div
              className="w-full max-w-3xl max-h-[85vh] bg-vs-sidebar border border-vs-border rounded-lg shadow-2xl flex flex-col"
            >
              <header className="flex items-center justify-between px-6 py-3 border-b border-vs-border">
                <div>
                  <div className="text-[11px] uppercase tracking-wide text-vs-mute">📖 Reference</div>
                  <h2 className="font-semibold text-vs-text">{assignment.project.title}</h2>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-xs text-vs-mute">Esc to close</span>
                  <button
                    className="btn-ghost"
                    onClick={() => setReferenceOpen(false)}
                  >Close ✕</button>
                </div>
              </header>
              <div className="overflow-auto px-8 py-6">
                <Markdown source={combinedRef} className="prose-md-lg" />
              </div>
            </div>
          </Dialog>
        )
      })()}

      {/* Problem reader modal */}
      {problemOpen && (
        <Dialog
          label="Problem statement" onClose={() => setProblemOpen(false)}
          className="z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-6"
        >
          <div
            className="w-full max-w-3xl max-h-[85vh] bg-vs-sidebar border border-vs-border rounded-lg shadow-2xl flex flex-col"
          >
            <header className="flex items-center justify-between px-6 py-3 border-b border-vs-border">
              <div>
                <div className="text-[11px] uppercase tracking-wide text-vs-mute">Problem statement</div>
                <h2 className="font-semibold text-vs-text">{assignment.project.title}</h2>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-xs text-vs-mute">Esc to close</span>
                <button
                  className="btn-ghost"
                  onClick={() => setProblemOpen(false)}
                >Close ✕</button>
              </div>
            </header>
            <div className="overflow-auto px-8 py-6" data-exam-problem>
              {assignment.project.description
                ? <Markdown source={assignment.project.description} className="prose-md-lg" />
                : <div className="text-vs-mute">No description provided.</div>}
            </div>
          </div>
        </Dialog>
      )}
    </div>
  )
}
