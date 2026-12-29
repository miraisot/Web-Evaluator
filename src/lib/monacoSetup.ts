import { loader, type Monaco } from '@monaco-editor/react'
import type { editor as MonacoEditorNS, languages as MonacoLanguages, Position } from 'monaco-editor'
import type { Theme } from './theme'
import { registerLinkedTags } from './typingHelp'

// Editor setup shared by every Monaco instance in the app.
//
// 1. The editor ships inside our own build instead of being fetched from
//    cdn.jsdelivr.net on every page load. A half-loaded CDN copy (styles
//    missing) left students with an uneditable editor in the WEB 301 mock
//    test. If the bundled copy ever fails to load, @monaco-editor/react
//    falls back to its default CDN copy, so the editor still opens.
// 2. Suggestion policy (exams, practice and assignments alike): no code
//    completion in JS, HTML or CSS, only import-path completion for files
//    that exist in the project. Exception: projects that opt in through
//    allowsCodeSuggestions (types.ts), while their editor is open. Typing help that only finishes what the
//    student typed (closing tags, tag rename) lives in typingHelp.ts.
// 3. Red underlines for syntax errors and unknown names in JS/JSX.
// 4. Cmd/Ctrl + / inside JSX inserts {/* */} instead of //.
//
// None of this touches the student's files: the editor reports edits through
// onChange like any typing, and Solve's `files` state stays the only copy
// that autosave sends to the server.

type MonacoEditor = MonacoEditorNS.IStandaloneCodeEditor

let bundled: Promise<void> | null = null
let bundleLoaded = false

/** Points @monaco-editor/react at the bundled Monaco. Safe to call repeatedly. */
export function ensureBundledMonaco(): Promise<void> {
  if (!bundled) {
    bundled = (async () => {
      try {
        const [monaco, editorWorker, tsWorker, cssWorker, htmlWorker, jsonWorker] = await Promise.all([
          import('monaco-editor'),
          import('monaco-editor/esm/vs/editor/editor.worker?worker'),
          import('monaco-editor/esm/vs/language/typescript/ts.worker?worker'),
          import('monaco-editor/esm/vs/language/css/css.worker?worker'),
          import('monaco-editor/esm/vs/language/html/html.worker?worker'),
          import('monaco-editor/esm/vs/language/json/json.worker?worker'),
        ])
        ;(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
          getWorker(_id: string, label: string) {
            if (label === 'typescript' || label === 'javascript') return new tsWorker.default()
            if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker.default()
            if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker.default()
            if (label === 'json') return new jsonWorker.default()
            return new editorWorker.default()
          },
        }
        loader.config({ monaco })
        bundleLoaded = true
      } catch (e) {
        // Fall back to the CDN copy rather than leaving the student without an editor.
        // eslint-disable-next-line no-console
        console.warn('[editor] bundled editor failed to load; using the CDN copy', e)
      }
    })()
  }
  return bundled
}

// ---------------------------------------------------------------------------
// Project file list for import-path completion. Solve keeps it current.

let projectFiles: string[] = []
export function setProjectFiles(names: string[]) { projectFiles = names }

