import type { Monaco } from '@monaco-editor/react'
import type { editor as MonacoEditorNS, Position } from 'monaco-editor'
import { modelFileName } from './monacoSetup'

// Typing help that never writes code for the student: it only finishes what
// the student already typed (VS Code style).
//
// - `<div>`  typed      → `</div>` is added after the cursor
// - `</`     typed      → the name of the nearest open tag and `>` are added
// - renaming `<div>` to `<section>` renames its closing tag too (linked editing)
//
// Works in .html files and in JSX (.jsx / .tsx). Every change goes through the
// editor model like a keystroke, so onChange → Solve's `files` state →
// autosave stays the only save path. Nothing here reads or writes storage.

type MonacoEditor = MonacoEditorNS.IStandaloneCodeEditor
type Model = MonacoEditorNS.ITextModel

const VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
])

const isHtml = (f: string) => /\.html?$/i.test(f)
const isJsx = (f: string) => /\.(jsx|tsx)$/i.test(f)
const helpsWith = (f: string) => isHtml(f) || isJsx(f)

// A `<` right after a name, `)` or `]` is a comparison or a generic
// (`a<b`, `useState<string>`), not a tag.
const NOT_TAG_BEFORE = /[\w$)\].]/
const NAME_START = /[A-Za-z]/
const NAME_CHAR = /[\w:.-]/

interface Tag {
  kind: 'open' | 'close' | 'self'
  name: string
  /** Offsets of the tag name in the text. */
  nameStart: number
  nameEnd: number
}

/**
 * Lists the tags in `text`, in order. Stops at an unfinished tag. Content of
 * <script> and <style> in HTML is skipped. Good enough for matching tags; it
 * is not a full parser and never needs to be: a miss only means no help.
 */
export function scanTags(text: string, jsx: boolean): { tags: Tag[]; openRaw: string | null } {
  const tags: Tag[] = []
  let i = 0
  const n = text.length
  while (i < n) {
    const lt = text.indexOf('<', i)
    if (lt < 0) break
    i = lt + 1
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4)
      if (end < 0) break
      i = end + 3
      continue
    }
    if (jsx && lt > 0 && NOT_TAG_BEFORE.test(text[lt - 1])) continue
    let j = lt + 1
    const closing = text[j] === '/'
    if (closing) j++
    if (jsx && text[j] === '>') {
      // Fragment: <> or </>
      tags.push({ kind: closing ? 'close' : 'open', name: '', nameStart: j, nameEnd: j })
      i = j + 1
      continue
    }
    if (!NAME_START.test(text[j] ?? '')) continue
    const nameStart = j
    while (j < n && NAME_CHAR.test(text[j])) j++
    const nameEnd = j
    const name = text.slice(nameStart, nameEnd)
    if (closing) {
      while (j < n && /\s/.test(text[j])) j++
      if (text[j] !== '>') continue
      tags.push({ kind: 'close', name, nameStart, nameEnd })
      i = j + 1
      continue
    }
    // Attributes: up to the `>` that is outside quotes and braces.
    let quote = ''
    let depth = 0
    let end = -1
    for (; j < n; j++) {
      const c = text[j]
      if (quote) { if (c === quote) quote = ''; continue }
      if (c === '"' || c === "'" || (jsx && c === '`')) { quote = c; continue }
      if (jsx && c === '{') { depth++; continue }
      if (jsx && c === '}') { depth = Math.max(0, depth - 1); continue }
      if (depth > 0) continue
      if (c === '<') break // unfinished tag
      if (c === '>') { end = j; break }
    }
    if (end < 0) {
      if (j >= n) break // tag still being typed at the end
      i = j
      continue
    }
    const self = text[end - 1] === '/'
    tags.push({ kind: self ? 'self' : 'open', name, nameStart, nameEnd })
    i = end + 1
    const lower = name.toLowerCase()
    if (!jsx && !self && (lower === 'script' || lower === 'style')) {
      const close = text.toLowerCase().indexOf(`</${lower}`, i)
      if (close < 0) return { tags, openRaw: lower }
      i = close
    }
  }
  return { tags, openRaw: null }
}

/** Open tags left unclosed at the end of `tags`, innermost last. */
function openStack(tags: Tag[], jsx: boolean): Tag[] {
  const stack: Tag[] = []
  for (const t of tags) {
    if (t.kind === 'self') continue
    if (t.kind === 'open') {
      if (!jsx && VOID.has(t.name.toLowerCase())) continue
      stack.push(t)
      continue
    }
    const same = (a: string, b: string) => (jsx ? a === b : a.toLowerCase() === b.toLowerCase())
    for (let k = stack.length - 1; k >= 0; k--) {
      if (same(stack[k].name, t.name)) { stack.length = k; break }
    }
  }
  return stack
}

/** Pairs each open tag with its close tag. */
function pairTags(tags: Tag[], jsx: boolean): Array<[Tag, Tag]> {
  const pairs: Array<[Tag, Tag]> = []
  const stack: Tag[] = []
  const same = (a: string, b: string) => (jsx ? a === b : a.toLowerCase() === b.toLowerCase())
  for (const t of tags) {
    if (t.kind === 'self') continue
    if (t.kind === 'open') {
      if (!jsx && VOID.has(t.name.toLowerCase())) continue
      stack.push(t)
      continue
    }
    for (let k = stack.length - 1; k >= 0; k--) {
      if (same(stack[k].name, t.name)) {
        pairs.push([stack[k], t])
        stack.length = k
        break
      }
    }
  }
  return pairs
}

// How far back to look when the student types `>` or `</`.
const LOOKBACK = 60_000

/**
 * Adds the closing tag after `>` and finishes `</`. Call once per editor.
 */
