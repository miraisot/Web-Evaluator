import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { Monaco } from '@monaco-editor/react'
import { toast } from '../../lib/toast'
import { setProjectFiles } from '../../lib/monacoSetup'
import { extOf, showsNothing, tabLabel, tabOrder, type CodeRun } from '../../lib/codeQuestion'
import type { FileMap, Project, ProjectAsset } from '../../lib/types'
import { askConfirm, askText } from '../ask'
import CodeEditor from '../CodeEditor'
import Dialog from '../Dialog'
import ErrorBoundary from '../ErrorBoundary'
import FileTree from '../FileTree'
import Markdown from '../Markdown'
import Preview, { type ConsoleState } from '../Preview'
import ProblemsPanel from '../ProblemsPanel'
import Splitter from './Splitter'
// Bundled reference docs served from inside the app so they work under
// Safe Exam Browser without widening the URL allow-list.
import reactReferenceMd from '../../docs/react-reference.md?raw'
// Sandpack is large; only React projects need it, so load it on demand.
const ReactPreview = lazy(() => import('../ReactPreview'))

type EditorInstance = Parameters<NonNullable<Parameters<typeof CodeEditor>[0]['onMount']>>[0]
type Panel = 'question' | 'code' | 'output'

const PROTECTED_FILES_HTML = ['index.html', 'styles.css', 'script.js']
const PROTECTED_FILES_REACT = ['App.jsx']
// First of these that exists in the project. Template projects keep App
// under src/, and opening a missing root App.jsx would create a duplicate
// the moment the student starts typing.
const ACTIVE_CANDIDATES_REACT = ['src/App.jsx', 'src/App.tsx', 'App.jsx', 'App.tsx', 'src/main.jsx']

const LAYOUT_KEY = 'web-eval:layout-2'
const DOTS: Record<string, string> = { html: 'bg-warn', css: 'bg-info', js: 'bg-ok', jsx: 'bg-quiz', tsx: 'bg-quiz' }

function useNarrow() {
  const query = '(max-width: 767px)'
  const [narrow, setNarrow] = useState(() => matchMedia(query).matches)
  useEffect(() => {
    const m = matchMedia(query)
    const on = () => setNarrow(m.matches)
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])
  return narrow
}

const tabStyle = (on: boolean) => `h-full px-3 flex items-center gap-2 whitespace-nowrap border-b-2 text-[13px] transition-colors ${on ? 'border-vs-accent text-vs-text font-medium' : 'border-transparent text-vs-mute hover:text-vs-text'}`
const toolStyle = 'h-7 px-2 rounded-md text-xs text-vs-mute hover:text-vs-text hover:bg-vs-panel disabled:opacity-40 whitespace-nowrap'

/**
 * A coding question as on LeetCode: the question on one side, the code with a
 * tab per file on the other, and the output below it. The page only runs when
 * Run is pressed. Used by the exam, and by teachers trying out a question.
 */
