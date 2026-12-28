import { FormEvent, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { usePageState } from '../../lib/pageState'
import { toast } from '../../lib/toast'
import { supabase } from '../../lib/supabase'
import { withRetry } from '../../lib/retry'
import { EmptyState, LoadError, SkeletonList } from '../../components/ListStates'
import { deleteWithUndo, notDeleted } from '../../lib/undo'
import { confirmProjectRemoval } from '../../lib/removeWork'
import { blankQuestion } from '../../lib/newQuestion'
import { byPlace, setsOf, SET_LETTERS, type Exam } from '../../lib/exams'
import Field from '../../components/Field'
import { useDebounced } from '../../lib/useDebounced'
import VirtualList from '../../components/VirtualList'
import MarkdownEditor from '../../components/MarkdownEditor'
import type { Project, ProjectType, Category } from '../../lib/types'
import { CATEGORIES, categoryFor, projectTypeLabel, projectTypePill } from '../../lib/types'
import { WEB301_TEMPLATES, WEB301_PRACTICE } from '../../exam-templates/web301'
import { JU_TEMPLATES } from '../../exam-templates/ju'

// Persist the create-form draft so switching to another admin tab
// (Assignments / Submissions) and back doesn't wipe what the user typed.
const DRAFT_KEY = 'admin:newProjectDraft:v2'
type Draft = { title: string; desc: string; type: ProjectType; templateId: string; category: Category }
function loadDraft(): Draft {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY)
    if (!raw) return { title: '', desc: '', type: 'html', templateId: '', category: 'Assignments' }
    const d = JSON.parse(raw) as Partial<Draft>
    return {
      title: d.title ?? '',
      desc: d.desc ?? '',
      type: d.type === 'react' || d.type === 'quiz' ? d.type : 'html',
      templateId: d.templateId ?? '',
      category: (CATEGORIES as string[]).includes(d.category || '') ? (d.category as Category) : 'Assignments',
    }
  } catch {
    return { title: '', desc: '', type: 'html', templateId: '', category: 'Assignments' }
  }
}

// Only what the list shows: starter files and quizzes make the rows many times bigger.
type Row = Pick<Project, 'id' | 'title' | 'description' | 'project_type' | 'category' | 'created_at' | 'exam_id' | 'exam_set' | 'question_no'>
/** One entry of the list: an exam with its questions, or a project of its own. */
type Entry = { exam: Exam; questions: Row[] } | { exam: null; project: Row }
const TYPES: [ProjectType, string][] = [['html', 'HTML / CSS / JS'], ['react', 'React'], ['quiz', 'Quiz']]

