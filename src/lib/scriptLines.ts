import type { FileMap } from './types'

// Finds the student's file and line for an error in the preview. The preview is one
// page built from all files, so the browser's own line numbers mean nothing to them.

/** Where a script's code comes from: `line` is the line in `file` its first line is on. */
interface Source { file: string; line: number }
export interface ErrorPlace { url: string; line: number }

const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
const linesIn = (text: string) => text.split('\n').length

/** Notes on every script written inside index.html which line it starts on. */
export function markInlineScripts(html: string): string {
  return html.replace(/<script\b(?![^>]*\ssrc\s*=)[^>]*>/gi, (tag, at: number) =>
    `<script data-line="${linesIn(html.slice(0, at + tag.length))}"${tag.slice(7)}`)
}

function sourceOf(attrs: string): Source | null {
  const file = /\sdata-src="([^"]+)"/.exec(attrs)
  if (file) return { file: file[1], line: 1 }
  const line = /\sdata-line="(\d+)"/.exec(attrs)
  return line ? { file: 'index.html', line: Number(line[1]) } : null
}

/**
 * Safari's engine (the Mac exam browser) hides every error of a script inside a srcdoc
 * page: only "Script error." is left. It shows them for a script with an address of its
 * own, so there each script becomes a blob. If the exam browser blocks blobs, the page
 * runs the code the old way (`__previewInline` in the console bridge).
 */
export const HIDES_ERRORS = typeof navigator !== 'undefined'
  && /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|CriOS/.test(navigator.userAgent)

export interface Scripts { page: string; blobs: Map<string, Source & { code: string }> }

export function scriptsToBlobs(page: string): Scripts {
  const blobs: Scripts['blobs'] = new Map()
  return {
    page: page.replace(SCRIPT, (tag, attrs: string, code: string) => {
      const source = sourceOf(attrs)
      if (!source || /\stype\s*=\s*["']?(?!(text|application)\/javascript)[^"'\s>]/i.test(attrs)) return tag
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript;charset=utf-8' }))
      blobs.set(url, { ...source, code })
      return `<script src="${url}" data-src="${source.file}" onerror="__previewInline(this)"></script>`
    }),
    blobs,
  }
}

/** "script.js line 23: the code on that line", or '' when the place is unknown. */
export function describePlace(places: ErrorPlace[] | undefined, scripts: Scripts, files: FileMap): string {
  let found: Source | undefined
  for (const p of Array.isArray(places) ? places : []) if (p?.line && (found = find(p, scripts, files))) break
  if (!found) return ''
  const code = (files[found.file] ?? '').split('\n')[found.line - 1]?.trim().slice(0, 120)
  return `\n    at ${found.file} line ${found.line}${code ? `:  ${code}` : ''}`
}

function find(place: ErrorPlace, { page, blobs }: Scripts, files: FileMap): Source | undefined {
  const blob = blobs.get(place.url)
  if (blob) return { file: blob.file, line: blob.line + place.line - 1 }
  if (place.url === 'about:srcdoc') {
    for (const m of page.matchAll(SCRIPT)) {
      const source = sourceOf(m[1])
      const first = linesIn(page.slice(0, m.index! + m[0].indexOf('>') + 1))
      if (source && place.line >= first && place.line < first + linesIn(m[2])) return { file: source.file, line: source.line + place.line - first }
    }
  }
  return files[place.url] != null ? { file: place.url, line: place.line } : undefined
}
