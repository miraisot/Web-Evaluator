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
  return t === 'react' ? 'bg-info/15 text-info'
    : t === 'quiz' ? 'bg-quiz/15 text-quiz'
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
  /** Its place in an exam with sets (src/lib/exams.ts); all empty outside one. */
  exam_id?: string | null
  exam_set?: string | null
  question_no?: number | null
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

// JU End Sem Sets A-D: one criterion per marked point of the paper, in the
// paper's own words and marks (15 per question). Keys and labels are the same
// in every set so exports line up. Keep in sync with the grade-submission function.
type JuQ1 = { item: string; items: string; name: string; value: string; common: string; cols: number; width: number; example: string; invalid: string }
type JuQ2 = { items: string; header: string; second: string; extra: string }
const JU_END_SEM_Q1: Record<string, JuQ1> = {
  A: { item: 'book', items: 'books', name: 'title', value: 'pages', common: 'word', cols: 3, width: 600, example: 'River Tales, 180', invalid: 'text instead of pages, or pages outside 1 to 2000' },
  B: { item: 'product', items: 'products', name: 'name', value: 'price', common: 'word', cols: 4, width: 700, example: 'Desk Lamp, 750', invalid: 'text instead of a price, or a price outside 1 to 5000' },
  C: { item: 'employee', items: 'employees', name: 'name', value: 'age', common: 'surname', cols: 2, width: 500, example: 'Kabir Jain, 34', invalid: 'text instead of an age, or an age outside 18 to 60' },
  D: { item: 'movie', items: 'movies', name: 'title', value: 'rating', common: 'word', cols: 3, width: 650, example: 'Silver Lake, 7.5', invalid: 'text instead of a rating, or a rating outside 1 to 10' },
}
const JU_END_SEM_Q2: Record<string, JuQ2> = {
  A: { items: 'albums', header: 'No., Title, Code, Letters', second: 'title', extra: 'a code, which is the first 3 characters of the title in capitals, and the number of characters in the title' },
  B: { items: 'tasks', header: 'No., Title, Status, Owner', second: 'title', extra: 'the status as “Done” or “Pending” instead of true or false, and the owner as “User 1”, using the userId' },
  C: { items: 'posts', header: 'No., Title, Words, Preview', second: 'title', extra: 'the number of words in the title, and only the first 30 characters of the body as a preview' },
  D: { items: 'comments', header: 'No., Email, Username, Length', second: 'email', extra: 'the username, which is the part of the email before @, and the number of characters in the body as the length' },
}
const juEndSemQ1 = (q: JuQ1): RubricCriterion[] => [
  { key: 'q1_html_page', label: 'HTML: search box, button, count, cards area', max: 2, desc: `A search box with a label, an “Add ${q.item}” button, a line for the result count, and an area for the ${q.item} cards.` },
  { key: 'q1_css_grid', label: 'CSS: card grid', max: 2, desc: `Show the cards in a grid of ${q.cols} equal columns with a gap.` },
  { key: 'q1_css_responsive', label: 'CSS: 1 column on small screens', max: 1, desc: `At ${q.width}px and below, show 1 column.` },
  { key: 'q1_js_array', label: 'JS: array of 5 records shown as cards', max: 1, desc: `Create an array of objects containing the id, ${q.name} and ${q.value} of ${q.items}. Start with 5 records, and use one common ${q.common} in exactly two ${q.name}s. Show them as cards when the page opens.` },
  { key: 'q1_js_prompt', label: 'JS: one prompt, Cancel adds nothing', max: 1, desc: `“Add ${q.item}” opens only one prompt. The user types the ${q.name} and ${q.value} together, such as ${q.example}. Pressing Cancel adds nothing.` },
  { key: 'q1_js_add', label: 'JS: split text and add new card', max: 3, desc: `Split the text into a ${q.name} and a number, add them to the array as a new object, and show the new card at once.` },
  { key: 'q1_js_validation', label: 'JS: alert on invalid input', max: 2, desc: `A blank ${q.name}, ${q.invalid} shows an alert and adds nothing.` },
  { key: 'q1_js_search', label: 'JS: keyup search', max: 2, desc: `On keyup, show only ${q.items} whose ${q.name} contains the search text, ignoring capitals. Clearing the box shows every ${q.item} again.` },
  { key: 'q1_js_count', label: 'JS: result count', max: 1, desc: `Show the count, such as “Showing 2 of 5”, or “No ${q.item} found” when there are none.` },
]
const juEndSemQ2 = (q: JuQ2): RubricCriterion[] => [
  { key: 'q2_html_controls', label: 'HTML: load button and message line', max: 1, desc: `A “Load ${q.items}” button and a message line.` },
  { key: 'q2_html_table', label: 'HTML: table with header row', max: 2, desc: `A table with a proper header row: ${q.header}. The table body must be empty in the HTML file.` },
  { key: 'q2_css_table', label: 'CSS: borders, padding, header colour', max: 1, desc: 'Give the table borders and cell padding, and give the header row its own background colour.' },
  { key: 'q2_css_rows', label: 'CSS: striped rows and hover', max: 2, desc: 'Shade every second row, and change a row’s colour when the mouse is over it.' },
  { key: 'q2_js_fetch', label: 'JS: fetch and show first 8 records', max: 3, desc: `Pressing “Load ${q.items}” fetches the data and creates one table row for each of the first 8 records, with id and ${q.second}.` },
  { key: 'q2_js_columns', label: 'JS: two calculated columns', max: 3, desc: `Each row also shows ${q.extra}.` },
  { key: 'q2_js_messages', label: 'JS: loading and error messages', max: 2, desc: `Show “Loading...” while waiting, and “Could not load ${q.items}” if the computer is offline.` },
  { key: 'q2_js_no_repeat', label: 'JS: no repeated rows', max: 1, desc: 'Pressing the button again must not repeat the rows.' },
]

