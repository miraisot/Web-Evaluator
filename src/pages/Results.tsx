import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import SkipLink from '../components/SkipLink'
import { BACK } from '../components/ScrollMemory'
import { useAuth } from '../lib/auth'
import BrandLogo from '../components/BrandLogo'
import Markdown from '../components/Markdown'
import { LoadError, SkeletonList } from '../components/ListStates'
import { decodeChoice, isCodeQuestion, normalizeQuiz, questionKind, QUESTION_KIND_LABEL } from '../lib/quiz'
import type { Assignment, Evaluation, FileMap, Project } from '../lib/types'
import { attendanceModeOf, juEndSemRubric } from '../lib/types'
import { myAttendance } from '../lib/examGate'

// Student's own result for one assignment. Read-only: this page only reads
// rows the student could already read (their submission and its grade) and
// never writes anything. Marks show only after faculty release them
// (assignments.results_released); the answer key is never shown.

type Row = Assignment & { project: Pick<Project, 'title' | 'project_type' | 'quiz'> | null }

const RUBRIC_LABEL: Record<string, string> = {
  correctness: 'Correctness',
  functionality: 'Functionality',
  design: 'Design / UI',
  code_quality: 'Code Quality',
}
const labelFor = (k: string) => RUBRIC_LABEL[k] ?? k.replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase())
const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, ''))

type State =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'not_released'; title: string }
  | { kind: 'not_submitted'; title: string }
  | { kind: 'not_counted'; title: string; absent: boolean }
  | { kind: 'not_graded'; title: string; submittedAt: string }
  | { kind: 'ok'; row: Row; submittedAt: string; files: FileMap; ev: Evaluation }

export default function Results() {
  const { assignmentId } = useParams()
  const { profile } = useAuth()
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (!assignmentId || !profile) return
    let alive = true
    setState({ kind: 'loading' })
    ;(async () => {
      // Both at once. Only this student's own submission (admins can read everyone's).
      const [{ data: a, error: aErr }, { data: s, error: sErr }] = await Promise.all([
        supabase.from('assignments').select('*, project:projects(title, project_type, quiz)').eq('id', assignmentId).maybeSingle(),
        supabase.from('submissions').select('id, files, submitted_at').eq('assignment_id', assignmentId).eq('student_id', profile.id).maybeSingle(),
      ])
      if (!alive) return
      if (aErr) return setState({ kind: 'error', message: aErr.message })
      if (!a) return setState({ kind: 'error', message: 'Assignment not found.' })
      const row = a as unknown as Row
      const title = row.project?.title ?? 'This exam'
      // Missing column (migration not run yet) counts as not released.
      if (row.results_released !== true) return setState({ kind: 'not_released', title })

      if (sErr) return setState({ kind: 'error', message: sErr.message })
      if (!s) return setState({ kind: 'not_submitted', title })
      const sub = s as { id: string; files: FileMap; submitted_at: string }

      // Attendance during the exam: only Present submissions count. The
      // database also hides the grade otherwise; this explains why.
      if (attendanceModeOf(row) === 'during') {
        const att = (await myAttendance(row.id)).get(row.id) ?? 'unmarked'
        if (!alive) return
        if (att !== 'present') return setState({ kind: 'not_counted', title, absent: att === 'absent' })
      }

      const { data: e, error: eErr } = await supabase
        .from('evaluations')
        .select('*')
        .eq('submission_id', sub.id)
        .maybeSingle()
      if (!alive) return
      if (eErr) return setState({ kind: 'error', message: eErr.message })
      if (!e) return setState({ kind: 'not_graded', title, submittedAt: sub.submitted_at })
      setState({ kind: 'ok', row, submittedAt: sub.submitted_at, files: sub.files || {}, ev: e as Evaluation })
    })().catch(e => { if (alive) setState({ kind: 'error', message: (e as Error).message }) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignmentId, profile?.id, reloadKey])

  return (
    <div className="min-h-screen">
      <SkipLink />
      <header className="brand-header px-4 py-3 flex flex-wrap items-center justify-between gap-2">
        <BrandLogo />
        <Link className="btn-ghost" to="/" state={BACK}>← Back to assignments</Link>
      </header>
      <main id="main" tabIndex={-1} className="max-w-3xl mx-auto p-4 sm:p-6 space-y-4">
        {state.kind === 'loading' && <SkeletonList rows={3} />}
        {state.kind === 'error' && <LoadError what="your result" message={state.message} onRetry={() => setReloadKey(k => k + 1)} />}
        {state.kind === 'not_released' && (
          <Notice title={state.title} text="Results for this assignment have not been released yet. Your teacher will release them after checking." />
        )}
        {state.kind === 'not_submitted' && <Notice title={state.title} text="You did not submit this assignment." />}
        {state.kind === 'not_counted' && (
          <Notice title={state.title} text={state.absent
            ? '🔴 You were marked absent for this exam, so your submission was not counted. If you were in the exam room, contact your teacher.'
            : '🟡 Your attendance was not marked for this exam, so your submission was not counted. If you were in the exam room, contact your teacher.'} />
        )}
        {state.kind === 'not_graded' && (
          <Notice title={state.title} text={`Submitted on ${new Date(state.submittedAt).toLocaleString()}. It has not been graded yet.`} />
        )}
        {state.kind === 'ok' && <ResultView {...state} />}
      </main>
    </div>
  )
}

