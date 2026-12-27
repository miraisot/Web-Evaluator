import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../../lib/supabase'
import { useAuth } from '../../lib/auth'
import { gradeSubmission, sleep } from '../../lib/aiGrade'
import { askGradingInstructions } from '../../components/askGradingInstructions'
import { fetchAll } from '../../lib/fetchAll'
import type { Submission, Assignment, Project, Profile, Evaluation, Course, Category, Campus, RubricCriterion } from '../../lib/types'
import { COURSES, courseFor, CATEGORIES, categoryFor, CAMPUSES, rubricFor } from '../../lib/types'
import { assessRisk, REPEAT_FLAG_THRESHOLD, RISK_BADGE, summaryKey, type CodeGrowth, type IntegritySummary, type Risk, type RiskLevel, type SnapshotStats } from '../../lib/integrity'

const GRADE_INTERVAL_MS = 5000  // 12 RPM — under Gemini free tier 15 RPM

// The list loads only the columns it shows. The student's code (`files`) is
// loaded by SubmissionView when one submission is opened, and the grading
// detail (scores, feedback) only when a course is exported to CSV.
type Row = Omit<Submission, 'files'> & {
  assignment: Pick<Assignment, 'assignee_email'> & { project: Pick<Project, 'title' | 'project_type' | 'category'> }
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

// One retry after a short pause: a single dropped request shouldn't fail the page.
async function withRetry<T>(run: () => PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  let res = await run()
  if (res.error) {
    await sleep(1500)
    res = await run()
  }
  if (res.error) throw new Error(res.error.message)
  return res.data as T
}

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

function csvCell(v: unknown): string {
  const s = v == null ? '' : String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function downloadCsv(filename: string, header: string[], rows: string[][]) {
  const csv = [header, ...rows].map(r => r.map(csvCell).join(',')).join('\n')
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

async function exportCourse(course: Course, rows: Row[], riskOf: (r: Row) => Risk, flaggedExamsOf: (r: Row) => number, attendanceOf: (r: Row) => SubAttendance | undefined) {
  let details: Map<string, EvaluationDetail>
  try {
    details = await loadEvaluationDetails(rows.filter(r => r.evaluation).map(r => r.id))
  } catch (e) {
    alert(`Could not load the grades for the export: ${(e as Error).message}\nTry again in a moment.`)
    return
  }
  // Projects in one course can have different mark schemes (JU End Sem Q1 and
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
  downloadCsv(`${course.replace(' ', '-')}-submissions-${stamp}.csv`, header, data)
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
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [q, setQ] = useState('')
  const [gradeFilter, setGradeFilter] = useState<GradeFilter>('all')
  const [courseFilter, setCourseFilter] = useState<CourseFilter>('all')
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')
  const [campusFilter, setCampusFilter] = useState<CampusFilter>('all')
  const [grading, setGrading] = useState(false)
  const [gradeProgress, setGradeProgress] = useState<{ done: number; total: number; failed: number; current: string | null }>({ done: 0, total: 0, failed: 0, current: null })
  const [gradeError, setGradeError] = useState<string | null>(null)
  const [cancelGrading, setCancelGrading] = useState(false)
  // Exam integrity: per student + assignment counters (exam_integrity_summary).
  const [summaries, setSummaries] = useState<Map<string, IntegritySummary>>(new Map())
  const [riskFilter, setRiskFilter] = useState<'all' | RiskLevel | 'repeat'>('all')
  // Camera stills per student per exam, and code size vs starter per submission.
  const [stills, setStills] = useState<Map<string, SnapshotStats>>(new Map())
  const [growth, setGrowth] = useState<Map<string, CodeGrowth>>(new Map())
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
  const [subAttendance, setSubAttendance] = useState<Map<string, SubAttendance>>(new Map())
  const attendanceOf = (r: Row) => subAttendance.get(r.id)

  // A failed load shows the error and a Retry button, never an empty list
  // that looks like "no submissions".
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  useEffect(() => {
    let cancelled = false
    setLoading(true)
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

  const counts = useMemo(() => ({
    all: rows.length,
    graded: rows.filter(isGraded).length,
    ungraded: rows.filter(r => !isGraded(r)).length,
  }), [rows])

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

  const filtered = rows.filter(r => {
    if (gradeFilter === 'graded' && !isGraded(r)) return false
    if (gradeFilter === 'ungraded' && isGraded(r)) return false
    if (courseFilter !== 'all' && courseFor(r.assignment.project.project_type) !== courseFilter) return false
    if (categoryFilter !== 'all' && categoryFor(r.assignment.project) !== categoryFilter) return false
    if (campusFilter !== 'all' && campusKeyFor(r) !== campusFilter) return false
    if (riskFilter === 'repeat') { if (flaggedExamsOf(r) < REPEAT_FLAG_THRESHOLD) return false }
    else if (riskFilter !== 'all' && riskOf(r).level !== riskFilter) return false
    if (!q) return true
    const hay = [
      r.student?.email, r.student?.full_name, r.student?.uid, r.student?.campus,
      r.student?.semester, r.student?.section, r.assignment.project.title,
    ].filter(Boolean).join(' ').toLowerCase()
    return hay.includes(q.toLowerCase())
  })

  // Coding: no evaluation yet. Quizzes: choice questions are scored by the
  // database on submit, so only quizzes with paragraph answers still to score.
  const ungradedInView = filtered.filter(r => r.assignment.project.project_type === 'quiz'
    ? !r.evaluation || (r.evaluation.pending_manual ?? 0) > 0
    : !r.evaluation)

  async function runGradeAll() {
    if (grading) return
    setGradeError(null)
    const targets = ungradedInView
    if (targets.length === 0) { setGradeError('No ungraded submissions in current view.'); return }

    const label = targets.length === 1
      ? '1 submission'
      : `${targets.length} submissions (~${Math.ceil(targets.length * GRADE_INTERVAL_MS / 60000)} min)`
    if (!confirm(`Auto-grade ${label} using Gemini? This runs ~1 per 5s to stay under the free-tier rate limit.`)) return
    const instructions = await askGradingInstructions()
    if (instructions === null) return

    setCancelGrading(false)
    setGrading(true)
    setGradeProgress({ done: 0, total: targets.length, failed: 0, current: null })

    let done = 0
    let failed = 0
    for (let i = 0; i < targets.length; i++) {
      if (cancelGrading) break
      const r = targets[i]
      setGradeProgress({ done, total: targets.length, failed, current: `${r.assignment.project.title} — ${r.student?.full_name || r.student?.email || r.assignment.assignee_email || ''}` })

      let attempt = 0
      while (true) {
        try {
          const result = await gradeSubmission({
            submissionId: r.id,
            gradedBy: profile?.id ?? null,
            instructions,
          })
          setRows(prev => prev.map(x => x.id === r.id
            ? { ...x, evaluation: { total: result.total, max_total: result.max_total, graded_at: new Date().toISOString(), pending_manual: result.pending_manual ?? 0 } }
            : x))
          done += 1
          break
        } catch (e) {
          const err = e as Error & { status?: number; retryAfterMs?: number }
          if (err.status === 429 && attempt < 4) {
            const wait = err.retryAfterMs ?? (2000 * Math.pow(2, attempt))
            await sleep(wait)
            attempt += 1
            continue
          }
          failed += 1
          console.error('[grade-all]', r.id, err)
          break
        }
      }
      setGradeProgress({ done, total: targets.length, failed, current: null })
      if (i < targets.length - 1) await sleep(GRADE_INTERVAL_MS)
    }

    setGrading(false)
    setGradeProgress(p => ({ ...p, current: null }))
    if (failed > 0) setGradeError(`Finished with ${failed} failure(s). Check the console for details.`)
  }

  // Nested grouping: Campus -> Category -> Course -> rows
  const grouped = useMemo(() => {
    const byCampus = new Map<CampusKey, Map<Category, Map<Course, Row[]>>>()
    for (const r of filtered) {
      const campus = campusKeyFor(r)
      const cat = categoryFor(r.assignment.project)
      const course = courseFor(r.assignment.project.project_type)
      let byCat = byCampus.get(campus)
      if (!byCat) { byCat = new Map(); byCampus.set(campus, byCat) }
      let byCourse = byCat.get(cat)
      if (!byCourse) { byCourse = new Map(); byCat.set(cat, byCourse) }
      const list = byCourse.get(course) || []
      list.push(r)
      byCourse.set(course, list)
    }
    // Order: campuses in declared order (unassigned last), then categories, then courses.
    return CAMPUS_KEYS
      .filter(k => byCampus.has(k))
      .map(campus => {
        const byCat = byCampus.get(campus)!
        const cats = CATEGORIES
          .filter(c => byCat.has(c))
          .map(cat => {
            const byCourse = byCat.get(cat)!
            const courses = COURSES
              .filter(c => byCourse.has(c))
              .map(course => [course, byCourse.get(course)!] as const)
            return [cat, courses] as const
          })
        return [campus, cats] as const
      })
  }, [filtered])

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <h2 className="font-semibold">Submissions</h2>
        <div className="flex items-center gap-1 text-xs">
          {(['all', 'ungraded', 'graded'] as GradeFilter[]).map(f => (
            <button
              key={f}
              onClick={() => setGradeFilter(f)}
              className={`px-2 py-1 rounded border ${gradeFilter === f ? 'bg-vs-accent text-white border-vs-accent' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}
            >
              {f[0].toUpperCase() + f.slice(1)} <span className="opacity-70">({counts[f]})</span>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 text-xs">
          {(['all', ...CAMPUS_KEYS] as CampusFilter[]).map(c => (
            <button
              key={c}
              onClick={() => setCampusFilter(c)}
              className={`px-2 py-1 rounded border ${campusFilter === c ? 'bg-vs-accent text-white border-vs-accent' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}
            >
              {c === 'all' ? 'All campuses' : c} <span className="opacity-70">({campusCounts[c] ?? 0})</span>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 text-xs" title="Exam integrity signals from activity tracking">
          {(['all', 'flagged', 'review', 'clean', 'untracked'] as const).map(k => (
            <button
              key={k}
              onClick={() => setRiskFilter(k)}
              className={`px-2 py-1 rounded border ${riskFilter === k ? 'bg-vs-accent text-white border-vs-accent' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}
            >
              {k === 'all' ? 'Any integrity' : RISK_BADGE[k].label}
              {k !== 'all' && <span className="opacity-70"> ({riskCounts[k]})</span>}
            </button>
          ))}
          <button
            onClick={() => setRiskFilter('repeat')}
            title={`Students with ${REPEAT_FLAG_THRESHOLD} or more Flagged exams`}
            className={`px-2 py-1 rounded border ${riskFilter === 'repeat' ? 'bg-vs-accent text-white border-vs-accent' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}
          >
            Repeat cases <span className="opacity-70">({repeatCount})</span>
          </button>
        </div>
        <div className="flex items-center gap-1 text-xs">
          {(['all', ...CATEGORIES] as CategoryFilter[]).map(e => (
            <button
              key={e}
              onClick={() => setCategoryFilter(e)}
              className={`px-2 py-1 rounded border ${categoryFilter === e ? 'bg-vs-accent text-white border-vs-accent' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}
            >
              {e === 'all' ? 'All categories' : e} <span className="opacity-70">({categoryCounts[e] ?? 0})</span>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 text-xs">
          {(['all', ...COURSES] as CourseFilter[]).map(c => (
            <button
              key={c}
              onClick={() => setCourseFilter(c)}
              className={`px-2 py-1 rounded border ${courseFilter === c ? 'bg-vs-accent text-white border-vs-accent' : 'border-vs-border text-vs-mute hover:text-vs-text'}`}
            >
              {c === 'all' ? 'All courses' : c} <span className="opacity-70">({courseCounts[c] ?? 0})</span>
            </button>
          ))}
        </div>
        <input
          className="input max-w-sm ml-auto"
          placeholder="Search name, UID, email, campus, section, project…"
          value={q}
          onChange={e => setQ(e.target.value)}
        />
        {grading ? (
          <button
            onClick={() => setCancelGrading(true)}
            className="px-2 py-1 rounded border border-amber-500/50 text-amber-300 text-xs hover:bg-amber-500/10"
            title="Finish the current submission, then stop"
          >
            Stop grading
          </button>
        ) : (
          <button
            onClick={runGradeAll}
            disabled={ungradedInView.length === 0}
            className="px-2 py-1 rounded border border-vs-accent text-vs-accent text-xs hover:bg-vs-accent hover:text-white disabled:opacity-40 disabled:cursor-not-allowed"
            title={ungradedInView.length === 0 ? 'Nothing ungraded in current view' : `Auto-grade ${ungradedInView.length} ungraded submission(s) with Gemini`}
          >
            Grade all ({ungradedInView.length})
          </button>
        )}
      </div>
      {(grading || gradeProgress.done > 0 || gradeError) && (
        <div className="text-xs flex items-center gap-3 flex-wrap">
          {grading && (
            <span className="text-vs-mute">
              Grading {gradeProgress.done + gradeProgress.failed}/{gradeProgress.total}
              {gradeProgress.failed > 0 && <span className="text-red-400"> · {gradeProgress.failed} failed</span>}
              {gradeProgress.current && <span className="ml-2 opacity-70">{gradeProgress.current}</span>}
            </span>
          )}
          {!grading && gradeProgress.done > 0 && (
            <span className="text-emerald-300">
              Graded {gradeProgress.done}/{gradeProgress.total}
              {gradeProgress.failed > 0 && <span className="text-red-400"> · {gradeProgress.failed} failed</span>}
            </span>
          )}
          {gradeError && <span className="text-red-400">{gradeError}</span>}
        </div>
      )}
      {loading ? <div className="text-vs-mute">Loading…</div> :
        loadError ? (
          <div className="card border-red-500/50 space-y-2">
            <div className="text-red-400 text-sm">Could not load submissions: {loadError}</div>
            <div className="text-xs text-vs-mute">Your submissions are safe; only this page failed to load. Check your connection and retry.</div>
            <button className="btn text-sm" onClick={() => setReloadKey(k => k + 1)}>Retry</button>
          </div>
        ) :
        filtered.length === 0 ? <div className="text-vs-mute">No submissions{q ? ' match.' : ' yet.'}</div> :
        <div className="space-y-10">
          {grouped.map(([campus, cats]) => {
            const campusTotal = cats.reduce((n, [, courses]) => n + courses.reduce((m, [, items]) => m + items.length, 0), 0)
            return (
            <div key={campus} className="space-y-6">
              <div className="flex items-center gap-2 text-base font-semibold text-vs-text border-b-2 border-vs-border pb-1">
                <span>{campus}</span>
                <span className="opacity-60">·</span>
                <span className="text-vs-mute font-normal text-sm">{campusTotal}</span>
              </div>
              {cats.map(([category, courses]) => (
                <div key={category} className="space-y-4 pl-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-vs-text border-b border-vs-border pb-1">
                    <span>{category}</span>
                    <span className="opacity-60">·</span>
                    <span className="text-vs-mute font-normal">{courses.reduce((n, [, items]) => n + items.length, 0)}</span>
                  </div>
                  {courses.map(([course, items]) => (
                    <div key={course} className="space-y-2 pl-2">
                      <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-vs-mute">
                        <span>{course}</span>
                        <span className="opacity-60">·</span>
                        <span>{items.length}</span>
                        <button
                          onClick={() => void exportCourse(course, items, riskOf, flaggedExamsOf, attendanceOf)}
                          className="ml-auto px-2 py-0.5 rounded border border-vs-border normal-case tracking-normal text-vs-mute hover:text-vs-text"
                          title={`Download ${course} rows as CSV`}
                        >
                          Export CSV
                        </button>
                      </div>
                      {items.map(r => (
                <div key={r.id} className="card flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-sm font-medium">{r.assignment.project.title}</div>
                <div className="text-sm text-vs-text">
                  {r.student?.full_name || <span className="text-vs-mute">(no name)</span>}
                </div>
                <div className="text-xs text-vs-mute font-mono">{r.student?.email || r.assignment.assignee_email}</div>
                <div className="text-xs text-vs-mute flex flex-wrap gap-x-3 gap-y-0.5 mt-0.5">
                  {r.student?.uid && <span className="font-mono">UID: {r.student.uid}</span>}
                  {r.student?.campus && <span>Campus: {r.student.campus}</span>}
                  {r.student?.section && <span>Section: {r.student.section}</span>}
                  {r.student?.semester && <span>Sem: {r.student.semester}</span>}
                  {r.auto_collected ? (
                    <span className="text-amber-300" title="The student didn't submit; this is their last autosave, collected after the deadline.">
                      Auto-collected · last saved {new Date(r.submitted_at).toLocaleString()}
                    </span>
                  ) : (
                    <span>Submitted {new Date(r.submitted_at).toLocaleString()}</span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                {(() => {
                  const att = attendanceOf(r)
                  if (!att) return null
                  return att.counted
                    ? <span className="text-xs px-2 py-1 rounded border border-emerald-500/30 text-emerald-300" title="Attendance taken during the exam: marked Present">Present · counted</span>
                    : <span className="text-xs px-2 py-1 rounded border border-red-500/40 bg-red-500/10 text-red-300"
                        title="Attendance taken during the exam: only students marked Present are counted. Correct the mark on Exam security → Attendance if needed.">
                        Not counted ({att.attendance === 'absent' ? 'absent' : 'not marked'})
                      </span>
                })()}
                {(() => {
                  const risk = riskOf(r)
                  return (
                    <>
                      {flaggedExamsOf(r) >= REPEAT_FLAG_THRESHOLD && (
                        <span className="text-xs px-2 py-1 rounded border border-red-500/40 text-red-300" title="Flagged exams for this student across all their submissions">
                          Flagged in {flaggedExamsOf(r)} exams
                        </span>
                      )}
                      <span className={`text-xs px-2 py-1 rounded border ${RISK_BADGE[risk.level].cls}`} title={risk.reasons.join('\n')}>
                        {RISK_BADGE[risk.level].label}
                      </span>
                    </>
                  )
                })()}
                {r.evaluation?.pending_manual ? (
                  <span
                    className="text-xs px-2 py-1 rounded bg-amber-500/10 text-amber-300 border border-amber-500/30 font-mono"
                    title="Choice questions were auto-graded; paragraph answers still need a grade."
                  >
                    {r.evaluation.total}/{r.evaluation.max_total} · {r.evaluation.pending_manual} to review
                  </span>
                ) : r.evaluation ? (
                  <span className="text-xs px-2 py-1 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/30 font-mono">
                    {r.evaluation.total}/{r.evaluation.max_total}
                  </span>
                ) : (
                  <span className="text-xs px-2 py-1 rounded border border-vs-border text-vs-mute">Not graded</span>
                )}
                <Link className="btn-ghost" to={`/admin/submissions/${r.id}`}>
                  {r.evaluation ? 'Review' : 'Grade'}
                </Link>
              </div>
            </div>
                      ))}
                    </div>
                  ))}
                </div>
              ))}
            </div>
            )
          })}
        </div>
      }
    </div>
  )
}