/** The project path a model belongs to (models are created from the file path). */
export function modelFileName(uri: { path: string }): string {
  return decodeURIComponent(uri.path).replace(/^\/+/, '')
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')

/** Relative import specifier from file `from` to file `to`, e.g. "../components/Button.jsx". */
export function relativeImport(from: string, to: string): string {
  const a = dirOf(from).split('/').filter(Boolean)
  const b = to.split('/').filter(Boolean)
  let i = 0
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++
  const up = a.length - i
  const rest = b.slice(i).join('/')
  return up === 0 ? `./${rest}` : `${'../'.repeat(up)}${rest}`
}

// ---------------------------------------------------------------------------
// One-time language configuration (runs for the bundled and the CDN copy).

let configured = false

// Monaco registers its completion providers once per page and cannot remove
// them later, so they are registered behind this switch. It is on only while
// an editor that allows suggestions is open: moving from such an exam to
// another one never carries suggestions over.
let codeSuggestions = false
export function setCodeSuggestions(on: boolean) { codeSuggestions = on }

function gateCompletionProviders(monaco: Monaco) {
  const languages = monaco.languages
  type Register = typeof MonacoLanguages.registerCompletionItemProvider
  const register: Register = languages.registerCompletionItemProvider.bind(languages)
  const gated: Register = (selector, provider) => register(selector, {
    ...(provider.triggerCharacters ? { triggerCharacters: provider.triggerCharacters } : {}),
    provideCompletionItems: (...args) => (codeSuggestions ? provider.provideCompletionItems(...args) : { suggestions: [] }),
    ...(provider.resolveCompletionItem ? { resolveCompletionItem: provider.resolveCompletionItem.bind(provider) } : {}),
  })
  languages.registerCompletionItemProvider = gated
  return register
}

// TypeScript diagnostics that are noise in a browser sandbox with no
// node_modules and no type definitions. Everything else is underlined —
// syntax errors and unknown names (2304, e.g. a misspelled variable) included.
const IGNORED = [
  2307, // Cannot find module 'react' (packages have no types here)
  2792, // Cannot find module … (moduleResolution variant)
  7016, // Could not find a declaration file for module
  7026, // JSX element implicitly has type 'any' (no React types)
  2875, // JSX tag requires the module path 'react/jsx-runtime'
  2686, // 'React' refers to a UMD global
  6133, // declared but never read
  6192, // All imports in import declaration are unused
  6198, // All destructured elements are unused
  7006, 7031, // implicit any parameters (JS has no annotations)
  80001, 80002, 80004, 80005, 80006, 80007, // "may be converted to…" suggestions
  1378, 1375, // top-level await targets
  2339, // Property does not exist (untyped data objects, props)
  2322, 2345, 2554, 2769, // type mismatch noise without React types
  2741, 2559, 2739, 2740, // missing / extra JSX props without React types
]

/** The editor in the colours of the site (the --c-… variables of index.css). */
export const EDITOR_THEME = { dark: 'mirai', light: 'mirai-light' } as const
// VS Code's own light colours, a little darker where they were hard to read.
const LIGHT_CODE = [
  { token: 'attribute.name', foreground: 'b01818' }, { token: 'number', foreground: '0b6e4f' },
  { token: 'type', foreground: '1d6478' }, { token: 'comment', foreground: '007000' },
]
function defineTheme(monaco: Monaco, theme: Theme) {
  // Both sets are defined at the start, also the one the page is not using.
  const probe = document.body.appendChild(document.createElement('i'))
  probe.dataset.theme = theme
  const css = getComputedStyle(probe)
  const c = (name: string, alpha = '') => '#' + css.getPropertyValue(`--c-${name}`).trim().split(/\s+/)
    .map(v => Number(v).toString(16).padStart(2, '0')).join('') + alpha
  monaco.editor.defineTheme(EDITOR_THEME[theme], {
    base: theme === 'light' ? 'vs' : 'vs-dark', inherit: true, rules: theme === 'light' ? LIGHT_CODE : [],
    colors: {
      'editor.background': c('bg'), 'editorGutter.background': c('bg'),
      'editorLineNumber.foreground': c('line'), 'editorLineNumber.activeForeground': c('text'),
      'editor.lineHighlightBackground': c('sidebar'), 'editor.lineHighlightBorder': c('sidebar'),
      'editorWidget.background': c('sidebar'), 'editorWidget.border': c('border'),
      'editorIndentGuide.background1': c('border', '80'), 'scrollbarSlider.background': c('border', 'b0'),
    },
  })
  probe.remove()
}

export function configureMonaco(monaco: Monaco) {
  if (configured) return
  configured = true
  defineTheme(monaco, 'dark')
  defineTheme(monaco, 'light')
  // The CDN fallback copy keeps suggestions off everywhere: the switch is only
  // known to work with the bundled editor.
  const gated = bundleLoaded
  const registerUngated = gated
    ? gateCompletionProviders(monaco)
    : monaco.languages.registerCompletionItemProvider.bind(monaco.languages)

  const ts = (monaco as unknown as { typescript?: TsApi }).typescript
    ?? (monaco.languages as unknown as { typescript?: TsApi }).typescript
  if (ts && typeof ts.typescriptDefaults?.setCompilerOptions === 'function') {
    const compilerOptions = {
      target: 99, // ESNext
      module: 99, // ESNext
      moduleResolution: 2, // Node
      jsx: 4, // ReactJSX
      allowJs: true,
      checkJs: true,
      allowNonTsExtensions: true,
      esModuleInterop: true,
      noEmit: true,
      strict: false,
      noImplicitAny: false,
    }
    const modes = {
      completionItems: gated, // behind setCodeSuggestions; import paths come from our provider
      hovers: true,
      documentSymbols: true,
      definitions: true,
      references: true,
      documentHighlights: true,
      rename: true,
      diagnostics: true,
      documentRangeFormattingEdits: true,
      signatureHelp: false,
      onTypeFormattingEdits: true,
      codeActions: false,
      inlayHints: false,
    }
    // .jsx/.tsx project files open as 'typescript': full checks, so unknown
    // (e.g. misspelled) names are underlined too. 'javascript' models — plain
    // .js files and quiz code answers, which are stand-alone snippets that use
    // names defined elsewhere (app, express, require…) — get syntax checks only.
    for (const d of [ts.typescriptDefaults, ts.javascriptDefaults]) {
      d.setCompilerOptions(compilerOptions)
      d.setDiagnosticsOptions({
        noSemanticValidation: d === ts.javascriptDefaults,
        noSyntaxValidation: false,
        noSuggestionDiagnostics: true,
        diagnosticCodesToIgnore: IGNORED,
      })
      d.setModeConfiguration?.(modes)
    }
  }

  // Same policy for HTML and CSS tag / attribute / property suggestions.
  // Everything else (colors, hovers, formatting, folding) stays as it was.
  const htmlApi = (monaco as unknown as { html?: CssHtmlApi }).html
    ?? (monaco.languages as unknown as { html?: CssHtmlApi }).html
  const cssApi = (monaco as unknown as { css?: CssHtmlApi }).css
    ?? (monaco.languages as unknown as { css?: CssHtmlApi }).css
  for (const d of [htmlApi?.htmlDefaults, cssApi?.cssDefaults, cssApi?.scssDefaults, cssApi?.lessDefaults]) {
    if (d && typeof d.setModeConfiguration === 'function') {
      d.setModeConfiguration({ ...d.modeConfiguration, completionItems: gated })
    }
  }

  // Tag rename: editing an open tag's name edits its close tag too.
  registerLinkedTags(monaco)

  // Import-path completion only: suggests relative paths of project files
  // while the cursor is inside the quotes of an import / require.
  registerUngated(['typescript', 'javascript'], {
    triggerCharacters: ["'", '"', '/', '.'],
    provideCompletionItems(model: MonacoEditorNS.ITextModel, position: Position) {
      const before = model.getLineContent(position.lineNumber).slice(0, position.column - 1)
      const m = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])([^'"]*)$/.exec(before)
      if (!m) return { suggestions: [] }
      const typed = m[2]
      const current = modelFileName(model.uri)
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: position.column - typed.length,
        endColumn: position.column,
      }
      const suggestions = projectFiles
        .filter(f => f !== current && /\.(jsx?|tsx?|css|json)$/i.test(f))
        .map(f => {
          const rel = relativeImport(current, f)
          return {
            label: rel,
            kind: monaco.languages.CompletionItemKind.File,
            insertText: rel,
            filterText: rel,
            sortText: rel.startsWith('./') ? `0${rel}` : `1${rel}`,
            detail: f,
            range,
          }
        })
      return { suggestions }
    },
  })
}