export default function Projects() {
  const nav = useNavigate()
  const [rows, setRows] = usePageState<Row[]>('projects.rows', [])
  const [exams, setExams] = usePageState<Exam[]>('projects.exams', [])
  const [newExam, setNewExam] = useState(false)
  const [loading, setLoading] = useState(rows.length === 0)
  const [loadError, setLoadError] = useState<string | null>(null)
  const initial = loadDraft()
  const [title, setTitle] = useState(initial.title)
  const [desc, setDesc] = useState(initial.desc)
  const [type, setType] = useState<ProjectType>(initial.type)
  const [templateId, setTemplateId] = useState<string>(initial.templateId)
  const [category, setCategory] = useState<Category>(initial.category)
  const [busy, setBusy] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  // A form that was being filled in is open again when the admin comes back.
  const [creating, setCreating] = useState(!!(initial.title || initial.desc || initial.templateId))
  const [query, setQuery] = usePageState('projects.query', '')
  const [typeFilter, setTypeFilter] = usePageState<'all' | ProjectType>('projects.type', 'all')
  const [categoryFilter, setCategoryFilter] = usePageState<'all' | Category>('projects.category', 'all')

  // Save draft on every change; clear it after a successful create.
  useEffect(() => {
    try {
      if (!title && !desc && !templateId && type === 'html' && category === 'Assignments') {
        sessionStorage.removeItem(DRAFT_KEY)
      } else {
        sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ title, desc, type, templateId, category }))
      }
    } catch { /* storage disabled — ignore */ }
  }, [title, desc, type, templateId, category])

  function applyTemplate(id: string) {
    setTemplateId(id)
    if (!id) return
    const ju = JU_TEMPLATES.find(t => t.id === id)
    if (ju) {
      setType('html')
      setTitle(ju.title)
      setDesc(ju.description)
      return
    }
    const tpl = [...WEB301_TEMPLATES, ...WEB301_PRACTICE].find(t => t.id === id)
    if (!tpl) return
    setType('react')
    setTitle(tpl.title)
    setDesc(tpl.description)
  }

  async function load() {
    try {
      const [data, list] = await Promise.all([
        withRetry(() => supabase.from('projects')
          .select('id, title, description, project_type, category, created_at, exam_id, exam_set, question_no').order('created_at', { ascending: false })),
        withRetry(() => supabase.from('exams').select('id, title, created_at')),
      ])
      setRows(notDeleted((data as Row[]) || []))
      setExams(notDeleted((list as Exam[]) || []))
      setLoadError(null)
    } catch (e) { setLoadError((e as Error).message) } // the rows on screen stay
    finally { setLoading(false) }
  }
  useEffect(() => { load() }, [])

  async function create(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    const payload: Record<string, unknown> = { title, description: desc, category, ...blankQuestion(type) }
    if (templateId) {
      const tpl = [...WEB301_TEMPLATES, ...WEB301_PRACTICE, ...JU_TEMPLATES].find(t => t.id === templateId)
      if (tpl) payload.starter_files = tpl.starter_files
    }
    const { data: created, error } = await supabase.from('projects').insert(payload).select('id').single()
    setBusy(false)
    if (error) return toast.error(error.message)
    const wasQuiz = type === 'quiz'
    setTitle(''); setDesc(''); setType('html'); setTemplateId(''); setCategory('Assignments')
    try { sessionStorage.removeItem(DRAFT_KEY) } catch { /* ignore */ }
    // A new quiz is empty: go straight to the question builder.
    const newId = (created as { id: string }).id
    toast.success('Project created.', { ms: 12_000, action: { label: 'Assign it', run: () => nav(`/admin/assignments?assign=${newId}`) } })
    setCreating(false)
    if (wasQuiz) { nav(`/admin/projects/${newId}`); return }
    void load()
  }

  async function importAll(list: { id: string; title: string; description: string; starter_files: Record<string, string> }[], project_type: ProjectType) {
    if (!confirm(`Create ${list.length} project(s) in "${category}": ${list.map(t => t.title).join(', ')}?`)) return
    setBulkBusy(true)
    const failed: string[] = []
    for (const t of list) {
      const { error } = await supabase.from('projects').insert({ title: t.title, description: t.description, project_type, category, starter_files: t.starter_files })
      if (error) failed.push(`${t.title}: ${error.message}`)
    }
    setBulkBusy(false)
    if (failed.length) toast.error(`Created ${list.length - failed.length} of ${list.length}. Not created:\n${failed.join('\n')}`)
    else { toast.success(`Created ${list.length} project(s).`); setCreating(false) }
    void load()
  }

  async function sure(ids: string[], what: string): Promise<boolean> {
    setDeleting(true)
    try {
      if (await confirmProjectRemoval(ids, what)) return true
      toast.info('Nothing was deleted.')
    } catch (e) { toast.error(`Nothing was deleted: could not check whether it is in use (${(e as Error).message}). Try again.`) }
    finally { setDeleting(false) }
    return false
  }

  async function removeExam(exam: Exam, questions: Row[]) {
    const ids = questions.map(q => q.id)
    if (!(await sure(ids, `the exam "${exam.title}" with its ${ids.length} question(s), their files`))) return
    deleteWithUndo({
      id: [exam.id, ...ids], text: `"${exam.title}" deleted`,
      hide: () => { setExams(es => es.filter(e => e.id !== exam.id)); setRows(rs => rs.filter(r => !ids.includes(r.id))) },
      restore: () => { setExams(es => (es.some(e => e.id === exam.id) ? es : [...es, exam])); setRows(rs => [...rs.filter(r => !ids.includes(r.id)), ...questions]) },
      run: async () => {
        const { error } = ids.length ? await supabase.from('projects').delete().in('id', ids) : { error: null }
        return (error ?? (await supabase.from('exams').delete().eq('id', exam.id)).error)?.message ?? null
      },
    })
  }

  async function remove(id: string) {
    const row = rows.find(r => r.id === id)
    if (!row) return
    if (!(await sure([id], `the project "${row.title}", its files`))) return
    deleteWithUndo({
      id, text: `"${row.title}" deleted`,
      hide: () => setRows(rs => rs.filter(r => r.id !== id)),
      restore: () => setRows(rs => (rs.some(r => r.id === id) ? rs : [...rs, row].sort((x, y) => (x.created_at < y.created_at ? 1 : -1)))),
      run: async () => (await supabase.from('projects').delete().eq('id', id)).error?.message ?? null,
    })
  }

  async function updateCategory(id: string, next: Category) {
    const before = rows.find(r => r.id === id)?.category as Row['category']
    const show = (category: Row['category']) => setRows(rs => rs.map(r => r.id === id ? { ...r, category } : r))
    show(next)
    const { error } = await supabase.from('projects').update({ category: next }).eq('id', id)
    if (error) { show(before); toast.error(error.message) }
  }

  const search = useDebounced(query).trim().toLowerCase()
  const shown = useMemo(() => {
    const kind = (p: Row) => (typeFilter === 'all' || (p.project_type ?? 'html') === typeFilter) && (categoryFilter === 'all' || categoryFor(p) === categoryFilter)
    const has = (text: string) => !search || text.toLowerCase().includes(search)
    const list: Entry[] = []
    // An exam is found by its own name or by one of its questions.
    for (const exam of exams) {
      const questions = rows.filter(r => r.exam_id === exam.id).sort(byPlace)
      if (questions.length ? questions.some(q => kind(q) && has(`${exam.title} ${q.title} ${q.description ?? ''}`)) : has(exam.title) && typeFilter === 'all' && categoryFilter === 'all') list.push({ exam, questions })
    }
    for (const project of rows) {
      if (!exams.some(e => e.id === project.exam_id) && kind(project) && has(`${project.title} ${project.description ?? ''}`)) list.push({ exam: null, project })
    }
    const at = (e: Entry) => (e.exam ?? e.project).created_at
    return list.sort((x, y) => (at(x) < at(y) ? 1 : -1))
  }, [rows, exams, typeFilter, categoryFilter, search])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold">Projects</h2>
        <div className="ml-auto flex flex-wrap gap-2">
          {!newExam && <button className="btn" onClick={() => { setNewExam(true); setCreating(false) }}>+ New exam with sets</button>}
          {!creating && <button className="btn-ghost" onClick={() => { setCreating(true); setNewExam(false) }}>+ New project</button>}
        </div>
      </div>
      {newExam && <NewExam onClose={() => setNewExam(false)} onMade={id => nav(`/admin/exams/${id}`)} />}
      {creating && (
      <form onSubmit={create} className="card !border-vs-accent space-y-4">
        <div className="flex items-start justify-between gap-3">
          <h2 className="font-semibold">New project</h2>
          <button type="button" className="btn-ghost" onClick={() => setCreating(false)}>Close</button>
        </div>
        <div>
          <label className="label" htmlFor="tpl">Start from a ready exam paper (optional)</label>
          <select id="tpl" className="input" value={templateId} onChange={e => applyTemplate(e.target.value)}>
            <option value="">Blank project</option>
            <optgroup label="WEB 301 Mid-Sem Phase 2">
              {WEB301_TEMPLATES.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
            </optgroup>
            <optgroup label="WEB 301 Practice (not graded)">
              {WEB301_PRACTICE.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
            </optgroup>
            <optgroup label="JU Web Development Practical">
              {JU_TEMPLATES.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
            </optgroup>
          </select>
          <details className="mt-2 text-sm">
            <summary className="cursor-pointer text-vs-accent">Create a whole set at once</summary>
            <div className="flex flex-wrap gap-2 mt-2">
              <button type="button" className="btn-ghost text-xs" disabled={bulkBusy} onClick={() => void importAll(WEB301_TEMPLATES, 'react')}>{bulkBusy ? 'Creating…' : `WEB 301 Mid-Sem (${WEB301_TEMPLATES.length})`}</button>
              <button type="button" className="btn-ghost text-xs" disabled={bulkBusy} onClick={() => void importAll(WEB301_PRACTICE, 'react')}>{`WEB 301 practice (${WEB301_PRACTICE.length})`}</button>
              <button type="button" className="btn-ghost text-xs" disabled={bulkBusy} onClick={() => void importAll(JU_TEMPLATES, 'html')}>{`JU practical (${JU_TEMPLATES.length})`}</button>
            </div>
          </details>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
        <div>
          <label className="label">Title</label>
          <input className="input" value={title} onChange={e => setTitle(e.target.value)} required />
        </div>
        <div>
          <label className="label">Category</label>
          <select className="input" value={category} onChange={e => setCategory(e.target.value as Category)}>
            {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        </div>
        <div>
          <label className="label">Project type</label>
          <div className="flex flex-wrap gap-2">
            <label className={`flex-1 cursor-pointer border rounded px-3 py-2 text-sm ${type === 'html' ? 'border-vs-accent text-vs-text' : 'border-vs-border text-vs-mute'}`}>
              <input type="radio" className="mr-2" name="ptype" checked={type === 'html'} onChange={() => setType('html')} />
              HTML / CSS / JS
            </label>
            <label className={`flex-1 cursor-pointer border rounded px-3 py-2 text-sm ${type === 'react' ? 'border-vs-accent text-vs-text' : 'border-vs-border text-vs-mute'}`}>
              <input type="radio" className="mr-2" name="ptype" checked={type === 'react'} onChange={() => setType('react')} />
              React
            </label>
            <label className={`flex-1 cursor-pointer border rounded px-3 py-2 text-sm ${type === 'quiz' ? 'border-vs-accent text-vs-text' : 'border-vs-border text-vs-mute'}`}>
              <input type="radio" className="mr-2" name="ptype" checked={type === 'quiz'} onChange={() => { setType('quiz'); setTemplateId('') }} />
              Quiz
            </label>
          </div>
          <div className="text-[11px] text-vs-mute mt-1">
            {type === 'react'
              ? 'Preview compiles JSX in the browser (via Sandpack). React Router is pre-installed.'
              : type === 'quiz'
              ? 'Single choice, multiple choice and paragraph questions. Choice questions are auto-graded; you add questions after creating it.'
              : 'Classic iframe srcdoc preview — index.html, styles.css, script.js.'}
          </div>
        </div>
        <div>
          <label className="label">{type === 'quiz' ? 'Instructions (markdown)' : 'Problem statement (markdown)'}</label>
          <MarkdownEditor
            value={desc}
            onChange={setDesc}
            placeholder={"# Build an e-commerce landing page\n\nIt should have:\n- a hero section\n- a product grid\n- a sticky header"}
            minHeight={200}
          />
        </div>
        <button className="btn" disabled={busy}>{busy ? 'Creating…' : 'Create project'}</button>
      </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input className="input sm:max-w-xs !py-1.5" type="search" aria-label="Search projects" placeholder="Search projects…" value={query} onChange={e => setQuery(e.target.value)} />
        <select className="input !w-auto !py-1.5" aria-label="Type" value={typeFilter} onChange={e => setTypeFilter(e.target.value as typeof typeFilter)}>
          <option value="all">All types</option>
          <option value="html">HTML</option><option value="react">React</option><option value="quiz">Quiz</option>
        </select>
        <select className="input !w-auto !py-1.5" aria-label="Filter by category" value={categoryFilter} onChange={e => setCategoryFilter(e.target.value as typeof categoryFilter)}>
          <option value="all">All categories</option>
          {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <span className="text-sm text-vs-mute sm:ml-auto">{shown.length} in this list, newest first</span>
      </div>

      {loadError && <LoadError what="projects" message={loadError} onRetry={() => { setLoading(rows.length === 0); void load() }} />}
      {loading ? <SkeletonList rows={5} /> : shown.length === 0 && !loadError && (rows.length + exams.length > 0 ? (
        <EmptyState title="No projects match">
          <button className="btn-ghost" onClick={() => { setQuery(''); setTypeFilter('all'); setCategoryFilter('all') }}>Show all projects</button>
        </EmptyState>
      ) : (
        <EmptyState title="No projects yet">
          <p>Press <b>New exam with sets</b> for an exam with several questions, or <b>New project</b> for a single one.</p>
        </EmptyState>
      ))}
      {shown.length > 0 && (
        <VirtualList items={shown} keyOf={e => (e.exam ?? e.project).id} estimate={96} render={e => (e.exam
          ? <ExamCard exam={e.exam} questions={e.questions} busy={deleting} onDelete={() => void removeExam(e.exam, e.questions)} />
          : (p => (
          <div className="card !py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Link to={`/admin/projects/${p.id}`} className="font-medium hover:underline break-words min-w-0">{p.title}</Link>
                <span className={`px-1.5 py-0.5 rounded text-[11px] ${projectTypePill(p.project_type)}`}>{projectTypeLabel(p.project_type)}</span>
              </div>
              <div className="text-xs text-vs-mute line-clamp-1 break-words">{(p.description || 'No description').replace(/[#*`>]+/g, ' ')}</div>
              <div className="text-xs text-vs-mute">Added {new Date(p.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <select className="input text-xs !py-1.5 !w-32" value={categoryFor(p)} onChange={e => void updateCategory(p.id, e.target.value as Category)} aria-label={`Category of ${p.title}`}>
                {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <Link to={`/admin/assignments?assign=${p.id}`} className="btn">Assign</Link>
              <Link to={`/admin/projects/${p.id}`} className="btn-ghost">Edit</Link>
              <button className="btn-ghost text-bad" disabled={deleting} onClick={() => void remove(p.id)}>Delete</button>
            </div>
          </div>
          ))(e.project))} />
      )}
    </div>
  )
}

function ExamCard({ exam, questions, busy, onDelete }: { exam: Exam; questions: Row[]; busy: boolean; onDelete: () => void }) {
  const sets = [...setsOf(questions, exam.id)]
  return (
    <div className="card !py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Link to={`/admin/exams/${exam.id}`} className="font-medium hover:underline break-words min-w-0">{exam.title}</Link>
          <span className="px-1.5 py-0.5 rounded text-[11px] bg-ok/15 text-ok">Exam</span>
        </div>
        <div className="text-xs text-vs-mute">{sets.length} set{sets.length === 1 ? '' : 's'} · {questions.length} question{questions.length === 1 ? '' : 's'}</div>
        <div className="flex flex-wrap gap-1.5">
          {sets.map(([set, list]) => (
            <span key={set} className="rounded border border-vs-border px-2 py-0.5 text-xs text-vs-mute" title={list.map(q => `Q${q.question_no} ${q.title}`).join('\n')}>
              Set {set} <span className="opacity-70">{list.length}</span>
            </span>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <Link to={`/admin/assignments?assign=${exam.id}`} className="btn">Assign</Link>
        <Link to={`/admin/exams/${exam.id}`} className="btn-ghost">Edit</Link>
        <button className="btn-ghost text-bad" disabled={busy} onClick={onDelete}>Delete</button>
      </div>
    </div>
  )
}

/** The name once, and the empty sets and questions in one go. */
function NewExam({ onClose, onMade }: { onClose: () => void; onMade: (id: string) => void }) {
  const [title, setTitle] = useState('')
  const [sets, setSets] = useState('2')
  const [each, setEach] = useState('2')
  const [type, setType] = useState<ProjectType>('html')
  const [category, setCategory] = useState<Category>('Assignments')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ title?: string; sets?: string; each?: string }>({})

  async function make(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    const s = Number(sets), n = Number(each)
    const found: typeof error = {}
    if (!title.trim()) found.title = 'Give the exam a name.'
    if (!Number.isInteger(s) || s < 1 || s > 26) found.sets = 'From 1 to 26.'
    if (!Number.isInteger(n) || n < 1 || n > 20) found.each = 'From 1 to 20.'
    setError(found)
    if (Object.keys(found).length) return
    setBusy(true)
    const { data, error: failed } = await supabase.from('exams').insert({ title: title.trim() }).select('id').single()
    if (failed) { setBusy(false); return toast.error(failed.message) }
    const id = (data as { id: string }).id
    const { error: qErr } = await supabase.from('projects').insert(SET_LETTERS.slice(0, s).flatMap(set => Array.from({ length: n }, (_, i) => ({
      title: `Question ${i + 1}`, category, ...blankQuestion(type), exam_id: id, exam_set: set, question_no: i + 1,
    }))))
    setBusy(false)
    if (qErr) toast.error(`The exam was created without its questions: ${qErr.message}. Add them on this page.`)
    onMade(id)
  }

  return (
    <form onSubmit={e => void make(e)} noValidate className="card !border-vs-accent space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">New exam with sets</h2>
          <p className="text-sm text-vs-mute">Each student gets one set and answers all its questions in one go: one clock, one Submit.</p>
        </div>
        <button type="button" className="btn-ghost" onClick={onClose}>Close</button>
      </div>
      <Field label="Exam name" error={error.title}><input className="input" autoFocus maxLength={200} value={title} onChange={e => setTitle(e.target.value)} placeholder="JU End Sem" /></Field>
      <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
        <Field label="Sets" error={error.sets} hint="Set A, B, C… for different students"><input className="input" type="number" min={1} max={26} value={sets} onChange={e => setSets(e.target.value)} /></Field>
        <Field label="Questions in each set" error={error.each} hint="You can add more later"><input className="input" type="number" min={1} max={20} value={each} onChange={e => setEach(e.target.value)} /></Field>
        <Field label="Type of the questions" hint="Each one can be another type"><select className="input" value={type} onChange={e => setType(e.target.value as ProjectType)}>{TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Category"><select className="input" value={category} onChange={e => setCategory(e.target.value as Category)}>{CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}</select></Field>
      </div>
      <button className="btn" disabled={busy}>{busy ? 'Creating…' : 'Create exam'}</button>
    </form>
  )
}
