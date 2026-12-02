import type { FileMap, Quiz, QuizKey, QuizQuestion, QuizQuestionType } from './types'

// Answers are stored as a FileMap (question id -> string) so quizzes reuse
// the same drafts / autosave / submission / auto-collect pipeline as code:
//   single    -> "<optionId>"
//   multiple  -> "<optionId>,<optionId>"   (sorted, no spaces)
//   paragraph -> the text itself (also "code" questions: paragraph + format 'code')
// supabase/migration_quiz.sql grades with the same encoding.

export function newId(prefix = ''): string {
  return prefix + Math.random().toString(36).slice(2, 10)
}

export function emptyQuiz(): Quiz {
  return { questions: [] }
}

export function normalizeQuiz(q: Quiz | null | undefined): Quiz {
  return {
    questions: Array.isArray(q?.questions) ? q!.questions : [],
    ...(q?.allowLinks ? { allowLinks: true } : {}),
  }
}

export function newQuestion(type: QuizQuestionType): QuizQuestion {
  return {
    id: newId('q'),
    type,
    prompt: '',
    points: 1,
    options: type === 'paragraph' ? [] : [
      { id: newId('o'), text: '' },
      { id: newId('o'), text: '' },
      { id: newId('o'), text: '' },
      { id: newId('o'), text: '' },
    ],
  }
}

export function decodeChoice(raw: string | undefined): string[] {
  return (raw || '').split(',').filter(Boolean)
}

export function encodeChoice(ids: string[]): string {
  return [...new Set(ids)].sort().join(',')
}

export function isAnswered(q: QuizQuestion, answers: FileMap): boolean {
  const raw = answers[q.id]
  if (q.type === 'paragraph') return !!raw && raw.trim().length > 0
  return decodeChoice(raw).length > 0
}

export function quizMaxPoints(quiz: Quiz): number {
  return quiz.questions.reduce((n, q) => n + (Number(q.points) || 0), 0)
}

/** Marks lost for a wrong answer; 0 for paragraph questions or when not set. */
export function negativeMarks(q: QuizQuestion): number {
  if (q.type === 'paragraph') return 0
  const n = Number(q.negative)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * Auto score for one choice question (mirror of the SQL grader):
 * exact correct set -> points, unanswered -> 0, otherwise -negative.
 * Returns null for paragraph questions: those need a human / AI.
 */
export function autoScore(q: QuizQuestion, key: QuizKey, answers: FileMap): number | null {
  if (q.type === 'paragraph') return null
  const correct = [...(key[q.id]?.correct || [])].sort()
  const given = decodeChoice(answers[q.id]).sort()
  if (correct.length === 0) return 0
  const same = correct.length === given.length && correct.every((c, i) => c === given[i])
  if (same) return Number(q.points) || 0
  return given.length > 0 ? -negativeMarks(q) : 0
}

export function hasNegativeMarking(quiz: Quiz): boolean {
  return quiz.questions.some(q => negativeMarks(q) > 0)
}

/** Problems that would make the quiz unanswerable or ungradable. */
export function validateQuiz(quiz: Quiz, key: QuizKey): string[] {
  const issues: string[] = []
  quiz.questions.forEach((q, i) => {
    const n = `Q${i + 1}`
    if (!q.prompt.trim()) issues.push(`${n}: question text is empty`)
    if (!(Number(q.points) > 0)) issues.push(`${n}: points must be more than 0`)
    if (q.type === 'paragraph') return
    const neg = Number(q.negative ?? 0)
    if (!Number.isFinite(neg) || neg < 0) issues.push(`${n}: negative marks can't be below 0`)
    else if (neg > Number(q.points)) issues.push(`${n}: negative marks can't be more than the question's points`)
    if (q.options.length < 2) issues.push(`${n}: needs at least 2 options`)
    if (q.options.some(o => !o.text.trim())) issues.push(`${n}: an option is empty`)
    const correct = (key[q.id]?.correct || []).filter(id => q.options.some(o => o.id === id))
    if (q.type === 'single' && correct.length !== 1) issues.push(`${n}: mark exactly one correct option`)
    if (q.type === 'multiple' && correct.length < 1) issues.push(`${n}: mark at least one correct option`)
  })
  return issues
}

/** Drops key entries for deleted questions / options. */
export function cleanKey(quiz: Quiz, key: QuizKey): QuizKey {
  const out: QuizKey = {}
  for (const q of quiz.questions) {
    const k = key[q.id]
    if (!k) continue
    if (q.type === 'paragraph') {
      if (k.model_answer?.trim()) out[q.id] = { model_answer: k.model_answer }
    } else {
      const ids = new Set(q.options.map(o => o.id))
      const correct = (k.correct || []).filter(id => ids.has(id))
      out[q.id] = { correct: q.type === 'single' ? correct.slice(0, 1) : correct }
    }
  }
  return out
}

export const QUESTION_TYPE_LABEL: Record<QuizQuestionType, string> = {
  single: 'Single choice',
  multiple: 'Multiple choice',
  paragraph: 'Paragraph',
}

// "Code" questions are paragraph questions with format: 'code' (see types.ts),
// so the server stores and grades them exactly like paragraph answers.
export type QuestionKind = QuizQuestionType | 'code'
export const QUESTION_KINDS: QuestionKind[] = ['single', 'multiple', 'paragraph', 'code']
export const QUESTION_KIND_LABEL: Record<QuestionKind, string> = { ...QUESTION_TYPE_LABEL, code: 'Code' }

export const isCodeQuestion = (q: QuizQuestion) => q.type === 'paragraph' && q.format === 'code'
export const questionKind = (q: QuizQuestion): QuestionKind => (isCodeQuestion(q) ? 'code' : q.type)

export const CODE_LANGUAGES: { id: string; label: string }[] = [
  { id: 'javascript', label: 'JavaScript / JSX' },
  { id: 'html', label: 'HTML' },
  { id: 'css', label: 'CSS' },
  { id: 'json', label: 'JSON' },
  { id: 'python', label: 'Python' },
  { id: 'java', label: 'Java' },
  { id: 'sql', label: 'SQL' },
  { id: 'plaintext', label: 'Plain text' },
]

/** File extension for a code answer's editor model (makes JSX parse in JS). */
export function codeAnswerPath(q: QuizQuestion): string {
  const ext: Record<string, string> = { javascript: 'jsx', html: 'html', css: 'css', json: 'json', python: 'py', java: 'java', sql: 'sql' }
  return `quiz-answer/${q.id}.${ext[q.language || 'javascript'] ?? 'txt'}`
}

export function newQuestionOfKind(kind: QuestionKind): QuizQuestion {
  if (kind === 'code') return { ...newQuestion('paragraph'), format: 'code', language: 'javascript' }
  return newQuestion(kind)
}
