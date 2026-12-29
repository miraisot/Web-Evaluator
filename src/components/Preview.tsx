import { useEffect, useRef, useState } from 'react'
import type { FileMap, ProjectAsset } from '../lib/types'
import HtmlConsole, { CONSOLE_MAX, ConsoleList, consoleBridge, type ConsoleEntry } from './HtmlConsole'
import { guardLoops } from '../lib/loopGuard'
import { ISOLATION_SHIM, REVIEW_SANDBOX, STUDENT_SANDBOX } from '../lib/previewIsolation'
import { describePlace, HIDES_ERRORS, markInlineScripts, scriptsToBlobs, type ErrorPlace, type Scripts } from '../lib/scriptLines'

export type PreviewView = 'page' | 'console'
/** What the console holds, for a badge next to it. */
export interface ConsoleState { total: number; errors: number; firstError?: string }

/**
 * Live preview: builds one page from the file map and shows it in an iframe
 * inside public/preview.html (that file explains why).
 * - index.html is used as-is
 * - inline references to styles.css / script.js are rewritten to data URLs
 * - asset library files are exposed via <base> + resolved public URLs
 *
 * `isolated` MUST be set wherever someone previews another person's code (admin
 * review): it keeps that code away from the viewer's login. See previewIsolation.ts.
 */
