export type Role = 'student' | 'admin'

export type Campus = 'Hi-Tech' | 'RGIB' | 'JU' | 'Dummy'
export const CAMPUSES: Campus[] = ['Hi-Tech', 'RGIB', 'JU', 'Dummy']

// Stored as-is in profiles.section (free text, no DB constraint). RGIB uses
// 'AI/ML' and 'CSE'; the other campuses use A-D.
export const SECTIONS = ['A', 'B', 'C', 'D', 'AI/ML', 'CSE', 'Dummy'] as const
const LETTER_SECTIONS = new Set(['A', 'B', 'C', 'D'])
/** Dropdown label: "Section A" for letters, plain name for AI/ML, CSE, Dummy. */
export function sectionLabel(s: string): string {
  return LETTER_SECTIONS.has(s) ? `Section ${s}` : s
}
export const SEMESTERS = ['1', '2', '3', '4', '5', '6', '7', '8', 'Dummy'] as const
// Admitted batch, named by graduation year.
export const BATCHES = ['2025', '2026'] as const
export type Batch = typeof BATCHES[number]

export interface Profile {
  id: string
  email: string
  role: Role
  full_name?: string | null
  uid?: string | null       // university ID, entered at signup
  campus?: Campus | null
  semester?: string | null
  section?: string | null
  batch?: Batch | string | null
}

export interface StudentRosterRow {
  email: string
  name: string | null
  uid: string | null
  campus: Campus | null
  batch: string
  created_at?: string
}

export type FileMap = Record<string, string>

export type ProjectType = 'html' | 'react' | 'quiz'

export function projectTypeLabel(t: ProjectType | undefined | null): string {
  return t === 'react' ? 'React' : t === 'quiz' ? 'Quiz' : 'HTML'
}
/** Tailwind classes for the small type pill shown next to project titles. */
export function projectTypePill(t: ProjectType | undefined | null): string {
  return t === 'react' ? 'bg-cyan-900/40 text-cyan-200'
    : t === 'quiz' ? 'bg-violet-900/40 text-violet-200'
    : 'bg-vs-panel text-vs-mute'
}

// ---------- Quiz ----------------------------------------------------------
// Questions live in projects.quiz (students can read it). Correct answers
// live in the admin-only quiz_answer_keys table. A student's answers are
// stored in submissions.files / submission_drafts.files keyed by question id
// (see src/lib/quiz.ts for the encoding).
export type QuizQuestionType = 'single' | 'multiple' | 'paragraph'
export interface QuizOption { id: string; text: string }
export interface QuizQuestion {
  id: string
  type: QuizQuestionType
  prompt: string          // markdown
  points: number
  /** Marks taken off for a wrong answer (choice questions only). 0/absent = none. Unanswered never loses marks. */
  negative?: number
  options: QuizOption[]   // empty for paragraph questions
  /**
   * Paragraph questions only. 'code' shows a code editor instead of a text
   * box. Still type 'paragraph' everywhere else, so the database grader and
   * the AI grader treat it exactly like a paragraph answer.
   */
  format?: 'code'
  /** Editor language for code questions: 'javascript' | 'html' | 'css' | 'json' | 'plaintext'… */
  language?: string
}
export interface Quiz {
  questions: QuizQuestion[]
  /** Contest-style quizzes: render markdown links as clickable (new tab). Default off = exam lockdown. */
  allowLinks?: boolean
}
export interface QuizKeyEntry {
  correct?: string[]      // option ids (single: exactly one)
  model_answer?: string   // paragraph: shown to graders only
}
export type QuizKey = Record<string, QuizKeyEntry>

export interface Project {
  id: string
  title: string
  description: string
  project_type: ProjectType
  category: Category
  starter_files: FileMap
  expected_output_url?: string | null
  expected_output_path?: string | null
  reference_md?: string | null
  quiz?: Quiz | null
  created_at: string
}

export interface ProjectAsset {
  id: string
  project_id: string
  name: string
  storage_path: string
  public_url: string
  content_type: string | null
  size_bytes: number | null
}

export interface Assignment {
  id: string
  project_id: string
  assignee_email: string | null
  is_public: boolean
  starts_at: string
  ends_at: string
  created_at: string
  /** Set = must be taken in Safe Exam Browser with this config (see seb_configs). */
  seb_config_id?: string | null
  /** True = hidden until an invigilator marks the student Present (exam_attendance). */
  require_admission?: boolean
  /**
   * With require_admission: true = attendance is taken DURING the exam
   * (students start at once; only students marked Present are counted).
   * Absent until supabase/migration_attendance_during.sql has run.
   */
  attendance_during?: boolean
  /**
   * True = students can see their marks on the results page. Absent until
   * supabase/migration_results_release.sql has run; absent counts as hidden.
   */
  results_released?: boolean
}

/** How an assignment takes attendance (require_admission + attendance_during). */
export type AttendanceMode = 'off' | 'before' | 'during'
export function attendanceModeOf(a: Pick<Assignment, 'require_admission' | 'attendance_during'>): AttendanceMode {
  if (!a.require_admission) return 'off'
  return a.attendance_during ? 'during' : 'before'
}
/** A student's attendance in a "during" exam, as the database reports it. */
export type MyAttendance = 'unmarked' | 'present' | 'absent'

export interface SebConfig {
  id: string
  name: string
  config_keys: string[]
  browser_exam_keys: string[]
  // Public IP ranges (CIDR) the exam may be started from. Empty = any network.
  allowed_ip_ranges: string[]
  /** Camera + microphone proctoring for exams locked to this config. */
  proctoring_enabled: boolean
  snapshot_interval_s: number
  created_at: string
}

