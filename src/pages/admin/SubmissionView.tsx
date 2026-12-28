import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { supabase } from '../../lib/supabase'
import ExamActivity from '../../components/ExamActivity'
import { useAuth } from '../../lib/auth'
import ErrorBoundary from '../../components/ErrorBoundary'
import { BACK } from '../../components/ScrollMemory'
import { withRetry } from '../../lib/retry'
import { toast } from '../../lib/toast'
import { LoadError, SkeletonList } from '../../components/ListStates'
import CodeEditor from '../../components/CodeEditor'
import FileTree from '../../components/FileTree'
import Preview from '../../components/Preview'
const ReactPreview = lazy(() => import('../../components/ReactPreview'))
import QuizReview from '../../components/QuizReview'
import { byPlace, setLabel, TITLE_SELECT, type Titled } from '../../lib/exams'
import type { Evaluation, Profile, ProjectAsset, ProjectType, Submission } from '../../lib/types'
import { rubricFor } from '../../lib/types'
import { gradeSubmission } from '../../lib/aiGrade'
import { useGradingRun } from '../../lib/gradingRun'
import { usePageState } from '../../lib/pageState'
import { askGradingInstructions } from '../../components/askGradingInstructions'

/** The same student's work for the questions of one exam. */
interface Part { id: string; evaluation: Pick<Evaluation, 'total' | 'max_total' | 'pending_manual'> | null; project: Titled }
async function loadParts(r: Row): Promise<Part[]> {
  const { exam_id, exam_set } = r.assignment.project
  if (!exam_id) return []
  const data = await withRetry(() => supabase.from('submissions')
    .select('id, evaluation:evaluations(total, max_total, pending_manual), assignment:assignments!inner(project:projects!inner(title, exam_id, exam_set, question_no))')
    .eq('student_id', r.student_id).eq('assignment.project.exam_id', exam_id).eq('assignment.project.exam_set', exam_set!))
  return ((data ?? []) as unknown as { id: string; evaluation: Part['evaluation'] | Part['evaluation'][]; assignment: { project: Titled } }[])
    .map(s => ({ id: s.id, project: s.assignment.project, evaluation: Array.isArray(s.evaluation) ? s.evaluation[0] ?? null : s.evaluation }))
    .sort((a, b) => byPlace(a.project, b.project))
}

type Row = Submission & {
  assignment: {
    assignee_email: string
    project_id: string
    project: Titled & { project_type?: ProjectType }
  }
  student: Profile | null
}