export default function Preview({ files, assets, isolated = false, view, onConsole, popupsInside = false, onPopup, delay = 600 }: {
  files: FileMap
  assets: ProjectAsset[]
  isolated?: boolean
  /** Show only the page or only its console. Without it: the page, console below. */
  view?: PreviewView
  onConsole?: (s: ConsoleState) => void
  /** Exams in full screen: see consoleBridge(). */
  popupsInside?: boolean
  onPopup?: () => void
  /** Wait this long after a change (0 = the files only change on Run). */
  delay?: number
}) {
  const ref = useRef<HTMLIFrameElement>(null)
  // Console state (HTML + JS pages only; React projects use ReactPreview).
  const runRef = useRef(0)
  const pending = useRef<ConsoleEntry[]>([])
  const nextId = useRef(0)
  // What is showing now, to find the file and line of an error in it.
  const shown = useRef<{ scripts: Scripts; files: FileMap }>({ scripts: { page: '', blobs: new Map() }, files: {} })
  const [entries, setEntries] = useState<ConsoleEntry[]>([])
  const [hasJs, setHasJs] = useState(false)
  const [alerts, setAlerts] = useState<string[]>([])
  const tell = useRef({ onConsole, onPopup })
  tell.current = { onConsole, onPopup }
  useEffect(() => {
    const errors = entries.filter(e => e.level === 'error')
    tell.current.onConsole?.({ total: entries.length, errors: errors.length, firstError: errors[0]?.text })
  }, [entries])
  // The frame is loaded once; until it says it is ready the page waits here.
  const latest = useRef<string | null>(null)
  const ready = useRef(false)
  const [frameTry, setFrameTry] = useState(0)
  const [frameFailed, setFrameFailed] = useState(false)
  function show() {
    if (ready.current && latest.current !== null) ref.current?.contentWindow?.postMessage({ __previewPage: latest.current }, '*')
  }
  useEffect(() => {
    ready.current = false
    setFrameFailed(false)
    const timer = window.setTimeout(() => setFrameFailed(!ready.current), 10_000)
    return () => window.clearTimeout(timer)
  }, [frameTry])

  useEffect(() => {
    const html = markInlineScripts(files['index.html'] ?? '')
    const assetMap = new Map(assets.map(a => [a.name, a.public_url]))

    // Normalize an href/src value against a base path (the referrer file's dir)
    const normalize = (val: string, baseDir = ''): string => {
      let v = val.trim().replace(/^\.\//, '')
      if (v.startsWith('/')) v = v.slice(1)
      else if (baseDir) v = `${baseDir}/${v}`
      // Resolve ".." / "." segments
      const parts: string[] = []
      for (const seg of v.split('/')) {
        if (seg === '' || seg === '.') continue
        if (seg === '..') parts.pop()
        else parts.push(seg)
      }
      return parts.join('/')
    }

    // Inline any <link href="X.css"> or <script src="X.js"> whose target is in `files`;
    // for other src/href values, swap in asset-library URLs if the path matches.
    let doc = html
      .replace(
        /<link[^>]*href=["']([^"']+\.css)["'][^>]*>/gi,
        (m, href) => {
          const key = normalize(href)
          if (files[key] != null) return `<style data-src="${key}">${files[key]}</style>`
          const url = assetMap.get(key)
          return url ? m.replace(href, url) : m
        }
      )
      .replace(
        /<script[^>]*src=["']([^"']+\.js)["'][^>]*><\/script>/gi,
        (m, src) => {
          const key = normalize(src)
          if (files[key] != null) return `<script data-src="${key}">${files[key]}<\/script>`
          const url = assetMap.get(key)
          return url ? m.replace(src, url) : m
        }
      )
      // Any other script on this site is a file that does not exist. The server would
      // answer with a web page: "Unexpected token '<'".
      .replace(
        /<script\b[^>]*\ssrc\s*=\s*["']?([^"'\s>]*)["']?[^>]*>\s*<\/script>/gi,
        (m, src) => (/^([a-z][a-z\d+.-]*:|\/\/)/i.test(src) || assetMap.has(normalize(src)) ? m
          : `<script>console.error(${JSON.stringify(`index.html links the script "${src}", but there is no such .js file. Your .js files: ${Object.keys(files).filter(f => f.endsWith('.js')).join(', ') || 'none'}`).replace(/</g, '\\u003c')})<\/script>`)
      )
      .replace(/(src|href)=["']([^"']+)["']/gi, (m, attr, val) => {
        const key = normalize(val)
        const u = assetMap.get(key)
        return u ? `${attr}="${u}"` : m
      })

    // Fallback: append root styles.css / script.js if user didn't link them
    const rootCss = files['styles.css']
    const rootJs = files['script.js']
    if (rootCss && !new RegExp(`data-src="styles\\.css"`).test(doc)) doc += `\n<style>${rootCss}</style>`
    if (rootJs  && !new RegExp(`data-src="script\\.js"`).test(doc))  doc += `\n<script data-src="script.js">${rootJs}<\/script>`

    // The console only matters when the page runs JavaScript.
    const runsJs = /<script\b/i.test(doc)

    doc = guardLoops(doc)

    // Debounce: re-running the preview on every keystroke can run a half-typed
    // loop (e.g. `i--` instead of `i++`) that freezes the student's whole tab.
    const timer = window.setTimeout(() => {
      const run = ++runRef.current
      // The console bridge goes first so it sees every log and error.
      const bridge = runsJs || popupsInside ? consoleBridge(run, popupsInside) + (isolated ? ISOLATION_SHIM : '') : ''
      const page = !bridge ? doc
        : /<head[^>]*>/i.test(doc) ? doc.replace(/<head[^>]*>/i, h => h + bridge)
        : bridge + doc
      for (const url of shown.current.scripts.blobs.keys()) URL.revokeObjectURL(url)
      // The admins' sealed-off preview may not load blobs of this page.
      const scripts = HIDES_ERRORS && !isolated ? scriptsToBlobs(page) : { page, blobs: new Map() }
      shown.current = { scripts, files }
      ;(window as unknown as { __previewCode: unknown }).__previewCode = (url: string) => scripts.blobs.get(url)?.code
      pending.current = []
      setEntries([])
      setAlerts([])
      setHasJs(runsJs)
      latest.current = scripts.page
      show()
    }, delay)
    return () => window.clearTimeout(timer)
  }, [files, assets, isolated, popupsInside, delay])

  // Console messages from the preview page. Only the current run of our own
  // iframe is accepted; messages are batched so a chatty page can't flood
  // React with renders.
  useEffect(() => {
    let flushTimer = 0
    const flush = () => {
      flushTimer = 0
      const batch = pending.current
      pending.current = []
      if (batch.length) setEntries(prev => [...prev, ...batch].slice(-(CONSOLE_MAX + 50)))
    }
    const onMessage = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow) return
      if ((e.data as { __previewReady?: boolean } | null)?.__previewReady) {
        ready.current = true
        setFrameFailed(false)
        show()
        return
      }
      // The page was left through a link or form (InsidePreview.tsx).
      if ((e.data as { __previewReload?: boolean } | null)?.__previewReload) { show(); return }
      if ((e.data as { __previewPopup?: number } | null)?.__previewPopup) { tell.current.onPopup?.(); return }
      const d = e.data as { __examConsole?: number; level?: string; text?: unknown; places?: ErrorPlace[] } | null
      if (!d || d.__examConsole !== runRef.current) return
      if (d.level === 'clear') {
        pending.current = []
        setEntries([])
        return
      }
      if (d.level === 'alert') { setAlerts(a => (a.length < 20 ? [...a, String(d.text ?? '')] : a)); return }
      const level = (['log', 'info', 'warn', 'error', 'debug'] as const).find(l => l === d.level) ?? 'log'
      pending.current.push({ id: nextId.current++, level, text: String(d.text ?? '') + describePlace(d.places, shown.current.scripts, shown.current.files) })
      if (!flushTimer) flushTimer = window.setTimeout(flush, 100)
    }
    window.addEventListener('message', onMessage)
    return () => { window.removeEventListener('message', onMessage); window.clearTimeout(flushTimer) }
  }, [])

  const wrapperRef = useRef<HTMLDivElement>(null)

  return (
    <div ref={wrapperRef} className="relative w-full h-full flex flex-col bg-white">
      {frameFailed && (
        <div className="p-3 flex items-center gap-3 bg-vs-panel text-sm text-warn" role="alert">
          <span className="flex-1">The preview did not load. Your code is safe.</span>
          <button className="btn" onClick={() => setFrameTry(n => n + 1)}>Try again</button>
        </div>
      )}
      <iframe
        key={frameTry}
        ref={ref}
        title="preview"
        src="/preview.html"
        sandbox={isolated ? REVIEW_SANDBOX : STUDENT_SANDBOX}
        className={`w-full flex-1 min-h-0 bg-white ${view === 'console' ? 'invisible' : ''}`}
      />
      {view === 'console' && <div className="absolute inset-0"><ConsoleList entries={entries} /></div>}
      {alerts.length > 0 && (
        <div className="absolute inset-0 bg-vs-shade/60 flex justify-center items-start p-4" role="alertdialog" aria-label="Message from your page">
          <div className="card fade-in w-full max-w-sm !rounded-xl space-y-3 shadow-2xl">
            <div className="text-xs text-vs-mute">Your page says</div>
            <div className="text-sm whitespace-pre-wrap break-words max-h-40 overflow-auto">{alerts[0]}</div>
            <div className="flex justify-end"><button autoFocus className="btn" onClick={() => setAlerts(a => a.slice(1))}>OK</button></div>
          </div>
        </div>
      )}
      {!view && hasJs && (
        <HtmlConsole
          entries={entries}
          onClear={() => { pending.current = []; setEntries([]) }}
          containerRef={wrapperRef}
        />
      )}
    </div>
  )
}