export function installTypingHelp(editor: MonacoEditor, monaco: Monaco, file: () => string) {
  const sub = editor.onDidChangeModelContent(e => {
    if (e.isFlush || e.isUndoing || e.isRedoing || e.changes.length !== 1) return
    const c = e.changes[0]
    if ((c.text !== '>' && c.text !== '/') || c.rangeLength !== 0) return
    const f = file()
    if (!helpsWith(f)) return
    const model = editor.getModel()
    if (!model || editor.getOption(monaco.editor.EditorOption.readOnly)) return
    const version = model.getVersionId()
    const pos = { lineNumber: c.range.startLineNumber, column: c.range.startColumn + 1 }
    const typed = c.text
    // Run after Monaco finishes handling the keystroke; skip if anything
    // changed in between (another keystroke, a file switch).
    window.setTimeout(() => {
      if (editor.getModel() !== model || model.isDisposed() || model.getVersionId() !== version) return
      const sel = editor.getSelection()
      if (!sel || !sel.isEmpty() || sel.positionLineNumber !== pos.lineNumber || sel.positionColumn !== pos.column) return
      const insert = typed === '>' ? closeAfterOpen(model, pos, isJsx(f)) : finishCloseTag(model, pos, isJsx(f))
      if (!insert) return
      const range = new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column)
      // After `>` the cursor stays between the tags; after `</` it moves past
      // the finished closing tag.
      const col = typed === '/' ? pos.column + insert.length : pos.column
      editor.executeEdits('typing-help', [{ range, text: insert, forceMoveMarkers: false }],
        () => [new monaco.Selection(pos.lineNumber, col, pos.lineNumber, col)])
    }, 0)
  })
  return sub
}

function textBefore(model: Model, pos: { lineNumber: number; column: number }) {
  const offset = model.getOffsetAt(pos)
  const start = Math.max(0, offset - LOOKBACK)
  return model.getValue().slice(start, offset)
}

/** `<div …>` just typed → `</div>`; `<>` in JSX → `</>`. Null when nothing to add. */
function closeAfterOpen(model: Model, pos: { lineNumber: number; column: number }, jsx: boolean): string | null {
  const before = textBefore(model, pos)
  if (!before.endsWith('>')) return null
  const { tags } = scanTags(before, jsx)
  const last = tags[tags.length - 1]
  if (!last || last.kind !== 'open') return null
  // The `>` just typed must be the one that ends this tag (not `=>` or a
  // `>` in text further on).
  if (closingGtOf(before, last, jsx) !== before.length - 1) return null
  if (!jsx && VOID.has(last.name.toLowerCase())) return null
  const closeTag = `</${last.name}>`
  const after = model.getValue().slice(model.getOffsetAt(pos), model.getOffsetAt(pos) + closeTag.length)
  if (after === closeTag) return null
  return closeTag
}

/** Offset of the `>` that ends the open tag whose name is `t`. */
function closingGtOf(text: string, t: Tag, jsx: boolean): number {
  let quote = ''
  let depth = 0
  for (let j = t.nameEnd; j < text.length; j++) {
    const c = text[j]
    if (quote) { if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'" || (jsx && c === '`')) { quote = c; continue }
    if (jsx && c === '{') { depth++; continue }
    if (jsx && c === '}') { depth = Math.max(0, depth - 1); continue }
    if (depth > 0) continue
    if (c === '>') return j
  }
  return -1
}

/** `</` just typed → `div>` for the nearest open tag. Null when nothing to add. */
function finishCloseTag(model: Model, pos: { lineNumber: number; column: number }, jsx: boolean): string | null {
  const before = textBefore(model, pos)
  if (!before.endsWith('</')) return null
  if (jsx && before.length > 2 && NOT_TAG_BEFORE.test(before[before.length - 3])) return null
  // Something already follows (e.g. the student is editing an existing tag).
  const offset = model.getOffsetAt(pos)
  const next = model.getValue().charAt(offset)
  if (next && (NAME_CHAR.test(next) || next === '>')) return null
  const { tags, openRaw } = scanTags(before.slice(0, -2), jsx)
  if (openRaw) return `${openRaw}>`
  const stack = openStack(tags, jsx)
  const top = stack[stack.length - 1]
  if (!top) return null
  // That tag is already closed right after the cursor: don't close it twice.
  const ahead = model.getValue().slice(offset, offset + top.name.length + 40)
  if (/^\s*<\//.test(ahead) && ahead.replace(/^\s*<\//, '').startsWith(`${top.name}>`)) return null
  return `${top.name}>`
}

/**
 * Linked editing: with the cursor on a tag name, editing it edits the
 * matching open/close tag name too. Registered once per Monaco instance.
 */
export function registerLinkedTags(monaco: Monaco) {
  monaco.languages.registerLinkedEditingRangeProvider(['html', 'typescript'], {
    provideLinkedEditingRanges(model: Model, position: Position) {
      const f = modelFileName(model.uri)
      if (!helpsWith(f)) return null
      const jsx = isJsx(f)
      const text = model.getValue()
      if (text.length > 300_000) return null
      const offset = model.getOffsetAt(position)
      const { tags } = scanTags(text, jsx)
      for (const [open, close] of pairTags(tags, jsx)) {
        if (!open.name) continue
        const onOpen = offset >= open.nameStart && offset <= open.nameEnd
        const onClose = offset >= close.nameStart && offset <= close.nameEnd
        if (!onOpen && !onClose) continue
        const toRange = (t: Tag) => {
          const a = model.getPositionAt(t.nameStart)
          const b = model.getPositionAt(t.nameEnd)
          return new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column)
        }
        return { ranges: [toRange(open), toRange(close)], wordPattern: /[A-Za-z][\w:.-]*/ }
      }
      return null
    },
  })
}