export default function SubmissionView() {
  const { id } = useParams()
  const { profile } = useAuth()
  const [row, setRow] = useState<Row | null>(null)
  const [assets, setAssets] = useState<ProjectAsset[]>([])
  const [active, setActive] = useState('index.html')
  const [parts, setParts] = useState<Part[]>([])
  const [missing, setMissing] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  // The list this one was opened from, for the previous and next student.
  const [order] = usePageState<string[]>('subs.order', [])
  const at = order.indexOf(id ?? '')
  const prev = order[at - 1], next = at === -1 ? undefined : order[at + 1]

  // Grading state
  const [aiBusy, setAiBusy] = useState(false)
  const batchRunning = useGradingRun().running
  const [evalRow, setEvalRow] = useState<Evaluation | null>(null)
  const rubric = useMemo(() => rubricFor(row?.assignment.project.project_type, row?.assignment.project.title), [row?.assignment.project.project_type, row?.assignment.project.title])
  const rubricMax = useMemo(() => rubric.reduce((n, r) => n + r.max, 0), [rubric])
  const [scores, setScores] = useState<Record<string, string>>({})
  const [feedback, setFeedback] = useState('')
  const [criterionFeedback, setCriterionFeedback] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    (async () => {
      if (!id) return
      setLoadError(null)
      // Read together, and the grade is never skipped on an error: an existing
      // grade shown as "not graded" would be overwritten by the next save.
      const [data, ev] = await Promise.all([
        withRetry(() => supabase
          .from('submissions')
          .select('*, assignment:assignments(assignee_email, project_id, project:projects(project_type, ' + TITLE_SELECT + ')), student:profiles(*)')
          .eq('id', id)
          .maybeSingle()),
        withRetry(() => supabase.from('evaluations').select('*').eq('submission_id', id).maybeSingle()),
      ])
      if (!data) { setMissing(true); return }
      const r = data as unknown as Row
      const a = await withRetry(() => supabase.from('project_assets').select('*').eq('project_id', r.assignment.project_id))
      setRow(r)
      loadParts(r).then(setParts).catch(() => setParts([])) // only links: grading works without them
      const names = Object.keys(r.files || {})
      const preferred = r.assignment.project.project_type === 'react'
        ? ['src/App.jsx', 'src/App.tsx', 'App.jsx', 'App.tsx']
        : ['index.html']
      const first = preferred.find(n => names.includes(n)) ?? names[0]
      if (first) setActive(first)
      setAssets((a as ProjectAsset[]) || [])
      show(ev as Evaluation | null, rubricFor(r.assignment.project.project_type, r.assignment.project.title))
    })().catch(e => setLoadError((e as Error).message))
  }, [id, reloadKey])

  /** Puts a saved grade (or none) into the form. */
  function show(e: Evaluation | null, criteria = rubric) {
    setEvalRow(e)
    setFeedback(e?.feedback || '')
    setScores(Object.fromEntries(criteria.map(c => [c.key, e?.scores?.[c.key] != null ? String(e.scores[c.key]) : ''])))
    setCriterionFeedback(Object.fromEntries(criteria.map(c => [c.key, e?.feedback_by_criterion?.[c.key] || ''])))
  }

  async function gradeWithAi() {
    if (!row) return
    const old = evalRow
    const instructions = await askGradingInstructions(old
      ? { title: 'Grade this submission again?', start: 'Regrade', notes: ['The marks and feedback shown here are replaced. You can undo it right after.'] }
      : { title: 'Grade this submission with Gemini?' })
    if (instructions === null) return
    setAiBusy(true); setErr(null); setSavedAt(null)
    try {
      await gradeSubmission({ submissionId: row.id, gradedBy: profile?.id ?? null, instructions })
      const fresh = await withRetry(() => supabase.from('evaluations').select('*').eq('submission_id', row.id).maybeSingle()) as Evaluation | null
      show(fresh)
      toast.success(`Graded: ${fresh?.total ?? 0}/${fresh?.max_total ?? rubricMax}`, old && fresh ? { ms: 20_000, action: { label: 'Undo', run: async () => {
        // Only while the new grade is untouched: a later change by hand stays.
        const { data, error } = await supabase.from('evaluations').update(old).eq('id', old.id).eq('updated_at', fresh.updated_at).select()
        if (error) return toast.error(`Could not put the old grade back: ${error.message}`)
        if (!data?.length) return toast.error('The grade was changed in the meantime, so the old one was not put back.')
        show(data[0] as Evaluation)
        toast.success('The old grade is back.')
      } } } : {})
    } catch (e) { setErr((e as Error).message) }
    finally { setAiBusy(false) }
  }

  const files = row?.files || {}
  const names = useMemo(() => Object.keys(files), [files])

  const total = useMemo(() => rubric.reduce((n, r) => {
    const v = Number(scores[r.key])
    return n + (Number.isFinite(v) ? v : 0)
  }, 0), [scores, rubric])

  function setScore(key: string, raw: string, max: number) {
    if (raw === '') { setScores(s => ({ ...s, [key]: '' })); return }
    const n = Number(raw)
    if (!Number.isFinite(n)) return
    const clamped = Math.max(0, Math.min(max, n))
    setScores(s => ({ ...s, [key]: String(clamped) }))
  }

  async function save() {
    if (!row || !profile) return
    setSaving(true); setErr(null)
    const payload = {
      submission_id: row.id,
      scores: Object.fromEntries(rubric.map(r => [r.key, Number(scores[r.key]) || 0])),
      total,
      max_total: rubricMax,
      feedback,
      feedback_by_criterion: Object.fromEntries(rubric.map(r => [r.key, criterionFeedback[r.key] || ''])),
      graded_by: profile.id,
      graded_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    const { data, error } = await supabase
      .from('evaluations')
      .upsert(payload, { onConflict: 'submission_id' })
      .select()
      .single()
    setSaving(false)
    if (error) { setErr(error.message); return }
    setEvalRow(data as Evaluation)
    setSavedAt(new Date().toLocaleTimeString())
  }

  async function clearGrade() {
    if (!evalRow) return
    const old = evalRow, oldForm = { feedback, scores, criterionFeedback }
    const { error } = await supabase.from('evaluations').delete().eq('id', evalRow.id)
    if (error) { setErr(error.message); return }
    setEvalRow(null)
    setFeedback('')
    setScores(Object.fromEntries(rubric.map(r => [r.key, ''])))
    setCriterionFeedback(Object.fromEntries(rubric.map(r => [r.key, ''])))
    setSavedAt(null)
    toast.success('Grade cleared', { action: { label: 'Undo', run: async () => {
      // Insert, not overwrite: a grade saved in the meantime stays.
      const { data, error: failed } = await supabase.from('evaluations').insert(old).select().single()
      if (failed) return toast.error(failed.code === '23505' ? 'A new grade was saved in the meantime, so the old one was not put back.' : `Could not put the grade back: ${failed.message}`)
      setEvalRow(data as Evaluation)
      setFeedback(oldForm.feedback); setScores(oldForm.scores); setCriterionFeedback(oldForm.criterionFeedback)
    } } })
  }

  if (missing) {
    return (
      <div className="space-y-2 text-sm">
        <div className="text-vs-mute">Submission not found. It may have been deleted.</div>
        <Link to="/admin/submissions" state={BACK} className="text-vs-accent hover:underline">← Back to submissions</Link>
      </div>
    )
  }
  if (loadError) return <LoadError what="this submission" message={loadError} onRetry={() => setReloadKey(k => k + 1)} />
  if (!row) return <SkeletonList rows={3} />

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <Link to="/admin/submissions" state={BACK} className="text-vs-mute hover:text-vs-text">← Submissions</Link>
        {row.assignment.project.exam
          ? <span className="font-semibold">{setLabel(row.assignment.project.exam.title, row.assignment.project.exam_set)} · Q{row.assignment.project.question_no} · {row.assignment.project.title}</span>
          : <span className="font-semibold">{row.assignment.project.title}</span>}
        {row.student?.full_name && <span>{row.student.full_name}</span>}
        {row.student?.uid && <span className="text-vs-mute font-mono">UID: {row.student.uid}</span>}
        <span className="text-vs-mute font-mono">{row.student?.email || row.assignment.assignee_email}</span>
        {row.auto_collected && (
          <span className="text-warn text-xs" title="The student didn't submit; this is their last autosave, collected after the deadline.">
            Auto-collected
          </span>
        )}
        {evalRow && (
          <span className="text-ok text-xs" title={`Graded ${new Date(evalRow.graded_at).toLocaleString()}`}>
            {evalRow.pending_manual ? 'Partly graded' : 'Graded'} · {evalRow.total}/{evalRow.max_total}
          </span>
        )}
        <span className="ml-auto text-vs-mute">
          {row.auto_collected ? 'Last saved ' : ''}{new Date(row.submitted_at).toLocaleString()}
        </span>
        {(prev || next) && (
          <nav className="flex items-center gap-2" aria-label="Students">
            {prev ? <Link className="btn-ghost" to={`/admin/submissions/${prev}`}>← Previous</Link> : null}
            <span className="text-xs text-vs-mute">{at + 1} of {order.length}</span>
            {next ? <Link className="btn-ghost" to={`/admin/submissions/${next}`}>Next →</Link> : null}
          </nav>
        )}
      </div>

      {parts.length > 1 && (
        <nav className="flex flex-wrap items-center gap-2 text-xs" aria-label="Questions of this student">
          {parts.map(p => {
            const e = p.id === row.id ? evalRow : p.evaluation, on = p.id === row.id
            return (
              <Link key={p.id} to={`/admin/submissions/${p.id}`} title={p.project.title} aria-current={on ? 'page' : undefined}
                className={`rounded border px-2.5 py-1 ${on ? 'border-vs-accent bg-vs-accent/15' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}>
                <b>Q{p.project.question_no}</b> {e ? `${e.total}/${e.max_total}` : 'not graded'}
              </Link>
            )
          })}
          {parts[0].id !== row.id && <span className="text-vs-mute">Camera photos of the whole exam are with Q{parts[0].project.question_no}.</span>}
        </nav>
      )}

      {row.assignment.project.project_type === 'quiz' ? (
        <QuizReview
          submissionId={row.id}
          projectId={row.assignment.project_id}
          answers={files}
          evaluation={evalRow}
          graderId={profile?.id ?? null}
          onSaved={setEvalRow}
        />
      ) : (<>
      <div className="flex flex-col lg:flex-row lg:h-[60vh] border border-vs-border rounded overflow-hidden">
        <aside className="max-h-40 lg:max-h-none lg:w-48 shrink-0 border-b lg:border-b-0 lg:border-r border-vs-border bg-vs-sidebar overflow-auto">
          <div className="text-xs uppercase text-vs-mute p-3 pb-1">Files</div>
          <div className="px-1 pb-2">
            <FileTree files={names} active={active} onOpen={setActive} />
          </div>
        </aside>
        <section className="h-[50vh] lg:h-auto lg:flex-1 min-w-0">
          <CodeEditor file={active} value={files[active] ?? ''} readOnly />
        </section>
        <section className="h-[50vh] lg:h-auto lg:w-[40%] border-t lg:border-t-0 lg:border-l border-vs-border">
          {row.assignment.project.project_type === 'react'
            ? <Suspense fallback={<div className="p-4 text-vs-mute text-sm">Loading preview…</div>}><ErrorBoundary part="The preview"><ReactPreview files={files} assets={assets} /></ErrorBoundary></Suspense>
            : <ErrorBoundary part="The preview"><Preview files={files} assets={assets} isolated /></ErrorBoundary>}
        </section>
      </div>

      <div className="card space-y-3">
        <div className="flex items-center gap-3">
          <h3 className="font-semibold">Evaluation</h3>
          <span className="text-sm text-vs-mute">
            Total: <span className="text-vs-text font-mono">{total}</span> / {rubricMax}
          </span>
          {evalRow?.graded_at && (
            <span className="text-xs text-vs-mute ml-auto">
              Last graded {new Date(evalRow.updated_at || evalRow.graded_at).toLocaleString()}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {rubric.map(r => (
            <div key={r.key} className="space-y-1.5">
              <label className="label" title={r.desc}>{r.label} (0–{r.max})</label>
              <input
                type="number"
                min={0}
                max={r.max}
                step={0.5}
                className="input"
                value={scores[r.key] ?? ''}
                onChange={e => setScore(r.key, e.target.value, r.max)}
                placeholder="—"
              />
              <textarea
                className="input text-xs"
                rows={3}
                value={criterionFeedback[r.key] ?? ''}
                onChange={e => setCriterionFeedback(s => ({ ...s, [r.key]: e.target.value }))}
                placeholder={`Why this score for ${r.label.toLowerCase()}…`}
              />
            </div>
          ))}
        </div>

        <div>
          <label className="label">Overall summary (optional)</label>
          <textarea
            className="input"
            rows={2}
            value={feedback}
            onChange={e => setFeedback(e.target.value)}
            placeholder="One-sentence takeaway for the student."
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button className="btn" onClick={save} disabled={saving || aiBusy}>
            {saving ? 'Saving…' : evalRow ? 'Update grade' : 'Save grade'}
          </button>
          <button className="btn-ghost" onClick={() => void gradeWithAi()} disabled={saving || aiBusy || batchRunning}
            title={batchRunning ? 'Wait until the running grading is done' : undefined}>{aiBusy ? 'Grading…' : evalRow ? 'Regrade with AI' : 'Grade with AI'}</button>
          {evalRow && (
            <button className="btn-ghost" onClick={clearGrade} disabled={saving || aiBusy}>Clear grade</button>
          )}
          {savedAt && next && <Link className="btn-ghost" to={`/admin/submissions/${next}`}>Next student →</Link>}
          {savedAt && <span className="text-xs text-ok">Saved at {savedAt}</span>}
          {err && <span className="text-xs text-bad">{err}</span>}
        </div>
      </div>
      </>)}

      <details className="card" open>
        <summary className="font-semibold cursor-pointer">Exam integrity</summary>
        <div className="mt-3">
          <ExamActivity assignmentId={row.assignment_id} studentId={row.student_id} />
        </div>
      </details>
    </div>
  )
}
