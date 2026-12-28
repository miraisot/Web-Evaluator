import { expect, it } from 'vitest'
import { describePlace, markInlineScripts, scriptsToBlobs } from '../src/lib/scriptLines'

const files = { 'index.html': '<h1>x</h1>\n<script>\n  nope()\n</script>', 'script.js': 'let a = 1\n\nresultCount.x = 1' }
const page = `<style>\n\n</style>\n<script data-src="script.js">${files['script.js']}</script>\n${markInlineScripts(files['index.html'])}`

it('names the file and line of an error in the joined page', () => {
  const at = (line: number) => describePlace([{ url: 'about:srcdoc', line }], { page, blobs: new Map() }, files)
  expect(at(6)).toBe('\n    at script.js line 3:  resultCount.x = 1')
  expect(at(9)).toBe('\n    at index.html line 3:  nope()')
  expect(at(1)).toBe('')
  expect(describePlace(undefined, { page, blobs: new Map() }, files)).toBe('')
})

it('gives each script its own address and still finds the line, past frames that are not the student\'s', () => {
  const scripts = scriptsToBlobs(page + '<script data-line="1" type="text/template"><p></p></script>')
  expect([...scripts.blobs.values()].map(b => [b.file, b.line])).toEqual([['script.js', 1], ['index.html', 2]])
  expect(scripts.page).toContain('type="text/template"')
  const url = [...scripts.blobs.keys()][1]
  expect(describePlace([{ url: 'about:srcdoc', line: 1 }, { url, line: 2 }], scripts, files)).toContain('index.html line 3')
})