/** Mark scheme for "JU End Sem Set A Q1" ... "JU End Sem Set D Q2", otherwise null. */
export function juEndSemRubric(title: string | undefined | null): RubricCriterion[] | null {
  const m = /^\s*JU\s+End\s+Sem\s+Set\s+([A-D])\s+Q([12])\s*$/i.exec(title || '')
  if (!m) return null
  const set = m[1].toUpperCase()
  return m[2] === '1' ? juEndSemQ1(JU_END_SEM_Q1[set]) : juEndSemQ2(JU_END_SEM_Q2[set])
}

/** Projects whose code editor suggests code while typing. Off for all others. */
export function allowsCodeSuggestions(title: string | undefined | null): boolean {
  return juEndSemRubric(title) !== null
}

export function rubricFor(projectType: ProjectType | undefined | null, title?: string | null): RubricCriterion[] {
  // Quizzes are scored per question, not with a rubric.
  if (projectType === 'quiz') return []
  const endSem = projectType !== 'react' ? juEndSemRubric(title) : null
  if (endSem) return endSem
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

/** Homework stays open for days; a test that closes sooner than this is an exam. */
export const EXAM_MAX_HOURS = 12
/**
 * Exam rules (integrity notice, full screen, no outside pastes) or homework?
 * Not by category alone: new projects start in "Assignments", so real exams
 * are often left there.
 */
export function isExamTest(
  a: Pick<Assignment, 'starts_at' | 'ends_at' | 'seb_config_id' | 'require_admission'>,
  project: Pick<Project, 'category' | 'title'> | null | undefined,
): boolean {
  const hours = (new Date(a.ends_at).getTime() - new Date(a.starts_at).getTime()) / 3_600_000
  return Boolean(a.seb_config_id) || Boolean(a.require_admission) || hours <= EXAM_MAX_HOURS || categoryFor(project) !== 'Assignments'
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
