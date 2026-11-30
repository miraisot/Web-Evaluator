import Editor, { type OnMount, type BeforeMount } from '@monaco-editor/react'

// Exam lockdown: Monaco's HTML/CSS hovers include "MDN Reference" links, and
// ctrl+click on URLs in code opens them too. Swallow every external link so the
// student can never be taken out of the portal. (Hover links are also hidden
// via CSS in index.css.) Registered once per page — Monaco is a singleton.
let linkOpenerRegistered = false
const blockExternalLinks: BeforeMount = (monaco) => {
  if (linkOpenerRegistered) return
  linkOpenerRegistered = true
  // registerLinkOpener exists in the CDN build (0.55) even if older typings lack it.
  ;(monaco.editor as unknown as {
    registerLinkOpener?: (o: { open: (uri: { scheme: string }) => boolean }) => unknown
  }).registerLinkOpener?.({
    open: (uri) => uri.scheme === 'http' || uri.scheme === 'https' || uri.scheme === 'mailto',
  })
}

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

export default function CodeEditor({
  file, value, onChange, readOnly, onMount,
}: {
  file: string
  value: string
  onChange?: (v: string) => void
  readOnly?: boolean
  onMount?: OnMount
}) {
  return (
    <Editor
      height="100%"
      theme="vs-dark"
      language={langForFile(file)}
      path={file}
      value={value}
      onChange={(v) => onChange?.(v ?? '')}
      beforeMount={blockExternalLinks}
      onMount={onMount}
      options={{
        fontSize: 13,
        minimap: { enabled: false },
        tabSize: 2,
        wordWrap: 'on',
        scrollBeyondLastLine: false,
        automaticLayout: true,
        readOnly: !!readOnly,
      }}
    />
  )
}
