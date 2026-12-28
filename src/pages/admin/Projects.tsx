import { FormEvent, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { usePageState } from '../../lib/pageState'
import { toast } from '../../lib/toast'
import { supabase } from '../../lib/supabase'
import { withRetry } from '../../lib/retry'
import { EmptyState, LoadError, SkeletonList } from '../../components/ListStates'
import { deleteWithUndo, notDeleted } from '../../lib/undo'
import { confirmRemoval, countWork } from '../../lib/removeWork'
import { fetchAll } from '../../lib/fetchAll'
import { useDebounced } from '../../lib/useDebounced'
import VirtualList from '../../components/VirtualList'
import MarkdownEditor from '../../components/MarkdownEditor'
import type { Project, ProjectType, Category } from '../../lib/types'
import { CATEGORIES, categoryFor, projectTypeLabel, projectTypePill } from '../../lib/types'
import { WEB301_TEMPLATES, WEB301_PRACTICE } from '../../exam-templates/web301'
import { JU_TEMPLATES } from '../../exam-templates/ju'

const REACT_STARTER = {
  'App.jsx':
    `export default function App() {\n  return (\n    <div style={{ padding: 24, fontFamily: 'system-ui' }}>\n      <h1>Hello React</h1>\n      <p>Edit App.jsx to get started.</p>\n    </div>\n  )\n}\n`,
  'styles.css': `body { margin: 0; }\n`,
}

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
type Row = Pick<Project, 'id' | 'title' | 'description' | 'project_type' | 'category' | 'created_at'>

export default function Projects() {
  const nav = useNavigate()
  const [rows, setRows] = usePageState<Row[]>('projects.rows', [])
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
      const data = await withRetry(() => supabase.from('projects')
        .select('id, title, description, project_type, category, created_at').order('created_at', { ascending: false }))
      setRows(notDeleted((data as Row[]) || []))
      setLoadError(null)
    } catch (e) { setLoadError((e as Error).message) } // the rows on screen stay
    finally { setLoading(false) }
  }
  useEffect(() => { load() }, [])

  async function create(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    const payload: Record<string, unknown> = {
      title,
      description: desc,
      project_type: type,
      category,
    }
    if (templateId) {
      const tpl = [...WEB301_TEMPLATES, ...WEB301_PRACTICE, ...JU_TEMPLATES].find(t => t.id === templateId)
      if (tpl) payload.starter_files = tpl.starter_files
    } else if (type === 'react') {
      // Only seed the basic React starter when no exam template is picked.
      payload.starter_files = REACT_STARTER
    } else if (type === 'quiz') {
      // No code files: questions are added on the Edit page.
      payload.starter_files = {}
      payload.quiz = { questions: [] }
    }
    // HTML starters come from the DB default.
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

  async function remove(id: string) {
    const row = rows.find(r => r.id === id)
    if (!row) return
    setDeleting(true)
    let work: Awaited<ReturnType<typeof countWork>>, assigned: number
    try {
      const list = await fetchAll<{ id: string }>((from, to) => supabase.from('assignments').select('id').eq('project_id', id).order('id').range(from, to))
      assigned = list.length
      work = await countWork(list.map(x => x.id))
    } catch (e) { toast.error(`Nothing was deleted: could not check whether it is in use (${(e as Error).message}). Try again.`); return }
    finally { setDeleting(false) }
    if (!confirmRemoval(`the project "${row.title}", its files${assigned ? ` and its ${assigned} assignment(s)` : ''}`, work)) { toast.info('Nothing was deleted.'); return }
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
  const shown = useMemo(() => rows.filter(p => (typeFilter === 'all' || (p.project_type ?? 'html') === typeFilter)
    && (categoryFilter === 'all' || categoryFor(p) === categoryFilter)
    && (!search || `${p.title} ${p.description ?? ''}`.toLowerCase().includes(search))), [rows, typeFilter, categoryFilter, search])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold">Projects</h2>
        {!creating && <button className="btn ml-auto" onClick={() => setCreating(true)}>+ New project</button>}
      </div>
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
        <span className="text-sm text-vs-mute sm:ml-auto">{shown.length} project{shown.length === 1 ? '' : 's'}, newest first</span>
      </div>

      {loadError && <LoadError what="projects" message={loadError} onRetry={() => { setLoading(rows.length === 0); void load() }} />}
      {loading ? <SkeletonList rows={5} /> : shown.length === 0 && !loadError && (rows.length > 0 ? (
        <EmptyState title="No projects match">
          <button className="btn-ghost" onClick={() => { setQuery(''); setTypeFilter('all'); setCategoryFilter('all') }}>Show all projects</button>
        </EmptyState>
      ) : (
        <EmptyState title="No projects yet">
          <p>Press <b>New project</b> to create one, or start from a ready exam paper.</p>
        </EmptyState>
      ))}
      {shown.length > 0 && (
        <VirtualList items={shown} keyOf={p => p.id} estimate={96} render={p => (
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
        )} />
      )}
    </div>
  )
}
