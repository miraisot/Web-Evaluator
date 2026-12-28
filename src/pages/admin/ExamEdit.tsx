import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { toast } from '../../lib/toast'
import { supabase } from '../../lib/supabase'
import { fetchAll } from '../../lib/fetchAll'
import { withRetry } from '../../lib/retry'
import { confirmProjectRemoval } from '../../lib/removeWork'
import { blankQuestion } from '../../lib/newQuestion'
import { copyQuestion } from '../../lib/examCopy'
import { MAX_QUESTIONS, SET_LETTERS, setsOf, type Exam } from '../../lib/exams'
import { BACK } from '../../components/ScrollMemory'
import { askConfirm } from '../../components/ask'
import { LoadError, SkeletonList } from '../../components/ListStates'
import type { Assignment, Category, Project, ProjectType } from '../../lib/types'
import { categoryFor, projectTypeLabel, projectTypePill } from '../../lib/types'

// One exam: its sets and their numbered questions. A question is written on
// its own page (ProjectEdit); here it gets its place.

type Row = Pick<Project, 'id' | 'title' | 'description' | 'project_type' | 'category' | 'exam_id' | 'exam_set' | 'question_no' | 'created_at'>
type Given = Pick<Assignment, 'id' | 'project_id' | 'assignee_email' | 'starts_at' | 'ends_at' | 'seb_config_id' | 'require_admission' | 'attendance_during' | 'results_released'>

