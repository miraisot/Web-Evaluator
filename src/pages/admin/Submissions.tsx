import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { toast } from '../../lib/toast'
import { supabase } from '../../lib/supabase'
import { useAuth } from '../../lib/auth'
import { gradingMinutes, onGraded, startGrading, useGradingRun } from '../../lib/gradingRun'
import { withRetry } from '../../lib/retry'
import { downloadCsv } from '../../lib/csv'
import { useDebounced } from '../../lib/useDebounced'
import { usePageState } from '../../lib/pageState'
import VirtualList from '../../components/VirtualList'
import { EmptyState, LoadError, SkeletonList } from '../../components/ListStates'
import { askGradingInstructions } from '../../components/askGradingInstructions'
import { fetchAll } from '../../lib/fetchAll'
import type { Submission, Assignment, Project, Profile, Evaluation, Course, Category, Campus, Quiz, RubricCriterion } from '../../lib/types'
import { COURSES, courseFor, CATEGORIES, categoryFor, CAMPUSES, projectTypeLabel, projectTypePill, rubricFor } from '../../lib/types'
import { assessRisk, REPEAT_FLAG_THRESHOLD, RISK_BADGE, summaryKey, type CodeGrowth, type IntegritySummary, type Risk, type RiskLevel, type SnapshotStats } from '../../lib/integrity'

// The list loads only the columns it shows. The student's code (`files`) is
// loaded by SubmissionView when one submission is opened, and the grading
// detail (scores, feedback) only when a list is exported to CSV.
type Row = Omit<Submission, 'files'> & {
  assignment: Pick<Assignment, 'assignee_email' | 'project_id'> & { project: Pick<Project, 'title' | 'project_type' | 'category'> }
  student: Pick<Profile, 'email' | 'full_name' | 'uid' | 'campus' | 'semester' | 'section'> | null
  evaluation: Pick<Evaluation, 'total' | 'max_total' | 'graded_at' | 'pending_manual'> | null
}
type EvaluationDetail = Pick<Evaluation, 'submission_id' | 'scores' | 'feedback' | 'feedback_by_criterion'>

// Projects are NOT embedded per row: under row-level security every embedded
// project re-runs the "assigned students may read" check (~3.6 ms a row, so
// 1000 rows hit the API's 8 s timeout). The ~100 projects are fetched once
// and matched here instead.
const LIST_SELECT = 'id, assignment_id, student_id, submitted_at, auto_collected, '
  + 'assignment:assignments(assignee_email, project_id), '
  + 'student:profiles(email, full_name, uid, campus, semester, section), '
  + 'evaluation:evaluations(total, max_total, graded_at, pending_manual)'
const PAGE = 1000

// Every submission, pages fetched in parallel (the API returns at most 1000
// rows per request).
async function loadSubmissionRows(): Promise<Row[]> {
  const [{ count, error }, projects] = await Promise.all([
    supabase.from('submissions').select('id', { count: 'exact', head: true }),
    withRetry(() => supabase.from('projects').select('id, title, project_type, category')),
  ])
  if (error) throw new Error(error.message)
  const projectById = new Map((projects as (Row['assignment']['project'] & { id: string })[]).map(p => [p.id, p]))
  // One spare page in case submissions arrive while loading.
  const pages = Math.max(1, Math.ceil((count ?? 0) / PAGE) + 1)
  const parts = await Promise.all(Array.from({ length: pages }, (_, i) => withRetry(() => supabase
    .from('submissions')
    .select(LIST_SELECT)
    .order('submitted_at', { ascending: false })
    .order('id', { ascending: true })
    .range(i * PAGE, i * PAGE + PAGE - 1))))
  type Raw = Omit<Row, 'evaluation' | 'assignment'> & {
    assignment: { assignee_email: string | null; project_id: string }
    evaluation: Row['evaluation'] | Row['evaluation'][]
  }
  const seen = new Set<string>()
  const out: Row[] = []
  for (const r of parts.flat() as unknown as Raw[]) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    const p = r.assignment ? projectById.get(r.assignment.project_id) : undefined
    out.push({
      ...r,
      assignment: {
        assignee_email: r.assignment?.assignee_email ?? null,
        project_id: r.assignment?.project_id ?? '',
        project: { title: p?.title ?? '(deleted project)', project_type: p?.project_type ?? null, category: p?.category ?? null },
      },
      // Supabase returns 1:1 relations as an array; flatten to the single row.
      evaluation: Array.isArray(r.evaluation) ? (r.evaluation[0] ?? null) : (r.evaluation ?? null),
    } as Row)
  }
  return out
}

