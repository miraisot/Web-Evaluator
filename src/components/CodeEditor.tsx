import { useEffect, useRef, useState } from 'react'
import Editor, { type OnMount } from '@monaco-editor/react'
import { configureMonaco, EDITOR_THEME, ensureBundledMonaco, installJsxComment, setCodeSuggestions } from '../lib/monacoSetup'
import { useTheme } from '../lib/theme'
import { installTypingHelp } from '../lib/typingHelp'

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
  file, value, onChange, readOnly, onMount, language, contextMenu = true, suggestions = false,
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
  /** Code suggestions while typing. Off unless the project allows them. */
  suggestions?: boolean
}) {
  const theme = useTheme()
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let alive = true
    const t = window.setTimeout(() => { if (alive) setReady(true) }, BUNDLE_WAIT_MS)
    void ensureBundledMonaco().then(() => { if (alive) setReady(true) })
    return () => { alive = false; window.clearTimeout(t) }
  }, [])

  useEffect(() => {
    if (!suggestions) return
    setCodeSuggestions(true)
    return () => setCodeSuggestions(false)
  }, [suggestions])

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
    return <div className="h-full grid place-items-center text-xs text-vs-mute bg-vs-bg">Loading editor…</div>
  }

  return (
    <Editor
      height="100%"
      theme={EDITOR_THEME[theme]}
      language={language ?? langForFile(file)}
      path={file}
      value={value}
      onChange={(v) => onChange?.(v ?? '')}
      beforeMount={configureMonaco}
      onMount={(ed, monaco) => {
        editorRef.current = ed
        syncModelToValue()
        installJsxComment(ed, monaco, () => fileRef.current)
        installTypingHelp(ed, monaco, () => fileRef.current)
        onMount?.(ed, monaco)
      }}
      loading={<div className="text-xs text-vs-mute">Loading editor…</div>}
      options={{
        fontSize: 14,
        lineHeight: 22,
        padding: { top: 12, bottom: 12 },
        smoothScrolling: true,
        renderLineHighlight: 'all',
        minimap: { enabled: false },
        tabSize: 2,
        wordWrap: 'on',
        scrollBeyondLastLine: false,
        automaticLayout: true,
        readOnly: !!readOnly,
        contextmenu: contextMenu,
        // Typing help that only finishes what the student typed: brackets,
        // quotes, closing tags (typingHelp.ts) and tag rename.
        autoClosingBrackets: 'languageDefined',
        autoClosingQuotes: 'languageDefined',
        autoClosingDelete: 'always',
        autoSurround: 'languageDefined',
        linkedEditing: true,
        autoIndent: 'full',
        matchBrackets: 'always',
        bracketPairColorization: { enabled: true },
        guides: { bracketPairs: 'active', indentation: true },
        // No code suggestions unless the project allows them. Import paths are
        // always suggested inside import strings (see monacoSetup.ts).
        quickSuggestions: { other: suggestions, comments: false, strings: true },
        wordBasedSuggestions: suggestions ? 'currentDocument' : 'off',
        suggestOnTriggerCharacters: true,
        parameterHints: { enabled: false },
        fixedOverflowWidgets: true,
      }}
    />
  )
}
