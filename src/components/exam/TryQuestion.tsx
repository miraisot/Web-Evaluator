import { useRef, useState } from 'react'
import { defaultCodeFiles, nextRun, withAllThree, type CodeRun } from '../../lib/codeQuestion'
import type { FileMap, Project, ProjectAsset } from '../../lib/types'
import { allowsCodeSuggestions } from '../../lib/types'
import CodeWorkspace, { RunButton } from './CodeWorkspace'
import ThemeToggle from '../ThemeToggle'

/** What students get, for the teacher who is writing the question. Nothing is saved. */
export default function TryQuestion({ project, assets, onClose }: { project: Project; assets: ProjectAsset[]; onClose: () => void }) {
  const [files, setFiles] = useState<FileMap>(() => {
    const own = project.starter_files ?? {}
    return Object.keys(own).length === 0 ? defaultCodeFiles(project.project_type)
      : project.project_type === 'react' ? own : withAllThree(own)
  })
  const [folders, setFolders] = useState<string[]>([])
  const [run, setRun] = useState<CodeRun | null>(null)
  const latest = useRef(files)
  latest.current = files
  const go = () => setRun(r => nextRun(r, latest.current))
  return (
    <div className="fixed inset-0 z-40 bg-vs-bg flex flex-col">
      <header className="brand-header shrink-0 px-3 py-2 grid grid-cols-[1fr_auto_1fr] items-center gap-4 text-sm">
        <div className="min-w-0">
          <div className="font-medium truncate">{project.title}</div>
          <div className="text-xs text-vs-mute truncate">As students see it. Nothing you type here is saved.</div>
        </div>
        <RunButton onRun={go} />
        <div className="flex items-center justify-end gap-3"><ThemeToggle /><button className="btn-ghost" onClick={onClose}>Back to editing</button></div>
      </header>
      <CodeWorkspace project={project} assets={assets} files={files} setFiles={setFiles} folders={folders} setFolders={setFolders}
        run={run} onRun={go} suggestions={allowsCodeSuggestions(project.title)} />
    </div>
  )
}
