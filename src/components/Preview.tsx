import { useEffect, useRef, useState } from 'react'
import type { FileMap, ProjectAsset } from '../lib/types'
import HtmlConsole, { CONSOLE_MAX, consoleBridge, type ConsoleEntry } from './HtmlConsole'
import { guardLoops } from '../lib/loopGuard'
import { ISOLATION_SHIM, REVIEW_SANDBOX, STUDENT_SANDBOX } from '../lib/previewIsolation'
import { describePlace, HIDES_ERRORS, markInlineScripts, scriptsToBlobs, type ErrorPlace, type Scripts } from '../lib/scriptLines'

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
export default function Preview({ files, assets, isolated = false }: {
  files: FileMap
  assets: ProjectAsset[]
  isolated?: boolean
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
      const bridge = runsJs ? consoleBridge(run) + (isolated ? ISOLATION_SHIM : '') : ''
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
      setHasJs(runsJs)
      latest.current = scripts.page
      show()
    }, 600)
    return () => window.clearTimeout(timer)
  }, [files, assets, isolated])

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
      const d = e.data as { __examConsole?: number; level?: string; text?: unknown; places?: ErrorPlace[] } | null
      if (!d || d.__examConsole !== runRef.current) return
      if (d.level === 'clear') {
        pending.current = []
        setEntries([])
        return
      }
      const level = (['log', 'info', 'warn', 'error', 'debug'] as const).find(l => l === d.level) ?? 'log'
      pending.current.push({ id: nextId.current++, level, text: String(d.text ?? '') + describePlace(d.places, shown.current.scripts, shown.current.files) })
      if (!flushTimer) flushTimer = window.setTimeout(flush, 100)
    }
    window.addEventListener('message', onMessage)
    return () => { window.removeEventListener('message', onMessage); window.clearTimeout(flushTimer) }
  }, [])

  const wrapperRef = useRef<HTMLDivElement>(null)

  return (
    <div ref={wrapperRef} className="w-full h-full flex flex-col bg-white">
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
        className="w-full flex-1 min-h-0 bg-white"
      />
      {hasJs && (
        <HtmlConsole
          entries={entries}
          onClear={() => { pending.current = []; setEntries([]) }}
          containerRef={wrapperRef}
        />
      )}
    </div>
  )
}
