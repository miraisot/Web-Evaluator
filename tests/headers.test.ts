// The Content-Security-Policy lives in vercel.json, far from the code it has to fit.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const { headers, rewrites } = JSON.parse(readFileSync('vercel.json', 'utf8')) as {
  headers: { source: string; headers: { key: string; value: string }[] }[]; rewrites: { source: string }[]
}
const csp = (path: string) => headers.filter(h => new RegExp(`^${h.source}$`).test(path)).flatMap(h => h.headers.filter(x => x.key === 'Content-Security-Policy').map(x => x.value))

it('every page but the preview frame only runs the site\'s own scripts', () => {
  for (const p of ['/', '/login', '/solve/1', '/admin/system', '/assets/x.js']) {
    expect(csp(p), p).toHaveLength(1)
    const scripts = csp(p)[0].match(/script-src ([^;]*)/)![1]
    expect(scripts).not.toMatch(/unsafe-inline|'unsafe-eval'|\*|https:( |$)/)
  }
  expect(csp('/preview.html')).toEqual(["frame-ancestors 'self'"])
  expect(new RegExp(`^${rewrites[0].source}$`).test('/preview.html')).toBe(false)
})

it('allows the one line in index.html that sets the theme', () => {
  const inline = [...readFileSync('index.html', 'utf8').matchAll(/<script>([^]*?)<\/script>/g)].map(m => m[1])
  expect(inline).toHaveLength(1)
  expect(inline[0]).not.toContain('\n') // line endings differ between computers
  expect(inline[0]).toContain(readFileSync('src/lib/theme.ts', 'utf8').match(/THEME_KEY = '([^']+)'/)![1])
  expect(csp('/')[0]).toContain(`'sha256-${createHash('sha256').update(inline[0]).digest('base64')}'`)
})

it('allows exactly the editor version that is installed', () => {
  const { version } = JSON.parse(readFileSync('node_modules/monaco-editor/package.json', 'utf8')) as { version: string }
  const named = [...csp('/')[0].matchAll(/monaco-editor@([\d.]+)/g)].map(m => m[1])
  expect(new Set(named)).toEqual(new Set([version]))
  expect(readFileSync('node_modules/@monaco-editor/loader/lib/es/config/index.js', 'utf8')).toContain(`monaco-editor@${version}/`)
})