export default function ExamEdit() {
  const { id = '' } = useParams()
  const nav = useNavigate()
  const [exam, setExam] = useState<Exam | null>(null)
  const [title, setTitle] = useState('')
  const [projects, setProjects] = useState<Row[]>([])
  const [given, setGiven] = useState<Given[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState('')
  const [adding, setAdding] = useState('') // the set a question is being added to
  const [emptySets, setEmptySets] = useState<string[]>([]) // new sets without a question yet

  const load = useCallback(async () => {
    try {
      const [e, p] = await Promise.all([
        withRetry(() => supabase.from('exams').select('id, title, created_at').eq('id', id).maybeSingle()),
        withRetry(() => supabase.from('projects')
          .select('id, title, description, project_type, category, exam_id, exam_set, question_no, created_at').order('created_at', { ascending: false })),
      ])
      if (!e) { setLoadError('this exam no longer exists.'); return }
      const all = (p as Row[]) || []
      const ids = all.filter(x => x.exam_id === id).map(x => x.id)
      const list: Given[] = []
      for (let i = 0; i < ids.length; i += 100) {
        list.push(...await fetchAll<Given>((from, to) => supabase.from('assignments')
          .select('id, project_id, assignee_email, starts_at, ends_at, seb_config_id, require_admission, attendance_during, results_released')
          .in('project_id', ids.slice(i, i + 100)).eq('is_public', false).order('id').range(from, to)))
      }
      setExam(e as Exam); setTitle(t => t || (e as Exam).title); setProjects(all); setGiven(list); setLoadError(null)
    } catch (e) { setLoadError((e as Error).message) }
  }, [id])
  useEffect(() => { void load() }, [load])

  const sets = useMemo(() => {
    const m = setsOf(projects, id)
    for (const s of emptySets) if (!m.has(s)) m.set(s, [])
    return [...m].sort(([a], [b]) => a.localeCompare(b))
  }, [projects, id, emptySets])
  const questions = projects.filter(p => p.exam_id === id)
  const single = projects.filter(p => !p.exam_id)
  const freeLetter = SET_LETTERS.find(l => !sets.some(([s]) => s === l))

  /** Runs one change and shows what is really stored afterwards. */
  async function change(what: string, run: () => Promise<{ message: string } | null | undefined>) {
    if (busy) return
    setBusy(what)
    const error = await run().catch(e => e as Error)
    if (error) toast.error(error.message)
    await load()
    setBusy('')
  }

  async function rename() {
    const next = title.trim()
    if (!exam || !next || next === exam.title) { setTitle(exam?.title ?? ''); return }
    await change('title', async () => {
      const { error } = await supabase.from('exams').update({ title: next }).eq('id', id)
      if (!error) toast.success('Name saved')
      return error
    })
  }

  /** Numbers them 1, 2, 3… in this order. */
  async function number(list: Row[]) {
    for (const [i, q] of list.entries()) {
      if (q.question_no === i + 1) continue
      const { error } = await supabase.from('projects').update({ question_no: i + 1 }).eq('id', q.id)
      if (error) return error
    }
    return null
  }

  function move(list: Row[], at: number, by: 1 | -1) {
    const next = [...list]
    ;[next[at], next[at + by]] = [next[at + by], next[at]]
    void change('move', () => number(next))
  }

  async function add(set: string, list: Row[], what: { title: string; type: ProjectType } | { existing: string }) {
    const place = { exam_id: id, exam_set: set, question_no: (list[list.length - 1]?.question_no ?? 0) + 1 }
    if (place.question_no > MAX_QUESTIONS) return toast.error(`A set can have up to ${MAX_QUESTIONS} questions.`)
    let made = ''
    await change('add', async () => {
      if ('existing' in what) return (await supabase.from('projects').update(place).eq('id', what.existing)).error
      const category: Category = questions[0] ? categoryFor(questions[0]) : 'Assignments'
      const { data, error } = await supabase.from('projects').insert({ title: what.title, category, ...blankQuestion(what.type), ...place }).select('id').single()
      if (data) made = (data as { id: string }).id
      return error
    })
    setAdding('')
    if (made) toast.success(`Q${place.question_no} added to Set ${set}.`, { ms: 12_000, action: { label: 'Write it now', run: () => nav(`/admin/projects/${made}`) } })
  }

  const copySet = (from: string, list: Row[]) => freeLetter && change(`copy ${from}`, async () => {
    // One after the other: if one fails, the ones before it are complete.
    for (const [i, q] of list.entries()) await copyQuestion(q.id, { exam_id: id, exam_set: freeLetter, question_no: i + 1 })
    toast.success(`Set ${from} copied to Set ${freeLetter}. Change its questions now.`)
    return null
  })

  async function takeOut(q: Row, list: Row[]) {
    const ok = await askConfirm({
      title: `Take "${q.title}" out of the exam?`, ok: 'Take out',
      text: 'It becomes a project of its own. Its text, files, assignments and the students\' work stay as they are.',
    })
    if (ok) await change('out', async () => (await supabase.from('projects').update({ exam_id: null, exam_set: null, question_no: null }).eq('id', q.id)).error ?? number(list.filter(x => x !== q)))
  }

  async function remove(gone: Row[], what: string, rest: Row[]) {
    await change('delete', async () => {
      if (!(await confirmProjectRemoval(gone.map(q => q.id), what))) { toast.info('Nothing was deleted.'); return null }
      const { error } = await supabase.from('projects').delete().in('id', gone.map(q => q.id))
      if (!error) toast.success('Deleted')
      return error ?? number(rest)
    })
  }

  /** Students of this set, and what a later question still lacks. */
  function studentsOf(list: Row[]) {
    const ids = new Set(list.map(q => q.id))
    const byStudent = new Map<string, Given[]>()
    for (const g of given) if (ids.has(g.project_id)) { const k = g.assignee_email!.toLowerCase(); byStudent.set(k, [...(byStudent.get(k) ?? []), g]) }
    const missing = [...byStudent.values()].flatMap(own => list.filter(q => !own.some(g => g.project_id === q.id)).map(q => ({ like: own[0], question: q })))
    return { count: byStudent.size, missing, lacking: new Set(missing.map(m => m.like.assignee_email!.toLowerCase())).size }
  }
  const giveMissing = (missing: ReturnType<typeof studentsOf>['missing']) => change('give', async () => {
    // Same times and rules as the questions they have, so it stays one exam.
    const { error } = await supabase.from('assignments').insert(missing.map(({ like, question }) => ({
      project_id: question.id, assignee_email: like.assignee_email, is_public: false, starts_at: like.starts_at, ends_at: like.ends_at,
      seb_config_id: like.seb_config_id, require_admission: like.require_admission, attendance_during: like.attendance_during,
    })))
    if (!error) toast.success('Every student has all questions of their set now.')
    return error
  })

  if (loadError && !exam) return <LoadError what="this exam" message={loadError} onRetry={() => void load()} />
  if (!exam) return <SkeletonList rows={4} />

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <Link to="/admin/projects" state={BACK} className="text-vs-mute hover:text-vs-text text-sm">← Projects</Link>
        <Link className="btn ml-auto" to={`/admin/assignments?assign=${id}`}>Assign to students</Link>
      </div>
      <div>
        <input className="input !text-xl !font-semibold !py-2" aria-label="Exam name" maxLength={200} value={title}
          onChange={e => setTitle(e.target.value)} onBlur={() => void rename()} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }} />
        <p className="text-sm text-vs-mute mt-2">
          {sets.length} set{sets.length === 1 ? '' : 's'} · {questions.length} question{questions.length === 1 ? '' : 's'}.
          {' '}Each student gets one set. They see "{exam.title} · Set {sets[0]?.[0] ?? 'A'}" once, with its questions as tabs.
        </p>
      </div>
      {loadError && <LoadError what="this exam" message={loadError} onRetry={() => void load()} />}

      {sets.map(([set, list]) => {
        const { count, missing, lacking } = studentsOf(list)
        return (
          <section key={set} className="card space-y-3" aria-label={`Set ${set}`}>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold">Set {set}</h2>
              <span className="text-xs text-vs-mute mr-auto">{count ? `${count} student${count === 1 ? ' has' : 's have'} it` : 'Not assigned yet'}</span>
              {list.length > 0 && freeLetter && (
                <button className="btn-ghost text-xs" disabled={!!busy} onClick={() => void copySet(set, list)}>{busy === `copy ${set}` ? 'Copying…' : `Copy to Set ${freeLetter}`}</button>
              )}
              {list.length > 0
                ? <button className="btn-ghost text-xs text-bad" disabled={!!busy} onClick={() => void remove(list, `Set ${set} with its ${list.length} question(s), their files`, [])}>Delete set</button>
                : <button className="btn-ghost text-xs" onClick={() => setEmptySets(s => s.filter(x => x !== set))}>Remove</button>}
            </div>
            {missing.length > 0 && (
              <div className="flex flex-wrap items-center gap-3 rounded border border-warn/40 bg-warn/5 px-3 py-2 text-sm">
                <span className="flex-1 min-w-[14rem]">{lacking} student{lacking === 1 ? ' has' : 's have'} this set without its newest question{new Set(missing.map(m => m.question.id)).size === 1 ? '' : 's'}.</span>
                <button className="btn-ghost text-xs" disabled={!!busy} onClick={() => void giveMissing(missing)}>Give it to them</button>
              </div>
            )}
            {list.length > 0 && (
              <ol className="space-y-2">
                {list.map((q, i) => (
                  <li key={q.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded border border-vs-border bg-vs-bg px-3 py-2">
                    <span className="font-mono text-sm text-vs-mute w-8">Q{q.question_no}</span>
                    <Link to={`/admin/projects/${q.id}`} className="text-sm font-medium hover:underline break-words min-w-0">{q.title}</Link>
                    <span className={`px-1.5 py-0.5 rounded text-[11px] ${projectTypePill(q.project_type)}`}>{projectTypeLabel(q.project_type)}</span>
                    {!q.description?.trim() && <span className="text-xs text-warn">No text yet</span>}
                    <span className="ml-auto flex flex-wrap items-center gap-1.5">
                      <button className="btn-ghost text-xs !px-2" disabled={!!busy || i === 0} aria-label={`Move Q${q.question_no} up`} onClick={() => move(list, i, -1)}>↑</button>
                      <button className="btn-ghost text-xs !px-2" disabled={!!busy || i === list.length - 1} aria-label={`Move Q${q.question_no} down`} onClick={() => move(list, i, 1)}>↓</button>
                      <Link className="btn-ghost text-xs" to={`/admin/projects/${q.id}`}>Edit</Link>
                      <button className="btn-ghost text-xs" disabled={!!busy} onClick={() => void takeOut(q, list)}>Take out</button>
                      <button className="btn-ghost text-xs text-bad" disabled={!!busy} onClick={() => void remove([q], `the question "${q.title}", its files`, list.filter(x => x !== q))}>Delete</button>
                    </span>
                  </li>
                ))}
              </ol>
            )}
            {adding === set
              ? <AddQuestion single={single} busy={!!busy} onCancel={() => setAdding('')} onAdd={what => void add(set, list, what)} />
              : <button className="text-sm text-vs-accent hover:underline" onClick={() => setAdding(set)}>+ Add question</button>}
          </section>
        )
      })}
      {freeLetter && (
        <button className="btn-ghost w-full" onClick={() => { setEmptySets(s => [...s, freeLetter]); setAdding(freeLetter) }}>+ Add Set {freeLetter}</button>
      )}
    </div>
  )
}