function Notice({ title, text }: { title: string; text: string }) {
  return (
    <div className="card space-y-2">
      <h1 className="text-lg font-semibold">{title}</h1>
      <p className="text-sm text-vs-mute">{text}</p>
    </div>
  )
}

function ResultView({ row, submittedAt, files, ev }: { row: Row; submittedAt: string; files: FileMap; ev: Evaluation }) {
  const scores = ev.scores || {}
  const notes = ev.feedback_by_criterion || {}
  const pct = ev.max_total > 0 ? Math.round((ev.total / ev.max_total) * 100) : null
  const isQuiz = row.project?.project_type === 'quiz'
  const quiz = normalizeQuiz(row.project?.quiz)
  // JU End Sem: show the paper's points in the paper's order, with their marks.
  const endSem = juEndSemRubric(row.project?.title)
  const criteria = endSem
    ? endSem.filter(c => scores[c.key] != null).map(c => ({ key: c.key, label: c.label, max: c.max as number | null }))
    : Object.keys(scores).map(k => ({ key: k, label: labelFor(k), max: null as number | null }))

  return (
    <>
      <div className="card space-y-2">
        <h1 className="text-lg font-semibold">{row.project?.title ?? 'Result'}</h1>
        <div className="text-xs text-vs-mute">Submitted on {new Date(submittedAt).toLocaleString()}</div>
        <div className="flex items-baseline gap-3 pt-1">
          <div className="text-3xl font-semibold text-white">{fmt(ev.total)}<span className="text-vs-mute text-xl"> / {fmt(ev.max_total)}</span></div>
          {pct != null && <div className="text-sm text-vs-mute">{pct}%</div>}
        </div>
        {(ev.pending_manual ?? 0) > 0 && (
          <div className="text-xs text-warn">
            {ev.pending_manual} answer{ev.pending_manual === 1 ? ' is' : 's are'} still being graded, so this total may change.
          </div>
        )}
        {ev.feedback?.trim() && (
          <div className="pt-2">
            <div className="label">Feedback</div>
            <div className="text-sm whitespace-pre-wrap">{ev.feedback}</div>
          </div>
        )}
      </div>

      {isQuiz ? quiz.questions.map((q, i) => {
        const got = scores[q.id]
        const answer = files[q.id] || ''
        const chosen = decodeChoice(answer)
        const text = q.type === 'paragraph'
        return (
          <div key={q.id} className="card space-y-3">
            <div className="flex items-center gap-2 text-xs text-vs-mute">
              <span className="font-semibold text-vs-text text-sm">Q{i + 1}.</span>
              <span>{QUESTION_KIND_LABEL[questionKind(q)]}</span>
              <span className="ml-auto text-sm">
                {got == null
                  ? <span className="text-warn">Not graded yet</span>
                  : <span className={got >= (Number(q.points) || 0) && got > 0 ? 'text-ok' : got < 0 ? 'text-bad' : 'text-vs-text'}>
                      {fmt(got)} / {fmt(Number(q.points) || 0)}
                    </span>}
              </span>
            </div>
            <Markdown source={q.prompt} allowLinks={quiz.allowLinks} />
            <div>
              <div className="label">Your answer</div>
              {text ? (
                <div className={`bg-vs-bg border border-vs-border rounded p-3 whitespace-pre-wrap break-words ${isCodeQuestion(q) ? 'font-mono text-xs overflow-x-auto' : 'text-sm'}`}>
                  {answer.trim() ? answer : <span className="text-vs-mute italic">No answer</span>}
                </div>
              ) : chosen.length === 0 ? (
                <div className="text-sm text-vs-mute italic">No answer</div>
              ) : (
                <ul className="space-y-1 text-sm">
                  {q.options.map((o, oi) => chosen.includes(o.id) && (
                    <li key={o.id} className="rounded border border-vs-border px-3 py-1.5">
                      <span className="text-vs-mute mr-2">{String.fromCharCode(65 + oi)}.</span>{o.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {notes[q.id]?.trim() && (
              <div>
                <div className="label">Feedback</div>
                <div className="text-sm whitespace-pre-wrap text-vs-text/90">{notes[q.id]}</div>
              </div>
            )}
          </div>
        )
      }) : Object.keys(scores).length > 0 && (
        <div className="card space-y-3">
          <div className="label">Marks by criterion</div>
          {criteria.map(({ key: k, label, max }) => (
            <div key={k} className="border-b border-vs-border last:border-0 pb-2 last:pb-0">
              <div className="flex justify-between text-sm">
                <span>{label}</span>
                <span className="text-white">{fmt(Number(scores[k]) || 0)}{max != null && ` / ${max}`}</span>
              </div>
              {notes[k]?.trim() && <div className="text-xs text-vs-mute mt-1 whitespace-pre-wrap">{notes[k]}</div>}
            </div>
          ))}
        </div>
      )}
    </>
  )
}
