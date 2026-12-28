import type { FileMap, ProjectType } from './types'

/** For a question without starter files. */
export function defaultCodeFiles(type: ProjectType): FileMap {
  return type === 'react'
    ? { 'App.jsx': 'export default function App() {\n  return <h1>Hello React</h1>\n}\n', 'styles.css': '' }
    : { 'index.html': '', 'styles.css': '', 'script.js': '' }
}

/** A press of Run: the files as they were then. */
export interface CodeRun { n: number; files: FileMap; at: Date; restart: number }

/** The same files again start the page over (React would not notice otherwise). */
export function nextRun(last: CodeRun | null, files: FileMap): CodeRun {
  return { n: (last?.n ?? 0) + 1, files, at: new Date(), restart: (last?.restart ?? 0) + (last?.files === files ? 1 : 0) }
}

const ORDER = ['html', 'css', 'js']
const NAMES: Record<string, string> = { html: 'HTML', css: 'CSS', js: 'JS' }
export const extOf = (file: string) => file.slice(file.lastIndexOf('.') + 1).toLowerCase()

/** An HTML question always has all three, also when the teacher wrote only one. */
export function withAllThree(files: FileMap): FileMap {
  const out = { ...files }
  for (const [ext, name] of [['html', 'index.html'], ['css', 'styles.css'], ['js', 'script.js']]) {
    if (!Object.keys(out).some(f => extOf(f) === ext)) out[name] = ''
  }
  return out
}

/** HTML, CSS, JS, then the rest. */
export function tabOrder(files: string[]): string[] {
  const rank = (f: string) => { const i = ORDER.indexOf(extOf(f)); return i < 0 ? ORDER.length : i }
  return [...files].sort((a, b) => rank(a) - rank(b) || Number(a !== 'index.html') - Number(b !== 'index.html') || a.localeCompare(b))
}

/** "HTML" while there is one such file, its name when there are more. */
export function tabLabel(file: string, files: string[]): string {
  const name = NAMES[extOf(file)]
  if (name && files.filter(f => extOf(f) === extOf(file)).length === 1) return name
  return file.slice(file.lastIndexOf('/') + 1)
}

/** Nothing to look at: a question answered in the console only. */
export function showsNothing(html: string): boolean {
  const body = html
    .replace(/<!--[\s\S]*?-->|<(script|style|head|title)\b[\s\S]*?<\/\1\s*>|<!doctype[^>]*>/gi, '')
    .replace(/<\/?(html|body|head|meta|link|script)\b[^>]*>/gi, '')
  return !body.trim()
}