/** A new question, or a project that exists already (its assignments and the students' work stay). */
function AddQuestion({ single, busy, onAdd, onCancel }: {
  single: Row[]; busy: boolean; onCancel: () => void
  onAdd: (what: { title: string; type: ProjectType } | { existing: string }) => void
}) {
  const [title, setTitle] = useState('')
  const [type, setType] = useState<ProjectType>('html')
  const [existing, setExisting] = useState('')
  function submit(e: FormEvent) {
    e.preventDefault()
    if (existing) onAdd({ existing })
    else if (title.trim()) onAdd({ title: title.trim(), type })
  }
  return (
    <form onSubmit={submit} className="rounded border border-vs-border p-3 flex flex-wrap items-center gap-2">
      <input className="input !w-auto flex-1 min-w-[12rem]" autoFocus aria-label="Name of the question" placeholder="Name, e.g. Book Shelf" maxLength={300}
        disabled={!!existing} value={title} onChange={e => setTitle(e.target.value)} />
      <select className="input !w-auto" aria-label="Type" disabled={!!existing} value={type} onChange={e => setType(e.target.value as ProjectType)}>
        <option value="html">HTML</option><option value="react">React</option><option value="quiz">Quiz</option>
      </select>
      <span className="text-xs text-vs-mute">or</span>
      <select className="input !w-auto max-w-full sm:max-w-[16rem]" aria-label="Use a project you have already" value={existing} onChange={e => setExisting(e.target.value)}>
        <option value="">Use a project you have already</option>
        {single.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
      </select>
      <button className="btn" disabled={busy || !(existing || title.trim())}>Add</button>
      <button type="button" className="btn-ghost" onClick={onCancel}>Cancel</button>
    </form>
  )
}