interface TsDefaults {
  setCompilerOptions(o: object): void
  setDiagnosticsOptions(o: object): void
  setModeConfiguration?(o: object): void
}
interface TsApi { typescriptDefaults: TsDefaults; javascriptDefaults: TsDefaults }
interface ModeDefaults { modeConfiguration: object; setModeConfiguration(o: object): void }
interface CssHtmlApi {
  htmlDefaults?: ModeDefaults
  cssDefaults?: ModeDefaults
  scssDefaults?: ModeDefaults
  lessDefaults?: ModeDefaults
}

// ---------------------------------------------------------------------------
// Cmd/Ctrl + / that knows about JSX.

const isScript = (file: string) => /\.(jsx?|tsx?|mjs)$/i.test(file)

/**
 * Inside JSX, `//` is plain text that renders on the page. When the selected
 * lines start with a JSX tag, wrap them in {/* *\/} (or unwrap them if they
 * already are), the way VS Code does. Everything else uses the normal
 * line-comment toggle.
 */
export function installJsxComment(editor: MonacoEditor, monaco: Monaco, file: () => string) {
  editor.addAction({
    id: 'mirai.toggle-comment-jsx',
    label: 'Toggle Line Comment',
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Slash],
    run(ed) {
      const model = ed.getModel()
      const sel = ed.getSelection()
      if (!model || !sel || !isScript(file()) || (ed.getSelections()?.length ?? 0) > 1) {
        return ed.getAction('editor.action.commentLine')?.run()
      }
      let start = sel.startLineNumber
      let end = sel.endLineNumber
      if (end > start && sel.endColumn === 1) end--
      // Skip blank lines at either end of the selection.
      while (start < end && !model.getLineContent(start).trim()) start++
      while (end > start && !model.getLineContent(end).trim()) end--
      const first = model.getLineContent(start)
      const last = model.getLineContent(end)
      const firstTrim = first.trim()
      const lastTrim = last.trim()

      const indent = first.length - first.trimStart().length
      const edits: MonacoEditorNS.IIdentifiedSingleEditOperation[] = []

      if (firstTrim.startsWith('{/*') && lastTrim.endsWith('*/}')) {
        // Unwrap.
        const openLen = firstTrim.startsWith('{/* ') ? 4 : 3
        const lastEndCol = last.trimEnd().length + 1
        const closeLen = lastTrim.endsWith(' */}') ? 4 : 3
        edits.push({ range: new monaco.Range(end, lastEndCol - closeLen, end, lastEndCol), text: '' })
        edits.push({ range: new monaco.Range(start, indent + 1, start, indent + 1 + openLen), text: '' })
      } else if (firstTrim.startsWith('<')) {
        // Wrap JSX.
        const lastEndCol = last.trimEnd().length + 1
        edits.push({ range: new monaco.Range(end, lastEndCol, end, lastEndCol), text: ' */}' })
        edits.push({ range: new monaco.Range(start, indent + 1, start, indent + 1), text: '{/* ' })
      } else {
        return ed.getAction('editor.action.commentLine')?.run()
      }
      ed.pushUndoStop()
      ed.executeEdits('jsx-comment', edits)
      ed.pushUndoStop()
    },
  })
}
