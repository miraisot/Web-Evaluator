import { useEffect, useRef, useState } from 'react'
import Editor, { type OnMount } from '@monaco-editor/react'
import { configureMonaco, ensureBundledMonaco, installJsxComment } from '../lib/monacoSetup'

const langForFile = (name: string) => {
  if (name.endsWith('.html')) return 'html'
  if (name.endsWith('.css')) return 'css'
  if (name.endsWith('.jsx') || name.endsWith('.tsx')) return 'typescript'
  if (name.endsWith('.ts')) return 'typescript'
  if (name.endsWith('.js') || name.endsWith('.mjs')) return 'javascript'
  if (name.endsWith('.json')) return 'json'
  if (name.endsWith('.md')) return 'markdown'
  return 'plaintext'
}

// Give the bundled editor this long to load before falling back to the CDN copy.
const BUNDLE_WAIT_MS = 15_000

export default function CodeEditor({
  file, value, onChange, readOnly, onMount, language, contextMenu = true,
}: {
  file: string
  value: string
  onChange?: (v: string) => void
  readOnly?: boolean
  onMount?: OnMount
  /** Overrides the language picked from the file name. */
  language?: string
  /** Off in exams: the menu's Paste reads the clipboard without a paste event. */
  contextMenu?: boolean
}) {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let alive = true
    const t = window.setTimeout(() => { if (alive) setReady(true) }, BUNDLE_WAIT_MS)
    void ensureBundledMonaco().then(() => { if (alive) setReady(true) })
    return () => { alive = false; window.clearTimeout(t) }
  }, [])

  const editorRef = useRef<Parameters<OnMount>[0] | null>(null)
  const fileRef = useRef(file)
  fileRef.current = file
  const valueRef = useRef(value)
  valueRef.current = value

  // Data safety: Monaco keeps one cached model per file path. When a student
  // comes back to a path whose cached copy is out of date (renamed away and
  // back, deleted and recreated), the library reuses that copy as-is if the
  // `value` prop did not change, and the next keystroke would save the old
  // text. `value` (Solve's files state, the copy autosave ships) always wins.
  function syncModelToValue() {
    const model = editorRef.current?.getModel()
    if (model && !model.isDisposed() && model.getValue() !== valueRef.current) {
      model.setValue(valueRef.current)
    }
  }
  useEffect(() => { syncModelToValue() }, [file])

  if (!ready) {
    return <div className="h-full grid place-items-center text-xs text-vs-mute bg-[#1e1e1e]">Loading editor…</div>
  }

  return (
    <Editor
      height="100%"
      theme="vs-dark"
      language={language ?? langForFile(file)}
      path={file}
      value={value}
      onChange={(v) => onChange?.(v ?? '')}
      beforeMount={configureMonaco}
      onMount={(ed, monaco) => {
        editorRef.current = ed
        syncModelToValue()
        installJsxComment(ed, monaco, () => fileRef.current)
        onMount?.(ed, monaco)
      }}
      loading={<div className="text-xs text-vs-mute">Loading editor…</div>}
      options={{
        fontSize: 13,
        minimap: { enabled: false },
        tabSize: 2,
        wordWrap: 'on',
        scrollBeyondLastLine: false,
        automaticLayout: true,
        readOnly: !!readOnly,
        contextmenu: contextMenu,
        // Exam policy: no code suggestions. Import paths are still suggested
        // inside import strings (see monacoSetup.ts).
        quickSuggestions: { other: false, comments: false, strings: true },
        wordBasedSuggestions: 'off',
        suggestOnTriggerCharacters: true,
        parameterHints: { enabled: false },
        fixedOverflowWidgets: true,
      }}
    />
  )
}