export default function CodeWorkspace({
  project, assets, files, setFiles, folders, setFolders, run, onRun, locked = false, isExam = false, suggestions = false,
  popupsInside = false, onPopup, activeRef, onEditor, onCopyPath, roomForCamera = false,
}: {
  project: Project
  assets: ProjectAsset[]
  files: FileMap
  setFiles: Dispatch<SetStateAction<FileMap>>
  folders: string[]
  setFolders: Dispatch<SetStateAction<string[]>>
  run: CodeRun | null
  onRun: () => void
  /** Nothing can be typed. */
  locked?: boolean
  isExam?: boolean
  suggestions?: boolean
  popupsInside?: boolean
  onPopup?: () => void
  activeRef?: MutableRefObject<string>
  onEditor?: (editor: EditorInstance) => void
  onCopyPath?: (path: string) => void
  /** The camera picture covers the lower left corner. */
  roomForCamera?: boolean
}) {
  const isReact = project.project_type === 'react'
  const fileNames = useMemo(() => Object.keys(files), [files])
  const [openTabs, setOpenTabs] = useState<string[]>(() => {
    if (!isReact) return tabOrder(fileNames).slice(0, 8)
    const first = ACTIVE_CANDIDATES_REACT.find(n => n in files) ?? [...fileNames].sort()[0]
    return first ? [first] : []
  })
  const [active, setActive] = useState(() => openTabs[0] ?? '')
  if (activeRef) activeRef.current = active
  const filesRef = useRef(files)
  filesRef.current = files

  // Panels: sizes in %, remembered on this computer.
  const saved = useMemo(() => { try { return JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') } catch { return {} } }, [])
  const [leftPct, setLeftPct] = useState<number>(saved.left ?? 38)
  const [outPct, setOutPct] = useState<number>(saved.out ?? 42)
  const [treeOpen, setTreeOpen] = useState(isReact)
  useEffect(() => {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ left: leftPct, out: outPct })) } catch { /* storage off */ }
  }, [leftPct, outPct])
  const narrow = useNarrow()
  const [panel, setPanel] = useState<Panel>('question') // the one a narrow screen shows
  const [large, setLarge] = useState<Panel | null>(null) // the one that fills the screen
  const only = narrow ? panel : large
  const show = (p: Panel) => !only || only === p
  const boxRef = useRef<HTMLDivElement>(null)
  const rightRef = useRef<HTMLDivElement>(null)

  // Question side
  const [info, setInfo] = useState<'question' | 'expected' | 'reference' | 'assets'>('question')
  const ownReference = project.reference_md?.trim() || ''
  const reference = isReact ? [ownReference, reactReferenceMd].filter(Boolean).join('\n\n---\n\n') : ownReference
  const [expectedOpen, setExpectedOpen] = useState(false)
  const [expectedZoom, setExpectedZoom] = useState(1)   // 1 = natural size, capped to the window
  const [expectedNatW, setExpectedNatW] = useState(0)
  const zoomExpected = (dir: 1 | -1 | 0) =>
    setExpectedZoom(z => dir === 0 ? 1 : Math.min(4, Math.max(0.25, Math.round((z + dir * 0.25) * 100) / 100)))
  useEffect(() => {
    if (!expectedOpen) return
    setExpectedZoom(1)
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const dir = ({ '+': 1, '=': 1, '-': -1, _: -1, 0: 0 } as const)[e.key as '+']
      if (dir !== undefined) { e.preventDefault(); zoomExpected(dir) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expectedOpen])

  // Output
  const [outTab, setOutTab] = useState<'page' | 'console'>('page')
  const [logs, setLogs] = useState<ConsoleState>({ total: 0, errors: 0 })
  const openConsole = useRef(false) // this run has no page to look at
  useEffect(() => {
    if (!run) return
    openConsole.current = !isReact && showsNothing(run.files['index.html'] ?? '')
    setPanel('output')
    setLarge(l => (l === 'output' ? l : null))
  }, [run, isReact])
  const onConsole = useCallback((s: ConsoleState) => {
    setLogs(s)
    if (s.total && openConsole.current) { openConsole.current = false; setOutTab('console') }
  }, [])
  const outdated = run !== null && run.files !== files

  // Approved packages = the starter package.json faculty wrote. Projects
  // without one keep today's behaviour (no filtering).
  const approvedFrom = project.starter_files?.['package.json'] != null ? project.starter_files : undefined
  // Import-path completion suggests these files.
  useEffect(() => { setProjectFiles(fileNames) }, [fileNames])

  // Editor
  const tabBarRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<EditorInstance | null>(null)
  const monacoRef = useRef<Monaco | null>(null)
  // Bumped by "Reload editor": remounts only the code editor, never the page.
  const [editorKey, setEditorKey] = useState(0)
  const isProtected = (name: string) => (isReact ? PROTECTED_FILES_REACT : PROTECTED_FILES_HTML).includes(name)
  const starter = project.starter_files?.[active]
  async function resetFile() {
    const name = active, before = files[name]
    if (!(await askConfirm({ title: `Start ${tabLabel(name, fileNames)} over?`, text: 'Your code in this file is replaced with what the question started with.', ok: 'Start over', danger: true }))) return
    updateFile(name, starter ?? '')
    toast.info(`${name} is back to the start`, { action: { label: 'Undo', run: () => updateFile(name, before) } })
  }

  // Drops Monaco's cached copy of a path (renamed or deleted file) so a later
  // file at the same path can never open with the old text. The copy the
  // editor is showing right now is left alone; CodeEditor re-syncs it.
  function dropCachedModel(name: string) {
    const monaco = monacoRef.current
    if (!monaco) return
    const model = monaco.editor.getModel(monaco.Uri.parse(name))
    if (model && model !== editorRef.current?.getModel()) model.dispose()
  }

  // "Reload editor": throw away the editor and every cached Monaco copy and
  // mount a fresh one from `files` — the same state autosave sends to the
  // server — so nothing typed is lost and the page is not reloaded.
  function reloadEditor() {
    const monaco = monacoRef.current
    // The model on screen is disposed by the editor itself when it unmounts.
    const shown = editorRef.current?.getModel()
    editorRef.current = null
    if (monaco) for (const m of monaco.editor.getModels()) if (m !== shown) m.dispose()
    setEditorKey(k => k + 1)
  }

  function formatCode() {
    const ed = editorRef.current
    if (!ed) return
    const action = ed.getAction('editor.action.formatDocument')
    if (!action) return toast.error('This file type has no formatter.')
    void action.run()
  }

  function goToProblem(file: string, line: number, column: number) {
    openFile(file)
    // Let the editor switch to the file first.
    window.setTimeout(() => {
      const ed = editorRef.current
      if (!ed) return
      ed.setPosition({ lineNumber: line, column })
      ed.revealLineInCenter(line)
      ed.focus()
    }, 60)
  }

  // Keep the active tab in view when it's opened from the sidebar. Sets
  // scrollLeft directly: scrollIntoView could also scroll the page itself.
  useEffect(() => {
    const bar = tabBarRef.current
    const el = bar?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(active)}"]`)
    if (!bar || !el) return
    if (el.offsetLeft < bar.scrollLeft) bar.scrollLeft = el.offsetLeft
    else if (el.offsetLeft + el.offsetWidth > bar.scrollLeft + bar.clientWidth) {
      bar.scrollLeft = el.offsetLeft + el.offsetWidth - bar.clientWidth
    }
  }, [active, openTabs])

  // Normalises a typed path: trims segments, drops empty and "." ones, and
  // resolves ".." like a shell, never above the project root.
  function cleanPath(p: string) {
    const out: string[] = []
    for (const seg of p.split('/').map(s => s.trim())) {
      if (!seg || seg === '.') continue
      if (seg === '..') out.pop()
      else out.push(seg)
    }
    return out.join('/')
  }
  const isFolderPath = (p: string) => folders.includes(p) || fileNames.some(n => n.startsWith(p + '/'))
  // True when some parent segment of `p` is an existing file (e.g. "App.jsx/x").
  const isInsideFile = (p: string) => {
    const segs = p.split('/')
    return segs.slice(0, -1).some((_, i) => files[segs.slice(0, i + 1).join('/')] != null)
  }

  function updateFile(name: string, v: string) {
    setFiles(f => ({ ...f, [name]: v }))
  }
  function openFile(name: string) {
    setOpenTabs(t => (t.includes(name) ? t : [...t, name]))
    setActive(name)
  }
  // Closes editor tabs; the files themselves stay. If the active tab goes,
  // its right-hand neighbour takes over, else the left one, else none.
  function closeTabs(names: string[]) {
    const next = openTabs.filter(t => !names.includes(t))
    if (names.includes(active)) {
      const i = openTabs.indexOf(active)
      const after = openTabs.slice(i + 1).find(t => next.includes(t))
      const before = openTabs.slice(0, Math.max(i, 0)).reverse().find(t => next.includes(t))
      setActive(after ?? before ?? '')
    }
    setOpenTabs(next)
  }
  // What is wrong with a new path, or null.
  function pathProblem(typed: string, kind: 'file' | 'folder', self?: string) {
    const clean = cleanPath(typed)
    if (!clean) return 'Type a name first.'
    if (clean === self) return null
    if (files[clean] != null) return 'A file with that name already exists.'
    if (isFolderPath(clean)) return 'A folder with that name already exists.'
    if (isInsideFile(clean)) return `That path goes inside a file. ${kind === 'file' ? 'Files' : 'Folders'} can only go in folders.`
    return null
  }

  async function addFile(preselectedDir = '') {
    const base = preselectedDir ? `${preselectedDir}/` : ''
    const name = await askText({ title: 'New file', hint: `For example ${base}about.html or ${base}extra.css`, initial: base, ok: 'Add file', check: t => pathProblem(t, 'file') })
    if (!name) return
    const clean = cleanPath(name)
    setFiles(f => (clean in f ? f : { ...f, [clean]: '' }))
    openFile(clean)
  }
  // `parentDir` is where the folder goes; the typed name may nest further
  // (e.g. "ui/buttons"), and any missing folders on the way are created.
  async function addFolder(parentDir = '') {
    const full = (t: string) => (parentDir ? `${parentDir}/${t}` : t)
    const raw = await askText({ title: parentDir ? `New folder in ${parentDir}` : 'New folder', hint: 'For example components, or components/ui', ok: 'Add folder', check: t => pathProblem(full(t), 'folder') })
    if (raw) setFolders(fs => [...fs, cleanPath(full(raw))])
  }
  async function removeFile(name: string) {
    if (isProtected(name)) return toast.error('This file is part of the question and cannot be deleted.')
    if (!(await askConfirm({ title: `Delete ${name}?`, ok: 'Delete', danger: true }))) return
    const content = filesRef.current[name]
    setFiles(f => { const rest = { ...f }; delete rest[name]; return rest })
    // Keep the folder even when its last file goes, as editors do.
    const dir = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : ''
    if (dir) setFolders(fs => (fs.includes(dir) ? fs : [...fs, dir]))
    closeTabs([name])
    dropCachedModel(name)
    toast.info(`Deleted ${name}`, { action: { label: 'Undo', run: () => {
      // A new file made under this name meanwhile is kept.
      setFiles(f => (name in f ? f : { ...f, [name]: content }))
      setOpenTabs(t => (t.includes(name) ? t : [...t, name]))
      setActive(name)
    } } })
  }
  // Rename or move a file (the new name may include folders). The content
  // moves inside one state update read from the latest state, so an edit made
  // just before renaming can't be lost.
  async function renameFile(name: string) {
    if (isProtected(name)) return toast.error('This file is required and cannot be renamed.')
    const typed = await askText({ title: `Rename ${name}`, hint: 'You can include folders, for example components/Button.jsx', initial: name, ok: 'Rename', check: t => pathProblem(t, 'file', name) })
    if (!typed) return
    const clean = cleanPath(typed)
    if (!clean || clean === name) return
    setFiles(f => {
      if (!(name in f) || clean in f) return f
      const next: FileMap = {}
      // Keep the original order so the tree and tabs don't jump around.
      for (const [k, v] of Object.entries(f)) next[k === name ? clean : k] = v
      return next
    })
    // Keep the old folder even if it is now empty, as editors do.
    const dir = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : ''
    if (dir) setFolders(fs => (fs.includes(dir) ? fs : [...fs, dir]))
    setOpenTabs(t => t.map(x => (x === name ? clean : x)))
    setActive(a => (a === name ? clean : a))
    dropCachedModel(name)
  }
  async function removeFolder(dir: string) {
    const inside = fileNames.filter(n => n.startsWith(dir + '/'))
    if (!(await askConfirm({
      title: `Delete folder ${dir}?`, ok: 'Delete', danger: true,
      text: inside.length ? `The ${inside.length} file${inside.length === 1 ? '' : 's'} in it will be deleted too.` : undefined,
    }))) return
    const gone = Object.fromEntries(inside.map(name => [name, filesRef.current[name]]))
    const goneFolders = folders.filter(x => x === dir || x.startsWith(dir + '/'))
    setFiles(f => { const rest = { ...f }; for (const name of inside) delete rest[name]; return rest })
    // Drop the folder and everything under it, but keep its parent folder.
    const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ''
    setFolders(fs => {
      const kept = fs.filter(x => x !== dir && !x.startsWith(dir + '/'))
      return parent && !kept.includes(parent) ? [...kept, parent] : kept
    })
    closeTabs(inside)
    inside.forEach(dropCachedModel)
    toast.info(`Deleted folder ${dir}`, { action: { label: 'Undo', run: () => {
      setFiles(f => ({ ...gone, ...f }))
      setFolders(fs => [...new Set([...fs, ...goneFolders])])
    } } })
  }


  const enlarge = (p: Panel) => !narrow && (
    <button className={toolStyle} onClick={() => setLarge(l => (l === p ? null : p))} aria-pressed={large === p}
      title={large === p ? 'Show all panels' : 'Fill the screen with this panel'}>
      <Icon d={large === p ? 'M9 3v6H3M15 21v-6h6M3 15h6v6M21 9h-6V3' : 'M3 9V3h6M21 15v6h-6M15 3h6v6M9 21H3v-6'} />
    </button>
  )
  const card = 'min-w-0 min-h-0 flex flex-col overflow-hidden border border-vs-border bg-vs-sidebar md:rounded-xl'
  const bar = 'h-10 shrink-0 flex items-stretch justify-between gap-2 border-b border-vs-border px-1'
  const infoTabs = ([
    ['question', 'Question', true], ['expected', 'Expected output', Boolean(project.expected_output_url)],
    ['reference', 'Reference', Boolean(reference)], ['assets', `Images & files (${assets.length})`, assets.length > 0],
  ] as const).filter(t => t[2])

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div ref={boxRef} className="flex-1 min-h-0 flex md:p-2">
        {/* Question */}
        <section aria-label="Question" className={`${card} ${show('question') ? '' : 'hidden'} ${only ? 'flex-1' : 'shrink-0'}`} style={only ? undefined : { width: `${leftPct}%` }}>
          <div className={bar}>
            <div className="flex min-w-0 overflow-x-auto" role="group" aria-label="About the question">
              {infoTabs.map(([key, label]) => <button key={key} aria-pressed={info === key} className={tabStyle(info === key)} onClick={() => setInfo(key)}>{label}</button>)}
            </div>
            <div className="flex items-center">{enlarge('question')}</div>
          </div>
          <div className={`flex-1 min-h-0 overflow-auto ${roomForCamera ? 'pb-40' : ''}`}>
            {info === 'question' && (
              <div className="px-5 py-5 max-w-3xl" data-exam-problem>
                {!/^\s*#\s/.test(project.description || '') && <h1 className="text-2xl font-bold mb-3">{project.title}</h1>}
                {project.description
                  ? <Markdown source={project.description} className="prose-md-lg" />
                  : <p className="text-sm text-vs-mute">No description provided.</p>}
              </div>
            )}
            {info === 'expected' && project.expected_output_url && (
              <div className="p-4 space-y-3">
                <p className="text-sm text-vs-mute">Build a page that looks like this. Click the picture to enlarge it.</p>
                <button className="block w-full rounded-lg overflow-hidden border border-vs-border hover:border-vs-accent" onClick={() => setExpectedOpen(true)} aria-label="Enlarge the expected output">
                  <img src={project.expected_output_url} alt="Expected output" draggable={false} className="block w-full h-auto" />
                </button>
              </div>
            )}
            {info === 'reference' && <div className="px-5 py-5 max-w-3xl"><Markdown source={reference} className="prose-md-lg" /></div>}
            {info === 'assets' && (
              <div className="p-4 space-y-3">
                <p className="text-sm text-vs-mute">Click a file to copy its path, then use it like <code className="text-vs-text">&lt;img src="{assets[0]?.name}"&gt;</code>.</p>
                <ul className="grid gap-2 [grid-template-columns:repeat(auto-fill,minmax(180px,1fr))]">
                  {[...assets].sort((a, b) => a.name.localeCompare(b.name)).map(a => (
                    <li key={a.id}>
                      <button className="w-full flex items-center gap-3 rounded-lg border border-vs-border p-2 text-left hover:border-vs-accent" title={`Copy ${a.name}`}
                        onClick={() => { onCopyPath?.(a.name); navigator.clipboard.writeText(a.name).then(() => toast.success(`Copied ${a.name}`), () => toast.error(`Could not copy. Type it: ${a.name}`)) }}>
                        {a.content_type?.startsWith('image/')
                          ? <img src={a.public_url} alt="" width={40} height={40} loading="lazy" className="h-10 w-10 shrink-0 rounded object-cover bg-vs-bg" />
                          : <span className="h-10 w-10 shrink-0 grid place-items-center rounded bg-vs-panel text-[11px] text-vs-mute">{extOf(a.name).slice(0, 4)}</span>}
                        <span className="min-w-0 break-all font-mono text-xs">{a.name}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </section>

        {!only && <Splitter dir="x" label="Width of the question" box={boxRef} value={leftPct} onChange={setLeftPct} min={20} max={65} />}

        <div ref={rightRef} className={`flex-1 min-w-0 min-h-0 flex flex-col ${only === 'question' ? 'hidden' : ''}`}>
          {/* Code */}
          <section aria-label="Code" className={`${card} flex-1 ${show('code') ? '' : 'hidden'}`}>
            <div className={bar}>
              <div className="flex min-w-0 items-stretch">
                <button className={`${toolStyle} self-center`} aria-pressed={treeOpen} onClick={() => setTreeOpen(o => !o)} title={treeOpen ? 'Hide the file list' : 'Show all files; add, rename or delete one'}>
                  <Icon d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" /><span className="sr-only">Files</span>
                </button>
                <div ref={tabBarRef} className="relative flex min-w-0 overflow-x-auto" role="group" aria-label="Files">
                  {openTabs.map(n => (
                    <div key={n} data-tab={n} className="group flex items-stretch shrink-0" onAuxClick={e => { if (e.button === 1 && !isProtected(n)) closeTabs([n]) }}>
                      <button className={tabStyle(active === n)} aria-pressed={active === n} onClick={() => setActive(n)} title={n}>
                        <span className={`h-2 w-2 rounded-full ${DOTS[extOf(n)] ?? 'bg-vs-line'}`} />{tabLabel(n, fileNames)}
                      </button>
                      {!isProtected(n) && openTabs.length > 1 && (
                        <button onClick={() => closeTabs([n])} aria-label={`Close ${n}`} title="Close this tab (the file stays)"
                          className={`self-center -ml-2 mr-1 h-5 w-5 grid place-items-center rounded text-vs-mute hover:bg-vs-panel hover:text-vs-text ${active === n ? '' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'}`}>×</button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
              <div className="flex items-center shrink-0">
                {starter != null && files[active] !== starter && <button className={`${toolStyle} max-lg:hidden`} disabled={locked} onClick={() => void resetFile()} title="Put this file back to what the question started with">Reset</button>}
                <button className={toolStyle} onClick={formatCode} disabled={locked || files[active] == null} title="Fix indentation and spacing. Undo with Ctrl/Cmd + Z.">Format</button>
                <button className={toolStyle} onClick={reloadEditor} title="Restart the code editor if it stops responding. Your code is kept."><Icon d="M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6" /><span className="sr-only">Reload editor</span></button>
                {enlarge('code')}
              </div>
            </div>
            <div className="flex-1 min-h-0 flex relative">
              {treeOpen && (
                <aside className="w-52 shrink-0 border-r border-vs-border bg-vs-sidebar flex flex-col min-h-0 max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-10">
                  <div className="flex items-center justify-between px-3 py-2 text-xs">
                    <span className="text-vs-mute">Files</span>
                    <span className="flex gap-3">
                      <button className="text-vs-accent hover:underline" onClick={() => void addFile()}>+ file</button>
                      <button className="text-vs-accent hover:underline" onClick={() => void addFolder()}>+ folder</button>
                    </span>
                  </div>
                  <div className="flex-1 min-h-0 overflow-auto px-2 pb-3">
                    <FileTree files={fileNames} folders={folders} active={active} onOpen={openFile}
                      onAddFile={d => void addFile(d)} onAddFolder={d => void addFolder(d)} onDeleteFile={n => void removeFile(n)}
                      onRenameFile={n => void renameFile(n)} onDeleteFolder={d => void removeFolder(d)} />
                  </div>
                </aside>
              )}
              <div className="flex-1 min-w-0">
                {active && files[active] != null
                  ? <CodeEditor key={editorKey} file={active} value={files[active]} onChange={v => updateFile(active, v)} readOnly={locked} contextMenu={!isExam}
                      suggestions={suggestions} onMount={(ed, monaco) => { editorRef.current = ed; monacoRef.current = monaco; onEditor?.(ed) }} />
                  : <div className="h-full grid place-items-center text-sm text-vs-mute">No file open. Pick one from the file list.</div>}
              </div>
            </div>
            <ProblemsPanel files={fileNames} onGo={goToProblem} />
          </section>

          {!only && <Splitter dir="y" label="Height of the output" box={rightRef} value={outPct} onChange={setOutPct} min={15} max={80} />}

          {/* Output */}
          <section aria-label="Output" className={`${card} ${show('output') ? '' : 'hidden'} ${only ? 'flex-1' : 'shrink-0'}`} style={only ? undefined : { height: `${outPct}%` }}>
            <div className={bar}>
              <div className="flex" role="group" aria-label="Output">
                <button className={tabStyle(outTab === 'page')} aria-pressed={outTab === 'page'} onClick={() => setOutTab('page')}>Output</button>
                <button className={tabStyle(outTab === 'console')} aria-pressed={outTab === 'console'} onClick={() => setOutTab('console')}>
                  Console
                  {logs.errors > 0 ? <span className="px-1.5 rounded-full text-[11px] bg-bad/15 text-bad">{logs.errors} error{logs.errors === 1 ? '' : 's'}</span>
                    : logs.total > 0 && <span className="px-1.5 rounded-full text-[11px] bg-vs-panel text-vs-text">{logs.total}</span>}
                </button>
              </div>
              <div className="flex items-center gap-1 min-w-0">
                {run && <span className={`text-xs truncate ${outdated ? 'text-warn' : 'text-vs-mute'}`}>{outdated ? 'Code changed. Press Run.' : `Ran at ${run.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`}</span>}
                {enlarge('output')}
              </div>
            </div>
            <div className="flex-1 min-h-0 flex flex-col">
              {!run ? (
                <div className="flex-1 min-h-0 overflow-auto grid place-items-center p-4 text-center">
                  <div className="space-y-3">
                    <p className="text-sm text-vs-mute">Your page and its console output appear here.</p>
                    <button className="btn-ghost inline-flex items-center gap-2" onClick={onRun} disabled={locked}><PlayIcon />Run your code</button>
                    <p className="text-xs text-vs-mute max-md:hidden">or press Ctrl + Enter</p>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex-1 min-h-0">
                    <ErrorBoundary part="The output">
                      {isReact
                        ? <Suspense fallback={<div className="p-4 text-vs-mute text-sm">Loading…</div>}><ReactPreview files={run.files} assets={assets} approvedFrom={approvedFrom} view={outTab} onConsole={onConsole} restart={run.restart} /></Suspense>
                        : <PageOutput run={run} assets={assets} view={outTab} onConsole={onConsole} popupsInside={popupsInside} onPopup={onPopup} />}
                    </ErrorBoundary>
                  </div>
                  {outTab === 'page' && logs.errors > 0 && (
                    <button className="shrink-0 w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs bg-bad/10 border-t border-bad/40 text-bad hover:bg-bad/15" onClick={() => setOutTab('console')}>
                      <span className="flex-1 truncate font-mono">{logs.firstError ?? `${logs.errors} error${logs.errors === 1 ? '' : 's'} in your code`}</span>
                      <span className="shrink-0 underline">Open console</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </section>
        </div>
      </div>

      {narrow && (
        <nav className="shrink-0 grid grid-cols-3 border-t border-vs-border bg-vs-sidebar" aria-label="Parts of the exam">
          {(['question', 'code', 'output'] as const).map(p => (
            <button key={p} aria-pressed={panel === p} onClick={() => setPanel(p)}
              className={`h-12 text-sm capitalize border-t-2 ${panel === p ? 'border-vs-accent text-vs-text font-medium' : 'border-transparent text-vs-mute'}`}>{p}</button>
          ))}
        </nav>
      )}

      {/* Expected output modal */}
      {expectedOpen && project.expected_output_url && (
        <Dialog
          label="Expected output" onClose={() => setExpectedOpen(false)}
          className="z-50 bg-vs-shade/80 backdrop-blur-sm flex items-center justify-center p-6"
        >
          <div
            className="w-full max-w-5xl max-h-[90vh] bg-vs-sidebar border border-vs-border rounded-lg shadow-2xl flex flex-col"
          >
            <header className="flex items-center justify-between px-6 py-3 border-b border-vs-border">
              <div>
                <div className="text-[11px] uppercase tracking-wide text-vs-mute">Expected output</div>
                <h2 className="font-semibold text-vs-text">{project.title}</h2>
              </div>
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-1 border border-vs-border rounded">
                  <button
                    className="px-2 py-1 text-vs-text hover:bg-vs-panel disabled:opacity-40"
                    title="Zoom out (-)"
                    disabled={expectedZoom <= 0.25}
                    onClick={() => zoomExpected(-1)}
                  >−</button>
                  <button
                    className="px-2 py-1 text-xs text-vs-text hover:bg-vs-panel min-w-[3.5rem]"
                    title="Reset to fit (0)"
                    onClick={() => zoomExpected(0)}
                  >{Math.round(expectedZoom * 100)}%</button>
                  <button
                    className="px-2 py-1 text-vs-text hover:bg-vs-panel disabled:opacity-40"
                    title="Zoom in (+)"
                    disabled={expectedZoom >= 4}
                    onClick={() => zoomExpected(1)}
                  >+</button>
                </div>
                <span className="text-xs text-vs-mute">Esc to close</span>
                <button
                  className="btn-ghost"
                  onClick={() => setExpectedOpen(false)}
                >Close ✕</button>
              </div>
            </header>
            <div className="overflow-auto p-4 bg-vs-bg">
              <img
                src={project.expected_output_url}
                alt="Expected output"
                draggable={false}
                className="block mx-auto h-auto rounded"
                onLoad={e => setExpectedNatW(e.currentTarget.naturalWidth)}
                style={{
                  width: expectedNatW
                    ? `calc(min(${expectedNatW}px, 100%) * ${expectedZoom})`
                    : `${expectedZoom * 100}%`,
                  maxWidth: 'none',
                }}
              />
            </div>
          </div>
        </Dialog>
      )}
    </div>
  )
}

const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
)
const PlayIcon = () => <svg viewBox="0 0 24 24" className="h-4 w-4" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5z" /></svg>

/** Every press of Run starts the page over, also when nothing changed. */
function PageOutput({ run, ...rest }: { run: CodeRun } & Omit<Parameters<typeof Preview>[0], 'files'>) {
  const files = useMemo(() => ({ ...run.files }), [run])
  return <Preview files={files} delay={0} {...rest} />
}

export function RunButton({ onRun, disabled }: { onRun: () => void; disabled?: boolean }) {
  // Ctrl/Cmd + Enter, before the editor takes it for "insert a line below".
  const go = useRef<(() => void) | null>(null)
  go.current = disabled ? null : onRun
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.altKey || document.querySelector('[aria-modal="true"]')) return
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) go.current?.()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  return (
    <button className="h-9 px-5 rounded-lg inline-flex items-center gap-2 text-sm font-medium border border-ok/50 bg-ok/15 text-ok hover:bg-ok/25 disabled:opacity-50" onClick={onRun} disabled={disabled} title="Run your code (Ctrl + Enter)">
      <PlayIcon />Run
    </button>
  )
}