// Scores and feedback for the CSV export, fetched only when exporting.
async function loadEvaluationDetails(submissionIds: string[]): Promise<Map<string, EvaluationDetail>> {
  const out = new Map<string, EvaluationDetail>()
  const chunks = Array.from({ length: Math.ceil(submissionIds.length / 150) }, (_, i) => submissionIds.slice(i * 150, i * 150 + 150))
  const parts = await Promise.all(chunks.map(ids => withRetry(() => supabase
    .from('evaluations')
    .select('submission_id, scores, feedback, feedback_by_criterion')
    .in('submission_id', ids))))
  for (const e of parts.flat() as EvaluationDetail[]) out.set(e.submission_id, e)
  return out
}

// Attendance per submission for exams that take attendance during the exam
// (view submission_attendance; empty before migration_attendance_during.sql).
// A submission not in the map always counts.
type SubAttendance = { attendance: 'present' | 'absent' | 'unmarked'; counted: boolean }
async function loadSubmissionAttendance(): Promise<Map<string, SubAttendance>> {
  const data = await fetchAll((from, to) => supabase.from('submission_attendance')
    .select('submission_id, attendance, counted')
    .order('submission_id', { ascending: true }).range(from, to))
  return new Map((data as (SubAttendance & { submission_id: string })[] || []).map(r => [r.submission_id, r]))
}
const ATTENDANCE_TEXT: Record<SubAttendance['attendance'], string> = {
  present: 'Present', absent: 'Absent', unmarked: 'Not marked',
}

const UNASSIGNED_CAMPUS = '(no campus)'
type CampusKey = Campus | typeof UNASSIGNED_CAMPUS

async function exportRows(name: string, rows: Row[], riskOf: (r: Row) => Risk, flaggedExamsOf: (r: Row) => number, attendanceOf: (r: Row) => SubAttendance | undefined) {
  let details: Map<string, EvaluationDetail>
  try {
    details = await loadEvaluationDetails(rows.filter(r => r.evaluation).map(r => r.id))
  } catch (e) {
    toast.error(`Could not load the grades for the export: ${(e as Error).message}\nTry again in a moment.`)
    return
  }
  // The exported projects can have different mark schemes (JU End Sem Q1 and
  // Q2 have their own criteria), so the columns cover every project exported.
  const criteria = new Map<string, RubricCriterion>()
  for (const { assignment: { project } } of rows) {
    if (project.project_type == null) continue
    for (const c of rubricFor(project.project_type, project.title)) if (!criteria.has(c.key)) criteria.set(c.key, c)
  }
  const rubric = [...criteria.values()]
  const header = [
    'Student Name', 'UID', 'Email', 'Campus', 'Section', 'Semester',
    'Project', 'Submitted At', 'Auto-collected', 'Attendance', 'Counted',
    ...rubric.flatMap(c => [`${c.label} (/${c.max})`, `${c.label} feedback`]),
    'Total', 'Max', 'Graded At', 'Overall Summary',
    'Integrity', 'Integrity notes', 'Flagged exams (all)',
  ]
  const data = rows.map(r => {
    const ev = r.evaluation
    const detail = details.get(r.id)
    const scores = detail?.scores || {}
    const fbc = detail?.feedback_by_criterion || {}
    return [
      r.student?.full_name || '',
      r.student?.uid || '',
      r.student?.email || r.assignment.assignee_email || '',
      r.student?.campus || '',
      r.student?.section || '',
      r.student?.semester || '',
      r.assignment.project.title,
      new Date(r.submitted_at).toISOString(),
      r.auto_collected ? 'yes' : '',
      attendanceOf(r) ? ATTENDANCE_TEXT[attendanceOf(r)!.attendance] : '',
      attendanceOf(r) && !attendanceOf(r)!.counted ? 'No' : 'Yes',
      ...rubric.flatMap(c => [
        scores[c.key] != null ? String(scores[c.key]) : '',
        fbc[c.key] || '',
      ]),
      ev?.total != null ? String(ev.total) : '',
      ev?.max_total != null ? String(ev.max_total) : '',
      ev?.graded_at ? new Date(ev.graded_at).toISOString() : '',
      detail?.feedback || '',
      RISK_BADGE[riskOf(r).level].label,
      riskOf(r).level === 'clean' || riskOf(r).level === 'untracked' ? '' : riskOf(r).reasons.join(' '),
      String(flaggedExamsOf(r)),
    ]
  })
  const stamp = new Date().toISOString().slice(0, 10)
  downloadCsv(`${name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')}-submissions-${stamp}.csv`, [header, ...data])
}

