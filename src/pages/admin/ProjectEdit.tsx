import { ChangeEvent, useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { toast } from '../../lib/toast'
import { deleteWithUndo, notDeleted } from '../../lib/undo'
import { checkUpload } from '../../lib/uploads'
import { withRetry } from '../../lib/retry'
import { BACK } from '../../components/ScrollMemory'
import { LoadError } from '../../components/ListStates'
import { supabase } from '../../lib/supabase'
import CodeEditor from '../../components/CodeEditor'
import MarkdownEditor from '../../components/MarkdownEditor'
import TryQuestion from '../../components/exam/TryQuestion'
import QuizBuilder from '../../components/QuizBuilder'
import type { FileMap, Project, ProjectAsset, Quiz, QuizKey } from '../../lib/types'
import { projectTypeLabel, projectTypePill } from '../../lib/types'
import { setLabel } from '../../lib/exams'
import { cleanKey, emptyQuiz, normalizeQuiz, validateQuiz } from '../../lib/quiz'

function AssetTree({ assets, onRemove }: { assets: ProjectAsset[]; onRemove: (a: ProjectAsset) => void }) {
  // Group by top-level folder; files at root go under "/"
  const groups = useMemo(() => {
    const g = new Map<string, ProjectAsset[]>()
    for (const a of assets) {
      const idx = a.name.indexOf('/')
      const key = idx === -1 ? '/' : a.name.slice(0, idx)
      if (!g.has(key)) g.set(key, [])
      g.get(key)!.push(a)
    }
    // Folders first, then root
    return Array.from(g.entries()).sort((x, y) =>
      x[0] === '/' ? 1 : y[0] === '/' ? -1 : x[0].localeCompare(y[0])
    )
  }, [assets])

  return (
    <div className="space-y-4">
      {groups.map(([key, items]) => (
        <div key={key}>
          <div className="text-xs uppercase tracking-wide text-vs-mute mb-2">
            {key === '/' ? '(root)' : `📁 ${key}`} · <span className="normal-case">{items.length}</span>
          </div>
          <ul className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
            {items.map(a => (
              <li key={a.id} className="border border-vs-border rounded p-2 text-sm flex items-center gap-3">
                {a.content_type?.startsWith('image/') ? (
                  <img src={a.public_url} alt="" width={48} height={48} loading="lazy" decoding="async" className="w-12 h-12 shrink-0 object-cover rounded bg-vs-bg" />
                ) : (
                  <div className="w-12 h-12 grid place-items-center bg-vs-bg rounded text-xs text-vs-mute">
                    {(a.name.split('.').pop() || 'file').slice(0,4)}
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-xs" title={a.name}>{a.name}</div>
                  <div className="text-[11px] text-vs-mute">{a.size_bytes ? `${(a.size_bytes/1024).toFixed(1)} KB` : ''}</div>
                  <div className="flex gap-2 mt-0.5">
                    <a className="text-vs-accent hover:underline text-xs" href={a.public_url} target="_blank" rel="noreferrer">view</a>
                    <button
                      className="text-xs text-vs-mute hover:text-vs-text"
                      onClick={() => navigator.clipboard.writeText(a.name)}
                    >copy path</button>
                    <button className="text-xs text-bad hover:underline" onClick={() => onRemove(a)}>remove</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}

export default function ProjectEdit() {
  const { id } = useParams()
  const [project, setProject] = useState<Project | null>(null)
  const [examTitle, setExamTitle] = useState('') // of the exam this question belongs to
  const [files, setFiles] = useState<FileMap>({})
  const [active, setActive] = useState('index.html')
  const [assets, setAssets] = useState<ProjectAsset[]>([])
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [folder, setFolder] = useState('')  // optional target folder for next upload
  const [uploadingExpected, setUploadingExpected] = useState(false)
  const [quiz, setQuiz] = useState<Quiz>(emptyQuiz())
  const [quizKey, setQuizKey] = useState<QuizKey>({})
  const [submissionCount, setSubmissionCount] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)

  async function load() {
    if (!id) return
    setLoadError(null)
    try {
      // Every part must arrive before the editor opens: with a key that failed
      // to load, "Save" would replace the real answer key with an empty one.
      const [p, k, a, n] = await Promise.all([
        withRetry(() => supabase.from('projects').select('*').eq('id', id).maybeSingle()),
        withRetry(() => supabase.from('quiz_answer_keys').select('answers').eq('project_id', id).maybeSingle()),
        withRetry(() => supabase.from('project_assets').select('*').eq('project_id', id).order('name')),
        withRetry(async () => {
          const { count, error } = await supabase
            .from('submissions')
            .select('id, assignment:assignments!inner(project_id)', { count: 'exact', head: true })
            .eq('assignment.project_id', id)
          return { data: count, error }
        }),
      ])
      if (!p) { setLoadError('this project no longer exists.'); return }
      setProject(p as Project)
      const exam = (p as Project).exam_id
      if (exam) setExamTitle((await withRetry(() => supabase.from('exams').select('title').eq('id', exam).single()) as { title: string }).title)
      setFiles((p as Project).starter_files || {})
      if ((p as Project).project_type === 'quiz') {
        setQuiz(normalizeQuiz((p as Project).quiz))
        setQuizKey(((k as { answers?: QuizKey } | null)?.answers) || {})
        setSubmissionCount(n || 0)
      }
      setAssets(notDeleted((a as ProjectAsset[]) || []))
    } catch (e) { setLoadError((e as Error).message) }
  }
  // After an upload only the file list changed; reloading everything would
  // throw away unsaved edits.
  async function loadAssets() {
    try { setAssets(notDeleted((await withRetry(() => supabase.from('project_assets').select('*').eq('project_id', id!).order('name'))) as ProjectAsset[])) }
    catch (e) { toast.error(`Could not refresh the file list: ${(e as Error).message}`, { action: { label: 'Try again', run: () => void loadAssets() } }) }
  }
  useEffect(() => { load() }, [id])


  async function saveQuiz() {
    if (!project) return
    const issues = validateQuiz(quiz, quizKey)
    if (quiz.questions.length === 0) issues.unshift('Add at least one question')
    if (issues.length && !confirm(`Some questions need attention:\n\n• ${issues.join('\n• ')}\n\nSave anyway?`)) return
    setSaving(true)
    const key = cleanKey(quiz, quizKey)
    const { error } = await supabase
      .from('projects')
      .update({ title: project.title, description: project.description, quiz })
      .eq('id', project.id)
    if (error) { setSaving(false); return toast.error(error.message) }
    const { error: kErr } = await supabase
      .from('quiz_answer_keys')
      .upsert({ project_id: project.id, answers: key, updated_at: new Date().toISOString() }, { onConflict: 'project_id' })
    if (kErr) { setSaving(false); return toast.error(`Questions saved, but the answer key failed: ${kErr.message}`) }
    setQuizKey(key)
    if (submissionCount > 0 && confirm(
      `Saved. ${submissionCount} submission(s) already exist for this quiz.\n\n` +
      'Re-score them with the updated questions and key? Paragraph grades are kept; manual changes to choice questions are replaced.'
    )) {
      const { data, error: rErr } = await supabase.rpc('regrade_quiz_project', { p_project_id: project.id })
      setSaving(false)
      if (rErr) return toast.error(`Re-score failed: ${rErr.message}`)
      return toast.success(`Re-scored ${data ?? 0} submission(s).`)
    }
    setSaving(false)
    toast.success('Saved')
  }

  async function save() {
    if (!project) return
    if (project.project_type === 'quiz') return saveQuiz()
    setSaving(true)
    const { error } = await supabase
      .from('projects')
      .update({
        title: project.title,
        description: project.description,
        starter_files: files,
        expected_output_url: project.expected_output_url ?? null,
        expected_output_path: project.expected_output_path ?? null,
        reference_md: project.reference_md ?? null,
      })
      .eq('id', project.id)
    setSaving(false)
    if (error) return toast.error(error.message)
    toast.success('Saved')
  }

  async function uploadExpectedOutput(e: ChangeEvent<HTMLInputElement>) {
    if (!project || !e.target.files?.[0]) return
    const file = e.target.files[0]
    const checked = await checkUpload(file, true)
    if ('error' in checked) {
      e.target.value = ''
      return toast.error(`${file.name}: ${checked.error}`)
    }
    setUploadingExpected(true)
    // Fixed path per project so re-uploads replace the previous one.
    const ext = (file.name.split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png'
    const storagePath = `${project.id}/__expected_output.${ext}`
    const { error } = await supabase.storage.from('project-assets').upload(storagePath, file, {
      cacheControl: '3600',
      upsert: true,
      contentType: checked.type,
    })
    if (error) { setUploadingExpected(false); e.target.value = ''; return toast.error(error.message) }
    const { data: pub } = supabase.storage.from('project-assets').getPublicUrl(storagePath)
    // Cache-bust so the preview updates immediately after a replace.
    const url = `${pub.publicUrl}?v=${Date.now()}`
    const { error: upErr } = await supabase
      .from('projects')
      .update({ expected_output_url: url, expected_output_path: storagePath })
      .eq('id', project.id)
    setUploadingExpected(false)
    e.target.value = ''
    if (upErr) return toast.error(upErr.message)
    // The old picture (another extension) goes only once the new one is in place.
    if (project.expected_output_path && project.expected_output_path !== storagePath) {
      await supabase.storage.from('project-assets').remove([project.expected_output_path])
    }
    setProject({ ...project, expected_output_url: url, expected_output_path: storagePath })
  }

  async function removeExpectedOutput() {
    if (!project || !project.expected_output_url) return
    if (!confirm('Remove the expected output image?')) return
    if (project.expected_output_path) {
      await supabase.storage.from('project-assets').remove([project.expected_output_path])
    }
    const { error } = await supabase
      .from('projects')
      .update({ expected_output_url: null, expected_output_path: null })
      .eq('id', project.id)
    if (error) return toast.error(error.message)
    setProject({ ...project, expected_output_url: null, expected_output_path: null })
  }

  // Normalize "images/" , "/images", "images//sub" -> "images/sub"
  function cleanFolder(f: string) {
    return f.split('/').map(s => sanitizeSegment(s)).filter(Boolean).join('/')
  }
  // Make a path segment safe for Supabase Storage keys: no spaces, colons, etc.
  function sanitizeSegment(s: string) {
    return s.trim()
      .normalize('NFKD').replace(/[̀-ͯ]/g, '')      // strip diacritics
      .replace(/[^a-zA-Z0-9._-]+/g, '-')                      // non-safe -> dash
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
  }
  function sanitizePath(p: string) {
    return p.split('/').map(sanitizeSegment).filter(Boolean).join('/')
  }

  async function upload(e: ChangeEvent<HTMLInputElement>) {
    if (!id || !e.target.files?.length) return
    setUploading(true)
    const base = cleanFolder(folder)
    for (const file of Array.from(e.target.files)) {
      // Preserve subdirectory structure when the user picks a whole folder
      // (webkitRelativePath = "chosenDir/sub/img.png"), stripping the top-level
      // chosen dir so the student references "sub/img.png".
      const rel: string = file.webkitRelativePath || ''
      const relTailRaw = rel ? rel.split('/').slice(1).join('/') : file.name
      const relTail = sanitizePath(relTailRaw)
      const assetName = base ? `${base}/${relTail}` : relTail
      const storagePath = `${id}/${assetName}`
      const checked = await checkUpload(file)
      if ('error' in checked) { toast.error(`${assetName}: ${checked.error}`); continue }
      const { error } = await supabase.storage.from('project-assets').upload(storagePath, file, {
        cacheControl: '3600',
        upsert: true,
        contentType: checked.type,
      })
      if (error) { toast.error(`${assetName}: ${error.message}`); continue }
      const { data: pub } = supabase.storage.from('project-assets').getPublicUrl(storagePath)

      // Upsert (same name replaces old record)
      await supabase.from('project_assets').delete()
        .eq('project_id', id).eq('name', assetName)
      const { error: insErr } = await supabase.from('project_assets').insert({
        project_id: id,
        name: assetName,
        storage_path: storagePath,
        public_url: pub.publicUrl,
        content_type: checked.type,
        size_bytes: file.size,
      })
      if (insErr) toast.error(`${assetName} record: ${insErr.message}`)
    }
    setUploading(false)
    e.target.value = ''
    void loadAssets()
  }

  function removeAsset(a: ProjectAsset) {
    deleteWithUndo({
      id: a.id, text: `"${a.name}" removed`,
      hide: () => setAssets(list => list.filter(x => x.id !== a.id)),
      restore: () => setAssets(list => (list.some(x => x.id === a.id) ? list : [...list, a].sort((x, y) => x.name.localeCompare(y.name)))),
      run: async () => {
        // The record first: if this fails, the file students use is still there.
        const { error } = await supabase.from('project_assets').delete().eq('id', a.id)
        if (error) return error.message
        const { error: fileErr } = await supabase.storage.from('project-assets').remove([a.storage_path])
        if (fileErr) toast.error(`"${a.name}" was removed from the project, but its file is still stored: ${fileErr.message}`)
        return null
      },
    })
  }

  const [trying, setTrying] = useState(false)
  const [starterFolders, setStarterFolders] = useState<string[]>([])

  function cleanStarterPath(p: string) {
    return p.split('/').map(s => s.trim()).filter(Boolean).join('/')
  }
  function addStarterFile(preselectedDir = '') {
    const base = preselectedDir ? `${preselectedDir}/` : ''
    const raw = prompt(`Starter file (e.g. ${base}about.html, ${base}extra.css):`, base)?.trim()
    if (!raw) return
    const name = cleanStarterPath(raw)
    if (!name) return
    if (files[name] != null) return toast.error('Already exists')
    setFiles(f => ({ ...f, [name]: '' }))
    setActive(name)
  }
  function addStarterFolder() {
    const raw = prompt('New folder (e.g. components or styles/mobile):')?.trim()
    if (!raw) return
    const dir = cleanStarterPath(raw)
    if (!dir) return
    setStarterFolders(fs => fs.includes(dir) ? fs : [...fs, dir])
  }
  function removeFile(name: string) {
    if (!confirm(`Remove ${name} from starter files?`)) return
    setFiles(f => { const n = { ...f }; delete n[name]; return n })
    if (active === name) setActive(Object.keys(files).find(k => k !== name) || 'index.html')
  }
  function removeStarterFolder(dir: string) {
    const inside = Object.keys(files).filter(n => n.startsWith(dir + '/'))
    if (inside.length && !confirm(`Delete folder "${dir}" and its ${inside.length} file(s)?`)) return
    setFiles(f => { const n = { ...f }; inside.forEach(k => delete n[k]); return n })
    setStarterFolders(fs => fs.filter(x => x !== dir && !x.startsWith(dir + '/')))
  }

  const starterTree = useMemo(() => {
    const g = new Map<string, string[]>()
    for (const name of Object.keys(files)) {
      const i = name.lastIndexOf('/')
      const dir = i === -1 ? '' : name.slice(0, i)
      if (!g.has(dir)) g.set(dir, [])
      g.get(dir)!.push(name)
    }
    for (const f of starterFolders) if (!g.has(f)) g.set(f, [])
    return Array.from(g.entries()).sort((a, b) =>
      a[0] === '' ? -1 : b[0] === '' ? 1 : a[0].localeCompare(b[0])
    )
  }, [files, starterFolders])

  if (loadError) return <LoadError what="this project" message={loadError} onRetry={() => void load()} />
  if (!project) return <div className="text-vs-mute">Loading…</div>
  // Instead of the page, not over it: both editors would share one copy of each file.
  if (trying) return <TryQuestion project={{ ...project, starter_files: files }} assets={assets} onClose={() => setTrying(false)} />

  return (
    <div className="space-y-6">
      <div className="sticky top-0 z-20 -mx-2 px-2 py-2 bg-vs-bg flex flex-wrap items-center gap-3">
        {project.exam_id && examTitle ? (<>
          <Link to={`/admin/exams/${project.exam_id}`} state={BACK} className="text-vs-mute hover:text-vs-text text-sm">← {setLabel(examTitle, project.exam_set)}</Link>
          <h2 className="font-semibold">Q{project.question_no} · {project.title}</h2>
        </>) : (<>
          <Link to="/admin/projects" state={BACK} className="text-vs-mute hover:text-vs-text text-sm">← Projects</Link>
          <h2 className="font-semibold">{project.title}</h2>
        </>)}
        <span className={`text-[10px] px-1.5 py-0.5 rounded uppercase tracking-wide ${projectTypePill(project.project_type)}`}>
          {projectTypeLabel(project.project_type)}
        </span>
        {project.project_type !== 'quiz' && <button className="btn-ghost ml-auto" onClick={() => setTrying(true)}>Try as a student</button>}
        {/* A question of an exam is assigned with its whole set. */}
        <Link className={`btn-ghost ${project.project_type === 'quiz' ? 'ml-auto' : ''}`} to={`/admin/assignments?assign=${project.exam_id ?? project.id}`}>Assign {project.exam_id ? 'the exam' : 'to students'}</Link>
        <button className="btn" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>

      {project.project_type === 'quiz' ? (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="card space-y-3 h-fit">
            <div>
              <label className="label">Title</label>
              <input className="input" value={project.title} onChange={e => setProject({ ...project, title: e.target.value })} />
            </div>
            <div>
              <label className="label">Instructions (markdown, shown above the questions)</label>
              <MarkdownEditor
                value={project.description}
                onChange={v => setProject({ ...project, description: v })}
                placeholder={"Answer all questions. Multiple-choice questions score only when every correct option is picked."}
                minHeight={180}
                allowLinks={quiz.allowLinks}
              />
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={!!quiz.allowLinks}
                onChange={e => setQuiz({ ...quiz, allowLinks: e.target.checked })} />
              <span>
                Allow clickable links (opens in a new tab)
                <span className="block text-xs text-vs-mute">Off by default: links show as plain text so students can't leave the exam. Turn on for contest quizzes.</span>
              </span>
            </label>
            {submissionCount > 0 && (
              <div className="text-xs text-warn">
                {submissionCount} submission(s) exist. After saving you can re-score them.
              </div>
            )}
          </div>
          <div className="md:col-span-2 card">
            <h3 className="font-medium mb-3">Questions</h3>
            <QuizBuilder quiz={quiz} answerKey={quizKey} onChange={(q, k) => { setQuiz(q); setQuizKey(k) }} />
          </div>
        </div>
      ) : (<>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="card space-y-3">
          <div>
            <label className="label">Title</label>
            <input className="input" value={project.title} onChange={e => setProject({ ...project, title: e.target.value })} />
          </div>
          <div>
            <label className="label">Problem statement (markdown)</label>
            <MarkdownEditor
              value={project.description}
              onChange={v => setProject({ ...project, description: v })}
              placeholder={"# Project title\n\nDescribe what the student should build…"}
              minHeight={240}
            />
          </div>
        </div>

        <div className="md:col-span-2 card">
          <div className="flex items-center justify-between mb-2">
            <h3 className="font-medium">Starter files</h3>
            <div className="flex gap-3">
              <button className="text-sm text-vs-accent" onClick={() => addStarterFile()}>+ file</button>
              <button className="text-sm text-vs-accent" onClick={addStarterFolder}>+ folder</button>
            </div>
          </div>
          <div className="flex border border-vs-border rounded overflow-hidden" style={{ height: 360 }}>
            <ul className="w-56 border-r border-vs-border bg-vs-sidebar text-sm overflow-auto p-1 space-y-0.5">
              {starterTree.map(([dir, items]) => (
                <li key={dir || '__root__'}>
                  {dir !== '' && (
                    <div className="group flex items-center justify-between text-xs text-vs-mute mt-2 mb-0.5 px-2">
                      <span className="truncate">📁 {dir}</span>
                      <span className="opacity-0 group-hover:opacity-100 flex gap-2">
                        <button className="hover:text-vs-text" onClick={() => addStarterFile(dir)} title="New file">+</button>
                        <button className="hover:text-bad" onClick={() => removeStarterFolder(dir)} title="Delete folder">×</button>
                      </span>
                    </div>
                  )}
                  <ul className={dir === '' ? '' : 'pl-2'}>
                    {items.map(n => {
                      const label = dir === '' ? n : n.slice(dir.length + 1)
                      return (
                        <li key={n} className="flex items-center group">
                          <button
                            className={`flex-1 text-left px-3 py-1.5 truncate ${active === n ? 'bg-vs-panel text-vs-text' : 'text-vs-text/80 hover:bg-vs-panel'}`}
                            onClick={() => setActive(n)}
                            title={n}
                          >{label}</button>
                          <button onClick={() => removeFile(n)} className="opacity-0 group-hover:opacity-100 text-xs text-vs-mute hover:text-bad px-2">×</button>
                        </li>
                      )
                    })}
                  </ul>
                </li>
              ))}
            </ul>
            <div className="flex-1 min-w-0">
              <CodeEditor file={active} value={files[active] ?? ''} onChange={v => setFiles(f => ({ ...f, [active]: v }))} />
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="flex flex-wrap items-end gap-3 mb-4">
          <div className="flex-1 min-w-[200px]">
            <label className="label">Destination folder (optional)</label>
            <input
              className="input"
              placeholder="e.g. images or images/products"
              value={folder}
              onChange={e => setFolder(e.target.value)}
            />
            <div className="text-[11px] text-vs-mute mt-1">
              Leave blank to upload to the root. Students reference as{' '}
              <code className="text-vs-text">{folder ? `${folder}/filename.png` : 'filename.png'}</code>.
            </div>
          </div>
          <label className="btn-ghost cursor-pointer whitespace-nowrap">
            {uploading ? 'Uploading…' : '+ Upload files'}
            <input type="file" multiple hidden onChange={upload} disabled={uploading} />
          </label>
          <label className="btn-ghost cursor-pointer whitespace-nowrap">
            + Upload folder
            {/* webkitdirectory lets the browser pick an entire folder tree */}
            <input
              type="file"
              hidden
              onChange={upload}
              disabled={uploading}
              multiple
              {...({ webkitdirectory: 'true', directory: 'true' } as Record<string, string>)}
            />
          </label>
        </div>

        {assets.length === 0 ? (
          <div className="text-vs-mute text-sm">
            No assets yet. Upload images (PNG, JPG, SVG, WebP), fonts, JSON, PDFs — anything.
            Create a folder by typing its name above and uploading into it, or pick a whole folder from disk.
          </div>
        ) : (
          <AssetTree assets={assets} onRemove={removeAsset} />
        )}
      </div>

      <div className="card">
        <div className="flex items-center justify-between mb-2">
          <div>
            <h3 className="font-medium">Reference / documentation</h3>
            <div className="text-xs text-vs-mute mt-0.5">
              Students find it in the “Reference” tab next to the question. Stays inside the app so it works under Safe Exam Browser. Markdown supported.
            </div>
          </div>
        </div>
        <MarkdownEditor
          value={project.reference_md ?? ''}
          onChange={v => setProject({ ...project, reference_md: v })}
          placeholder={"# React quick reference\n\n## useState\n```jsx\nconst [count, setCount] = useState(0)\n```\n\n## Props\n…"}
          minHeight={240}
        />
      </div>

      <div className="card">
        <div className="flex items-center justify-between mb-3">
          <div>
            <h3 className="font-medium">Expected output</h3>
            <div className="text-xs text-vs-mute mt-0.5">
              An image or screenshot of the final result. Students see it in the “Expected output” tab next to the question.
            </div>
          </div>
          <div className="flex items-center gap-2">
            <label className="btn-ghost cursor-pointer whitespace-nowrap">
              {uploadingExpected ? 'Uploading…' : (project.expected_output_url ? 'Replace image' : '+ Upload image')}
              <input type="file" accept="image/*" hidden onChange={uploadExpectedOutput} disabled={uploadingExpected} />
            </label>
            {project.expected_output_url && (
              <button className="btn-ghost text-bad" onClick={removeExpectedOutput}>Remove</button>
            )}
          </div>
        </div>
        {project.expected_output_url ? (
          <a href={project.expected_output_url} target="_blank" rel="noreferrer" className="block">
            <img
              src={project.expected_output_url}
              alt="Expected output"
              loading="lazy"
              decoding="async"
              className="max-h-80 rounded border border-vs-border bg-vs-bg"
            />
          </a>
        ) : (
          <div className="text-vs-mute text-sm">No expected output image uploaded.</div>
        )}
      </div>
      </>)}
    </div>
  )
}
