// One set of colours, readable everywhere: the tokens in src/index.css.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync('src/index.css', 'utf8')
const tokens = (block: string) => Object.fromEntries([...block.matchAll(/--c-(\w+):\s*(\d+) (\d+) (\d+)/g)].map(m => [m[1], [+m[2], +m[3], +m[4]]]))
const normal = tokens(css.match(/:root \{[^}]*\}/)![0])
const more = { ...normal, ...tokens(css.match(/prefers-contrast: more\) \{\s*:root \{[^}]*\}/)![0]) }

const light = (c: number[]) => {
  const [r, g, b] = c.map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: number[], b: number[]) => {
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
const tint = (c: number[], on: number[], share: number) => c.map((v, i) => v * share + on[i] * (1 - share))
const surfaces = ['bg', 'sidebar', 'panel']

describe.each([['usual colours', normal], ['"more contrast"', more]])('%s', (_, t) => {
  it('text is readable on every surface (4.5:1 or better, 7:1 for body text)', () => {
    for (const on of surfaces) {
      expect(contrast(t.text, t[on]), `text on ${on}`).toBeGreaterThan(7)
      for (const c of ['mute', 'accent', 'ok', 'warn', 'bad', 'info', 'quiz']) {
        expect(contrast(t[c], t[on]), `${c} on ${on}`).toBeGreaterThan(4.5)
        // Coloured labels sit on a light tint of their own colour.
        expect(contrast(t[c], tint(t[c], t[on], 0.2)), `${c} on its tint on ${on}`).toBeGreaterThan(4.5)
      }
      expect(contrast(t.line, t[on]), `edge of inputs on ${on}`).toBeGreaterThan(2.9)
    }
  })
  it('white text is readable on buttons', () => {
    for (const c of ['fill', 'blue', 'teal']) expect(contrast([255, 255, 255], t[c]), c).toBeGreaterThan(4.5)
  })
})

it('pages use the named colours, never raw shades', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter(f => /\.tsx?$/.test(f) && !f.includes('exam-templates'))
  const raw = files.flatMap(f => [...readFileSync(join('src', f), 'utf8')
    .matchAll(/\b(?:text|bg|border|accent|ring|from|to)-(?:red|emerald|green|amber|yellow|sky|blue|cyan|violet|slate|gray)-\d{2,3}\b/g)].map(m => `${f}: ${m[0]}`))
  expect(raw).toEqual([])
})