export interface Submission {
  id: string
  assignment_id: string
  student_id: string
  files: FileMap
  submitted_at: string
  // Collected by the server from the last autosave after the deadline;
  // submitted_at is then the time of that autosave.
  auto_collected?: boolean
}

export type RubricCriterion = { key: string; label: string; max: number; desc?: string }

export const HTML_RUBRIC: RubricCriterion[] = [
  { key: 'correctness',  label: 'Correctness',  max: 10, desc: 'Met the stated requirements; expected elements/sections present and not broken.' },
  { key: 'design',       label: 'Design / UI',  max: 10, desc: 'Visual appeal, consistent styling, Flexbox/Grid usage, responsive layout.' },
  { key: 'code_quality', label: 'Code Quality', max: 10, desc: 'Semantic markup, well-named classes, clean structure, no obvious bugs.' },
]

export const REACT_RUBRIC: RubricCriterion[] = [
  { key: 'correctness',   label: 'Correctness',   max: 10, desc: 'Met the stated requirements; expected features present and the app renders without errors.' },
  { key: 'functionality', label: 'Functionality', max: 10, desc: 'State, data flow, user interactions and conditional rendering actually work.' },
  { key: 'code_quality',  label: 'Code Quality',  max: 10, desc: 'Component structure, hooks used correctly, clean naming, no obvious bugs.' },
]

// JU Bi-Weekly 1, 2 and 3 use their own mark schemes (from the faculty's
// biweekly sheet): Correctness carries the test's marks, Design / UI and
// Code Quality are 1 mark each. Keep in sync with the grade-submission function.
const JU_DESIGN: RubricCriterion = { key: 'design', label: 'Design / UI', max: 1, desc: 'Overall visual neatness and consistent styling.' }
const JU_QUALITY: RubricCriterion = { key: 'code_quality', label: 'Code Quality', max: 1, desc: 'Clean, readable, well-organised code.' }
export const JU_BIWEEKLY_RUBRICS: Record<string, RubricCriterion[]> = {
  '1': [
    { key: 'correctness', label: 'Correctness', max: 15, desc: 'CSS Fundamentals (15): 3 selectors element/class/ID (3); specificity (2); box model (3); CSS units px/%/rem/vw (2); background colours, typography, text formatting (3); background-image/repeat/position (2).' },
    JU_DESIGN, JU_QUALITY,
  ],
  '2': [
    { key: 'correctness', label: 'Correctness', max: 20, desc: 'Flexbox, Grid and Responsive (20): Flexbox cards (5); separate Grid section (4); hover transition (3); @keyframes animation (3); media queries (3); mobile-first (2).' },
    JU_DESIGN, JU_QUALITY,
  ],
  '3': [
    { key: 'correctness', label: 'Correctness', max: 20, desc: 'JavaScript, Student Result Management (20): let/const college name and pass % (3); array of 3+ student objects (5); total/percentage function (4); grade conditionals (3); loop + innerHTML display (5).' },
    JU_DESIGN, JU_QUALITY,
  ],
}

/** "JU bi weekly 2" / "JU Bi-Weekly 2" -> '2', otherwise null. */
export function juBiweeklyNumber(title: string | undefined | null): string | null {
  const m = /^\s*JU[\s-]*bi[\s-]*weekly[\s-]*([123])\s*$/i.exec(title || '')
  return m ? m[1] : null
}

export function rubricFor(projectType: ProjectType | undefined | null, title?: string | null): RubricCriterion[] {
  // Quizzes are scored per question, not with a rubric.
  if (projectType === 'quiz') return []
  const ju = projectType !== 'react' ? juBiweeklyNumber(title) : null
  if (ju) return JU_BIWEEKLY_RUBRICS[ju]
  return projectType === 'react' ? REACT_RUBRIC : HTML_RUBRIC
}

export type Course = 'WEB 101' | 'WEB 301' | 'Quiz'
export const COURSES: Course[] = ['WEB 101', 'WEB 301', 'Quiz']
export function courseFor(projectType: ProjectType | undefined | null): Course {
  if (projectType === 'quiz') return 'Quiz'
  return projectType === 'react' ? 'WEB 301' : 'WEB 101'
}

export type Category = 'Assignments' | 'Bi-Weekly' | 'Mid-Term'
export const CATEGORIES: Category[] = ['Assignments', 'Bi-Weekly', 'Mid-Term']
export function categoryFor(project: Pick<Project, 'category' | 'title'> | null | undefined): Category {
  if (!project) return 'Assignments'
  if (project.category && (CATEGORIES as string[]).includes(project.category)) return project.category as Category
  // Fallback for rows the migration hasn't touched yet.
  return (project.title || '').toUpperCase().includes('SAMPLE') ? 'Bi-Weekly' : 'Mid-Term'
}

// Back-compat: default export used by code that doesn't know the project type.
export const RUBRIC: RubricCriterion[] = HTML_RUBRIC
export const RUBRIC_MAX = HTML_RUBRIC.reduce((n, r) => n + r.max, 0)

export interface Evaluation {
  id: string
  submission_id: string
  scores: Record<string, number>
  total: number
  max_total: number
  feedback: string
  feedback_by_criterion: Record<string, string>
  graded_by: string | null
  graded_at: string
  updated_at: string
  // Quiz only: paragraph answers still waiting for a human grade.
  pending_manual?: number
}