type GradeFilter = 'all' | 'graded' | 'ungraded'
type CourseFilter = 'all' | Course
type CategoryFilter = 'all' | Category
type CampusFilter = 'all' | CampusKey

const CAMPUS_KEYS: CampusKey[] = [...CAMPUSES, UNASSIGNED_CAMPUS]
const STUDENT_CAMPUSES: Campus[] = ['Hi-Tech', 'RGIB', 'JU']
function campusKeyFor(row: Row): CampusKey {
  const c = row.student?.campus
  if (!c) return UNASSIGNED_CAMPUS
  return (STUDENT_CAMPUSES as string[]).includes(c) ? (c as Campus) : UNASSIGNED_CAMPUS
}

// A quiz with paragraph answers still to read counts as ungraded.
function isGraded(r: Row): boolean {
  return !!r.evaluation && !r.evaluation.pending_manual
}

export default function Submissions() {
  const { profile } = useAuth()
  const [rows, setRows] = usePageState<Row[]>('subs.rows', [])
  const [loading, setLoading] = useState(rows.length === 0)
  const [q, setQ] = usePageState('subs.q', '')
  const [gradeFilter, setGradeFilter] = usePageState<GradeFilter>('subs.grade', 'all')
  const [courseFilter, setCourseFilter] = usePageState<CourseFilter>('subs.course', 'all')
  const [categoryFilter, setCategoryFilter] = usePageState<CategoryFilter>('subs.category', 'all')
  const [campusFilter, setCampusFilter] = usePageState<CampusFilter>('subs.campus', 'all')
  // One test (project): from "Work & grades" on the Assigned tests page, or the filter.
  const [params, setParams] = useSearchParams()
  const [projectFilter, setProjectFilter] = usePageState('subs.project', 'all')
  useEffect(() => {
    const id = params.get('project')
    if (!id) return
    clearFilters()
    setProjectFilter(id)
    setOpen(o => ({ ...o, [id]: true }))
    setParams({}, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params])
  // Which tests are unfolded; unset = decided by what is on screen.
  const [open, setOpen] = usePageState<Record<string, boolean>>('subs.open', {})
  const [more, setMore] = usePageState('subs.more', false)
  const [, setOrder] = usePageState<string[]>('subs.order', [])
  const grading = useGradingRun().running
  useEffect(() => onGraded((id, g) => setRows(rs => rs.map(r => (r.id === id ? { ...r, evaluation: { total: g.total, max_total: g.max_total, graded_at: g.graded_at, pending_manual: g.pending_manual } } : r)))), [setRows])
  // Exam integrity: per student + assignment counters (exam_integrity_summary).
  const [summaries, setSummaries] = usePageState<Map<string, IntegritySummary>>('subs.summaries', new Map())
  const [riskFilter, setRiskFilter] = usePageState<'all' | RiskLevel | 'repeat'>('subs.risk', 'all')
  // Camera stills per student per exam, and code size vs starter per submission.
  const [stills, setStills] = usePageState<Map<string, SnapshotStats>>('subs.stills', new Map())
  const [growth, setGrowth] = usePageState<Map<string, CodeGrowth>>('subs.growth', new Map())
  useEffect(() => {
    fetchAll((from, to) => supabase.from('exam_integrity_summary').select('*')
      .order('assignment_id', { ascending: true }).order('student_id', { ascending: true }).range(from, to))
      .then(data => setSummaries(new Map((data as IntegritySummary[] || []).map(s => [summaryKey(s.assignment_id, s.student_id), s]))))
      .catch(e => console.warn('[submissions] integrity summary unavailable:', e))
    fetchAll((from, to) => supabase.from('proctoring_snapshot_stats').select('*')
      .order('assignment_id', { ascending: true }).order('student_id', { ascending: true }).range(from, to))
      .then(data => setStills(new Map((data as SnapshotStats[] || []).map(s => [summaryKey(s.assignment_id, s.student_id), s]))))
      .catch(e => console.warn('[submissions] camera stats unavailable:', e))
    fetchAll((from, to) => supabase.from('submission_code_growth').select('*')
      .order('submission_id', { ascending: true }).range(from, to))
      .then(data => setGrowth(new Map((data as CodeGrowth[] || []).map(g => [g.submission_id, g]))))
      .catch(e => console.warn('[submissions] code growth unavailable:', e))
  }, [])

  // Attendance (during-exam mode). Reloaded with the list.
  const [subAttendance, setSubAttendance] = usePageState<Map<string, SubAttendance>>('subs.attendance', new Map())
  const attendanceOf = (r: Row) => subAttendance.get(r.id)

  // A failed load shows the error and a Retry button, never an empty list
  // that looks like "no submissions".
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  useEffect(() => {
    let cancelled = false
    setLoading(rows.length === 0)
    setLoadError(null)
    loadSubmissionRows()
      .then(data => { if (!cancelled) setRows(data) })
      .catch(e => {
        console.error('[submissions] load failed:', e)
        if (!cancelled) setLoadError((e as Error).message || 'Unknown error')
      })
      .finally(() => { if (!cancelled) setLoading(false) })
    loadSubmissionAttendance()
      .then(m => { if (!cancelled) setSubAttendance(m) })
      .catch(e => console.warn('[submissions] attendance unavailable:', e))
    return () => { cancelled = true }
  }, [reloadKey])

  // Risk per submission, computed once per data load.
  const riskById = useMemo(() => {
    const m = new Map<string, Risk>()
    for (const r of rows) {
      const k = summaryKey(r.assignment_id, r.student_id)
      m.set(r.id, assessRisk(summaries.get(k), { stills: stills.get(k), growth: growth.get(r.id) }))
    }
    return m
  }, [rows, summaries, stills, growth])
  // Integrity history: how many of each student's exams are Flagged (all
  // submissions, not just the ones shown). REPEAT_FLAG_THRESHOLD or more = repeat case.
  const flaggedByStudent = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of rows) if (riskById.get(r.id)?.level === 'flagged') m.set(r.student_id, (m.get(r.student_id) ?? 0) + 1)
    return m
  }, [rows, riskById])
  const flaggedExamsOf = (r: Row) => flaggedByStudent.get(r.student_id) ?? 0
  const repeatCount = useMemo(() => rows.filter(r => (flaggedByStudent.get(r.student_id) ?? 0) >= REPEAT_FLAG_THRESHOLD).length, [rows, flaggedByStudent])
  const riskOf = (r: Row): Risk => riskById.get(r.id) ?? assessRisk(null)
  const riskCounts = useMemo(() => {
    const c: Record<RiskLevel, number> = { flagged: 0, review: 0, clean: 0, untracked: 0 }
    for (const v of riskById.values()) c[v.level]++
    return c
  }, [riskById])

  const counts = useMemo(() => {
    const of = projectFilter === 'all' ? rows : rows.filter(r => r.assignment.project_id === projectFilter)
    const graded = of.filter(isGraded).length
    return { all: of.length, graded, ungraded: of.length - graded }
  }, [rows, projectFilter])

  const courseCounts = useMemo(() => {
    const c: Record<string, number> = { all: rows.length }
    for (const course of COURSES) c[course] = 0
    for (const r of rows) c[courseFor(r.assignment.project.project_type)] = (c[courseFor(r.assignment.project.project_type)] || 0) + 1
    return c
  }, [rows])

  const categoryCounts = useMemo(() => {
    const c: Record<string, number> = { all: rows.length }
    for (const g of CATEGORIES) c[g] = 0
    for (const r of rows) {
      const k = categoryFor(r.assignment.project)
      c[k] = (c[k] || 0) + 1
    }
    return c
  }, [rows])

  const campusCounts = useMemo(() => {
    const c: Record<string, number> = { all: rows.length }
    for (const k of CAMPUS_KEYS) c[k] = 0
    for (const r of rows) {
      const k = campusKeyFor(r)
      c[k] = (c[k] || 0) + 1
    }
    return c
  }, [rows])

  const search = useDebounced(q).trim().toLowerCase()
  const filtered = useMemo(() => rows.filter(r => {
    if (gradeFilter === 'graded' && !isGraded(r)) return false
    if (gradeFilter === 'ungraded' && isGraded(r)) return false
    if (projectFilter !== 'all' && r.assignment.project_id !== projectFilter) return false
    if (courseFilter !== 'all' && courseFor(r.assignment.project.project_type) !== courseFilter) return false
    if (categoryFilter !== 'all' && categoryFor(r.assignment.project) !== categoryFilter) return false
    if (campusFilter !== 'all' && campusKeyFor(r) !== campusFilter) return false
    if (riskFilter === 'repeat') { if (flaggedExamsOf(r) < REPEAT_FLAG_THRESHOLD) return false }
    else if (riskFilter !== 'all' && riskOf(r).level !== riskFilter) return false
    if (!search) return true
    const hay = [
      r.student?.email, r.student?.full_name, r.student?.uid, r.student?.campus,
      r.student?.semester, r.student?.section, r.assignment.project.title,
    ].filter(Boolean).join(' ').toLowerCase()
    return hay.includes(search)
  // riskOf and flaggedExamsOf only read riskById and flaggedByStudent.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [rows, gradeFilter, courseFilter, categoryFilter, campusFilter, riskFilter, projectFilter, search, riskById, flaggedByStudent])
  const moreFilters = [courseFilter, categoryFilter, riskFilter].filter(f => f !== 'all').length
  const anyFilter = !!search || projectFilter !== 'all' || gradeFilter !== 'all' || courseFilter !== 'all' || categoryFilter !== 'all' || campusFilter !== 'all' || riskFilter !== 'all'
  function clearFilters() {
    setQ(''); setProjectFilter('all'); setGradeFilter('all'); setCourseFilter('all'); setCategoryFilter('all'); setCampusFilter('all'); setRiskFilter('all')
  }

  // One group per project, the one with the newest work first.
  const tests = useMemo(() => {
    const m = new Map<string, Row[]>()
    for (const r of filtered) {
      const list = m.get(r.assignment.project_id)
      if (list) list.push(r); else m.set(r.assignment.project_id, [r])
    }
    // Rows come newest first, so the first row is a test's newest work.
    return [...m].map(([id, list]) => ({ id, project: list[0].assignment.project, rows: list, newest: list[0].submitted_at }))
      .sort((x, y) => new Date(y.newest).getTime() - new Date(x.newest).getTime())
  }, [filtered])
  // For "next student" on the page of one submission.
  useEffect(() => { setOrder(tests.flatMap(t => t.rows.map(r => r.id))) }, [tests, setOrder])
  // Tests to pick from, newest first.
  const projectChoices = useMemo(() => [...new Map(rows.map(r => [r.assignment.project_id, r.assignment.project.title]))], [rows])

  // Coding: no evaluation yet. Quizzes: choice questions are scored by the
  // database on submit, so only quizzes with paragraph answers still to score.
  const toGrade = (list: Row[]) => list.filter(r => r.assignment.project.project_type === 'quiz'
    ? !r.evaluation || (r.evaluation.pending_manual ?? 0) > 0
    : !r.evaluation)
  const graded = (list: Row[]) => list.filter(r => r.evaluation)
  const ungradedShown = toGrade(filtered)

  const target = (r: Row) => ({ id: r.id, label: `${r.assignment.project.title} — ${r.student?.full_name || r.student?.email || r.assignment.assignee_email || ''}` })
  const count = (n: number) => `${n} submission${n === 1 ? '' : 's'}`

  async function grade(list: Row[]) {
    if (!list.length || grading) return
    const instructions = await askGradingInstructions({
      title: `Grade ${count(list.length)} with Gemini?`,
      notes: [`It takes about ${gradingMinutes(list.length)} min. You can use other admin pages meanwhile, but keep this tab open.`],
    })
    if (instructions !== null) void startGrading({ targets: list.map(target), instructions, gradedBy: profile?.id ?? null })
  }

  // Grades again what is graded already. Quizzes: only written answers are
  // read again; multiple choice is scored by the database.
  async function regrade(list: Row[]) {
    if (!list.length || grading) return
    let targets = list
    const quizIds = [...new Set(list.filter(r => r.assignment.project.project_type === 'quiz').map(r => r.assignment.project_id))]
    if (quizIds.length) {
      try {
        const quizzes = await withRetry(() => supabase.from('projects').select('id, quiz').in('id', quizIds)) as { id: string; quiz: Quiz | null }[]
        const written = new Set(quizzes.filter(p => p.quiz?.questions?.some(x => x.type === 'paragraph')).map(p => p.id))
        targets = list.filter(r => r.assignment.project.project_type !== 'quiz' || written.has(r.assignment.project_id))
      } catch (e) { toast.error(`Could not check the quiz questions: ${(e as Error).message}`); return }
    }
    if (!targets.length) { toast.info('This quiz has only multiple-choice questions, which are scored automatically. To score everyone again after changing the answer key, open the project and press Save.'); return }
    const coding = targets.some(r => r.assignment.project.project_type !== 'quiz')
    const quiz = targets.some(r => r.assignment.project.project_type === 'quiz')
    const instructions = await askGradingInstructions({
      title: `Regrade ${count(targets.length)} with Gemini?`,
      start: 'Start regrading',
      notes: [
        ...(coding ? ['Coding projects: the marks and feedback are replaced, also those you changed by hand.'] : []),
        ...(quiz ? ['Quizzes: written answers the AI scored are read again. Marks you entered by hand and multiple-choice marks stay.'] : []),
        'You can put all old grades back afterwards, until you reload or close this tab.',
        'If students can see their marks for a test already, they see the new ones at once.',
        `It takes about ${gradingMinutes(targets.length)} min.`,
      ],
    })
    if (instructions !== null) void startGrading({ targets: targets.map(target), instructions, gradedBy: profile?.id ?? null, regrade: true })
  }

  const select = 'input !py-1.5 !w-auto max-w-full'
  function row(r: Row) {
    const att = attendanceOf(r), risk = riskOf(r)
    return (
      <div className="rounded border border-vs-border bg-vs-bg px-3 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4">
        <div className="min-w-0">
          <div className="text-sm font-medium">{r.student?.full_name || <span className="text-vs-mute">(no name)</span>}</div>
          <div className="text-xs text-vs-mute break-all">{r.student?.email || r.assignment.assignee_email}</div>
          <div className="text-xs text-vs-mute flex flex-wrap gap-x-3 gap-y-0.5 mt-0.5">
            {r.student?.uid && <span>UID: {r.student.uid}</span>}
            {r.student?.campus && <span>{r.student.campus}</span>}
            {r.student?.section && <span>Section {r.student.section}</span>}
            {r.student?.semester && <span>Sem {r.student.semester}</span>}
            {r.auto_collected ? (
              <span className="text-warn" title="The student didn't submit; this is their last autosave, collected after the deadline.">
                Auto-collected · last saved {new Date(r.submitted_at).toLocaleString()}
              </span>
            ) : <span>Submitted {new Date(r.submitted_at).toLocaleString()}</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:justify-end lg:shrink-0 text-xs">
          {att && (att.counted
            ? <span className="px-2 py-1 rounded border border-ok/30 text-ok" title="Attendance taken during the exam: marked Present">Present · counted</span>
            : <span className="px-2 py-1 rounded border border-bad/40 bg-bad/10 text-bad"
                title="Attendance taken during the exam: only students marked Present are counted. Correct the mark on Exam security → Attendance if needed.">
                Not counted ({att.attendance === 'absent' ? 'absent' : 'not marked'})
              </span>)}
          {flaggedExamsOf(r) >= REPEAT_FLAG_THRESHOLD && (
            <span className="px-2 py-1 rounded border border-bad/40 text-bad" title="Flagged exams for this student across all their submissions">
              Flagged in {flaggedExamsOf(r)} exams
            </span>
          )}
          <span className={`px-2 py-1 rounded border ${RISK_BADGE[risk.level].cls}`} title={risk.reasons.join('\n')}>{RISK_BADGE[risk.level].label}</span>
          {r.evaluation?.pending_manual ? (
            <span className="px-2 py-1 rounded bg-warn/10 text-warn border border-warn/30 font-mono" title="Choice questions were auto-graded; paragraph answers still need a grade.">
              {r.evaluation.total}/{r.evaluation.max_total} · {r.evaluation.pending_manual} to review
            </span>
          ) : r.evaluation ? (
            <span className="px-2 py-1 rounded bg-ok/10 text-ok border border-ok/30 font-mono">{r.evaluation.total}/{r.evaluation.max_total}</span>
          ) : <span className="px-2 py-1 rounded border border-vs-border text-vs-mute">Not graded</span>}
          <Link className="btn-ghost" to={`/admin/submissions/${r.id}`}>{r.evaluation ? 'Review' : 'Grade'}</Link>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold mr-auto">Submissions</h2>
        <button className="btn" disabled={grading || !ungradedShown.length} onClick={() => void grade(ungradedShown)}
          title="Grades every submission shown below that has no grade yet">Grade all ({ungradedShown.length})</button>
        <button className="btn-ghost" disabled={!filtered.length}
          onClick={() => void exportRows(tests.length === 1 ? tests[0].project.title : 'All', filtered, riskOf, flaggedExamsOf, attendanceOf)}>Export CSV</button>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1" role="group" aria-label="Show">
            {([['all', 'All'], ['ungraded', 'Not graded'], ['graded', 'Graded']] as const).map(([f, label]) => (
              <button key={f} aria-pressed={gradeFilter === f} onClick={() => setGradeFilter(f)}
                className={`px-3 py-1.5 rounded border text-sm ${gradeFilter === f ? 'bg-vs-fill text-white border-vs-accent' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}>
                {label} <span className="opacity-70">{counts[f]}</span>
              </button>
            ))}
          </div>
          <input className="input sm:max-w-xs !py-1.5 sm:ml-auto" type="search" aria-label="Search submissions"
            placeholder="Search name, UID, email, section…" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select className={`${select} sm:max-w-[260px]`} aria-label="Test" value={projectFilter} onChange={e => setProjectFilter(e.target.value)}>
            <option value="all">All tests</option>
            {projectFilter !== 'all' && !projectChoices.some(([id]) => id === projectFilter) && <option value={projectFilter}>This test</option>}
            {projectChoices.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
          </select>
          <select className={select} aria-label="Campus" value={campusFilter} onChange={e => setCampusFilter(e.target.value as CampusFilter)}>
            <option value="all">All campuses</option>
            {CAMPUS_KEYS.map(c => <option key={c} value={c}>{c} ({campusCounts[c] ?? 0})</option>)}
          </select>
          <button className="text-sm text-vs-accent hover:underline px-1" aria-expanded={more} onClick={() => setMore(m => !m)}>
            {more ? 'Fewer filters' : 'More filters'}{moreFilters > 0 && ` (${moreFilters} set)`}
          </button>
          {anyFilter && <button className="text-sm text-vs-accent hover:underline px-1" onClick={clearFilters}>Clear filters</button>}
          {more && (
            <div className="w-full flex flex-wrap gap-2">
              <select className={select} aria-label="Integrity" value={riskFilter} onChange={e => setRiskFilter(e.target.value as typeof riskFilter)}>
                <option value="all">Any integrity</option>
                {(['flagged', 'review', 'clean', 'untracked'] as const).map(k => <option key={k} value={k}>{RISK_BADGE[k].label} ({riskCounts[k]})</option>)}
                <option value="repeat">Repeat cases: {REPEAT_FLAG_THRESHOLD}+ flagged exams ({repeatCount})</option>
              </select>
              <select className={select} aria-label="Category" value={categoryFilter} onChange={e => setCategoryFilter(e.target.value as CategoryFilter)}>
                <option value="all">All categories</option>
                {CATEGORIES.map(c => <option key={c} value={c}>{c} ({categoryCounts[c] ?? 0})</option>)}
              </select>
              <select className={select} aria-label="Course" value={courseFilter} onChange={e => setCourseFilter(e.target.value as CourseFilter)}>
                <option value="all">All courses</option>
                {COURSES.map(c => <option key={c} value={c}>{c} ({courseCounts[c] ?? 0})</option>)}
              </select>
            </div>
          )}
        </div>
      </div>

      {loading ? <SkeletonList rows={6} /> :
        loadError ? <LoadError what="submissions" message={loadError} onRetry={() => setReloadKey(k => k + 1)} /> :
        filtered.length === 0 ? (anyFilter ? (
          <EmptyState title="No submissions match">
            <button className="btn-ghost" onClick={clearFilters}>Clear search and filters</button>
          </EmptyState>
        ) : (
          <EmptyState title="No submissions yet">
            <p>They appear here when students submit, or when unfinished work is collected after the deadline.</p>
            <Link className="btn inline-block" to="/admin/assignments">Assign a test</Link>
          </EmptyState>
        )) :
        <div className="space-y-3 fade-in">
          {tests.map((t, i) => {
            const isOpen = open[t.id] ?? (i === 0 || !!search)
            const left = toGrade(t.rows), has = graded(t.rows)
            return (
              <section key={t.id} className="card !p-3 space-y-3" aria-label={t.project.title}>
                <div className="flex flex-wrap items-center gap-2">
                  <button className="flex-1 min-w-[14rem] flex items-start gap-2 text-left" aria-expanded={isOpen}
                    onClick={() => setOpen(o => ({ ...o, [t.id]: !isOpen }))}>
                    <span aria-hidden className="text-vs-mute">{isOpen ? '▾' : '▸'}</span>
                    <span className="min-w-0">
                      <span className="font-medium break-words">{t.project.title}</span>{' '}
                      <span className={`px-1.5 py-0.5 rounded text-[11px] ${projectTypePill(t.project.project_type)}`}>{projectTypeLabel(t.project.project_type)}</span>
                      <span className="block text-xs text-vs-mute">
                        {count(t.rows.length)} · {t.rows.filter(isGraded).length} graded · newest {new Date(t.newest).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}
                      </span>
                    </span>
                  </button>
                  {left.length > 0 && <button className="btn text-xs" disabled={grading} onClick={() => void grade(left)}>Grade {left.length}</button>}
                  {has.length > 0 && <button className="btn-ghost text-xs" disabled={grading} onClick={() => void regrade(has)} title="Grades everyone in this test who has a grade again">Regrade all {has.length}</button>}
                  <button className="btn-ghost text-xs" onClick={() => void exportRows(t.project.title, t.rows, riskOf, flaggedExamsOf, attendanceOf)}>Export CSV</button>
                </div>
                {isOpen && <VirtualList items={t.rows} keyOf={r => r.id} estimate={92} render={row} />}
              </section>
            )
          })}
        </div>
      }
    </div>
  )
}
