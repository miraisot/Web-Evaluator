import { useEffect, useMemo, useState } from 'react'
import { loader, type Monaco } from '@monaco-editor/react'
import { ensureBundledMonaco, modelFileName } from '../lib/monacoSetup'

interface Problem { file: string; line: number; column: number; message: string; error: boolean }

/**
 * "Problems" strip under the editor: every error / warning the editor has
 * underlined, with file name and line. Click one to jump to it. Covers the
 * files opened in this session (the editor checks a file once it is opened);
 * runtime errors still show in the preview's console.
 */
export default function ProblemsPanel({ files, onGo }: {
  files: string[]
  onGo: (file: string, line: number, column: number) => void
}) {
  const [monaco, setMonaco] = useState<Monaco | null>(null)
  const [all, setAll] = useState<Problem[]>([])
  const [open, setOpen] = useState(false)

  useEffect(() => {
    let alive = true
    // Wait for the bundled editor first so this never triggers the CDN copy.
    void ensureBundledMonaco().then(() => loader.init()).then(m => { if (alive) setMonaco(m) }).catch(() => {})
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (!monaco) return
    const read = () => {
      const out: Problem[] = []
      for (const mk of monaco.editor.getModelMarkers({})) {
        if (mk.severity < monaco.MarkerSeverity.Warning) continue
        out.push({
          file: modelFileName(mk.resource),
          line: mk.startLineNumber,
          column: mk.startColumn,
          message: mk.message,
          error: mk.severity === monaco.MarkerSeverity.Error,
        })
      }
      setAll(out)
    }
    read()
    const sub = monaco.editor.onDidChangeMarkers(read)
    return () => sub.dispose()
  }, [monaco])

  // Only files that still exist in the project (not renamed / deleted ones).
  const problems = useMemo(() => {
    const exists = new Set(files)
    return all
      .filter(p => exists.has(p.file))
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
  }, [all, files])
  const errors = problems.filter(p => p.error).length
  const warnings = problems.length - errors

  return (
    <div className="shrink-0 border-t border-vs-border bg-vs-sidebar text-xs">
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full h-7 flex items-center gap-2 px-3 text-left text-vs-mute hover:text-vs-text"
        title={open ? 'Hide problems' : 'Show problems found in your code'}
      >
        <span>{open ? '▾' : '▸'}</span>
        <span className="uppercase tracking-wide">Problems</span>
        {errors > 0 && <span className="px-1.5 rounded bg-red-900/60 text-red-200">{errors} error{errors === 1 ? '' : 's'}</span>}
        {warnings > 0 && <span className="px-1.5 rounded bg-amber-900/50 text-amber-200">{warnings} warning{warnings === 1 ? '' : 's'}</span>}
        {problems.length === 0 && <span className="text-emerald-300/80">none</span>}
      </button>
      {open && (
        <ul className="max-h-40 overflow-auto pb-1 font-mono">
          {problems.length === 0 && (
            <li className="px-3 py-1 text-vs-mute font-sans">No problems in the files you have opened.</li>
          )}
          {problems.map((p, i) => (
            <li key={i}>
              <button
                onClick={() => onGo(p.file, p.line, p.column)}
                className="w-full text-left px-3 py-0.5 hover:bg-vs-panel flex gap-2"
              >
                <span className={p.error ? 'text-red-400' : 'text-amber-300'}>{p.error ? '✕' : '!'}</span>
                <span className="text-vs-text shrink-0">{p.file}:{p.line}:{p.column}</span>
                <span className="text-vs-mute truncate">{p.message}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
